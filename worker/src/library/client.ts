import { create } from "@bufbuild/protobuf";
import { LibraryDeviceError_Code as DeviceCode } from "@circus/proto/circus/v1/daemon_link_pb";
import {
  LibraryReply_Rejected_Code as Code,
  LibraryRequest_DownloadToDeviceSchema, LibraryRequest_GetItemSchema, LibraryRequest_ListFolderSchema,
  LibraryRequest_ListItemsSchema, LibraryRequest_PrepareDeviceSchema, LibraryRequest_ReadChunkSchema, LibraryRequest_ScanDeviceUploadSchema,
  LibraryRequest_UploadFromDeviceSchema, type LibraryReply,
} from "@circus/proto/circus/v1/worker_link_pb";
import {
  LIBRARY_FIRST_BACKOFF_MS, LIBRARY_MAX_BACKOFF_MS, LIBRARY_REPLY_MS, LibraryRequestNotSentError,
  LinkLostError, type LibraryConnection, type LibraryLink, type LibraryOp,
} from "../link/index.js";
import { sleep } from "../runner/ops.js";
import { LIBRARY_CHUNK_BYTES } from "../wire/codec.js";
import { rejectionText, toolErrors } from "../prompts/tool-errors.js";

const UNAVAILABLE_RETRIES = 6;
const LIMIT_BACKOFF_BUDGET_MS = 30_000;

type Result = Exclude<LibraryReply["result"], { case: undefined }>;
type Results = { [R in Result as R["case"]]: R["value"] };

const fallback: Record<Code, string> = {
  [Code.UNSPECIFIED]: "The Library refused the request.",
  [Code.INVALID]: "The request was invalid.",
  [Code.NOT_FOUND]: "The Library item or path was not found.",
  [Code.UNAVAILABLE]: "The Library is temporarily unavailable.",
  [Code.QUOTA]: "The Library storage quota would be exceeded.",
  [Code.TOO_LARGE]: "This exceeds the Library's size limit.",
  [Code.DELETING]: "The session is being deleted.",
  [Code.DEVICE_UNAVAILABLE]: "The session's device is unavailable or stopped responding.",
  [Code.CANCELED]: "The transfer was canceled.",
  [Code.USER_LIMIT]: "The user already has the maximum number of uploads in progress.",
  [Code.LIMIT]: toolErrors.busyReason,
};

function libraryNextStep(op: LibraryOp, code: Code, agent: boolean): string | undefined {
  switch (code) {
    case Code.INVALID:
      if ((op.case === "listItems" || op.case === "listFolder") && op.value.pageToken) {
        return "Call library_list for the same location without page_token, then use the returned token.";
      }
      if (op.case === "listFolder" || op.case === "downloadToDevice" || op.case === "getItem") {
        return "Check the item ID and path with library_list.";
      }
      break;
    case Code.NOT_FOUND:
      if (op.case === "downloadToDevice" || op.case === "listFolder" || op.case === "getItem" || op.case === "readChunk") {
        return "Use library_list to check the item ID and choose an existing path.";
      }
      break;
    case Code.UNAVAILABLE: case Code.LIMIT: return "Retry shortly.";
    case Code.QUOTA: return agent ? "Report the storage limit to your main session." : "Upload less or ask the user to free storage.";
    case Code.USER_LIMIT: return "Try again after another upload finishes.";
    case Code.DEVICE_UNAVAILABLE: return agent ? toolErrors.reportDevice : "Ask the user to check the device and the session's working directory.";
    case Code.CANCELED: return "Try again if it is still needed.";
  }
}

type DeviceRecovery = [reason: string, nextStep?: string];

const deviceErrors: Record<DeviceCode, DeviceRecovery> = {
  [DeviceCode.UNSPECIFIED]: ["The device could not complete the transfer.", "Check the path or try again later."],
  [DeviceCode.INVALID]: ["The device rejected the transfer request."],
  [DeviceCode.BUSY]: ["The device is busy with other transfers.", "Try again later."],
  [DeviceCode.SHUTTING_DOWN]: ["The device is shutting down.", "Try again when it is connected."],
  [DeviceCode.CANCELED]: ["The device canceled the transfer.", "Try again if it is still needed."],
  [DeviceCode.REFUSED]: ["The Library refused the device's transfer."],
  [DeviceCode.NOT_FOUND]: ["The path or session working directory was not found on the device.", "Choose an existing path or ask the user to check the working directory."],
  [DeviceCode.NOT_REGULAR]: ["The upload contains a symbolic link or special file.", "Choose a regular file or a folder containing only regular files and directories."],
  [DeviceCode.TOO_LARGE]: ["The transfer exceeds a size or count limit."],
  [DeviceCode.INVALID_NAME]: ["A file or directory name is invalid for the Library.", "Rename it or choose another path."],
  [DeviceCode.CHANGED]: ["The content changed since the user approved it.", "Ask for approval of the current content before uploading again."],
  [DeviceCode.NO_SPACE]: ["The device has insufficient disk space.", "Ask the user to free space."],
  [DeviceCode.NAME_CONFLICT]: ["Two names in the Library map to the same name on the device.", "Choose a single file or another path."],
  [DeviceCode.CORRUPT]: ["The copy did not match the Library file.", "Try again later."],
  [DeviceCode.IO]: ["The device could not read or write the path.", "Check permissions or ask the user to check the device's file system."],
};

function deviceRecovery(op: LibraryOp, code: DeviceCode, agent: boolean): DeviceRecovery {
  if (op.case === "downloadToDevice" && code === DeviceCode.NOT_FOUND) {
    if (op.value.path) {
      const next = agent ? "report the device problem to your main session." : "ask the user to check the working directory.";
      return ["The Library path or device working directory was not found.", `Check the folder path with library_list. If it exists, ${next}`];
    }
    return ["The requested path was not found.", agent ? toolErrors.reportDevice : "Ask the user to check the working directory."];
  }
  if (agent && (code === DeviceCode.NOT_FOUND || code === DeviceCode.NO_SPACE || code === DeviceCode.IO)) {
    return [deviceErrors[code][0], toolErrors.reportDevice];
  }
  if (op.case === "scanDeviceUpload" && code === DeviceCode.TOO_LARGE) {
    return ["The upload exceeds a size or count limit.", "Choose a smaller file or folder."];
  }
  if (op.case === "scanDeviceUpload" && code === DeviceCode.INVALID) {
    return ["The device rejected the upload scan.", "Check the upload path and make sure any folder contains at least one file."];
  }
  return deviceErrors[code] ?? deviceErrors[DeviceCode.UNSPECIFIED];
}

export class LibraryClient {
  constructor(readonly link: LibraryLink, readonly sessionId: string, readonly epoch: bigint, readonly signal: AbortSignal,
    private readonly onFenced?: () => void, private readonly isAgent = false) {}

  async #request<K extends keyof Results>(request: LibraryOp | ((peer: LibraryConnection) => LibraryOp),
    expected: K, target: string, { onDevice = false, retryOnLimit = true } = {}): Promise<Results[K]> {
    let backoff = LIBRARY_FIRST_BACKOFF_MS;
    let unavailable = 0;
    let limitWait = 0;
    const fail = (message: string, cause?: unknown) => new Error(`Library request for ${JSON.stringify(target)}: ${message}`, { cause });
    let fenced = false;
    try {
      for (;;) {
        // Bound waiting for a ready connection separately from admission on
        // that connection. The reply timer starts only after the frame is sent.
        const readyTimeout = AbortSignal.timeout(LIBRARY_REPLY_MS);
        const peer = await this.link.libraryConnection(AbortSignal.any([this.signal, readyTimeout])).catch((error) => {
          if (readyTimeout.aborted || (error instanceof DOMException && error.name === "TimeoutError")) throw fail(toolErrors.disconnected, error);
          throw error;
        });
        this.signal.throwIfAborted();
        const op = typeof request === "function" ? request(peer) : request;
        let result: LibraryReply["result"];
        try {
          ({ result } = await peer.request(this.sessionId, this.epoch, op, this.signal,
            onDevice ? undefined : { replyMs: LIBRARY_REPLY_MS }));
          this.signal.throwIfAborted();
        } catch (error) {
          if (this.signal.aborted) throw error;
          if (error instanceof LibraryRequestNotSentError || (!onDevice && error instanceof LinkLostError)) continue;
          if (error instanceof LinkLostError) {
            const recovery = op.case === "uploadFromDevice" ? "Check the Library before retrying the upload." : "Try again when the connection is ready.";
            throw fail(`${toolErrors.linkLost} ${recovery}`, error);
          }
          throw fail(error instanceof Error ? error.message : "The request could not be sent. Try again later.", error);
        }
        if (result.case === "fenced") {
          fenced = true;
          throw fail(toolErrors.leaseLost);
        }
        if (result.case === "deviceFailed") {
          const { code, message } = result.value;
          const detail = message.replace(/\p{Cc}+/gu, " ").trim();
          const [reason, advice] = deviceRecovery(op, code, this.isAgent);
          const reported = detail ? ` The device reported ${JSON.stringify(detail)}.` : "";
          throw fail(rejectionText(reason + reported, advice));
        }
        if (result.case === "rejected") {
          const { code, message } = result.value;
          const reason = rejectionText(message.trim() || fallback[code] || fallback[Code.UNSPECIFIED], libraryNextStep(op, code, this.isAgent));
          if (code !== Code.LIMIT && (onDevice || code !== Code.UNAVAILABLE || unavailable++ >= UNAVAILABLE_RETRIES)) {
            throw fail(reason);
          }
          if (code === Code.LIMIT) {
            limitWait += backoff;
            if (!retryOnLimit || limitWait > LIMIT_BACKOFF_BUDGET_MS) throw fail(reason);
          }
          await sleep(backoff, this.signal);
          backoff = Math.min(backoff * 2, LIBRARY_MAX_BACKOFF_MS);
          continue;
        }
        if (result.case !== expected) throw fail("The Library returned an unexpected reply. Try again later.");
        return result.value as Results[K];
      }
    } catch (error) {
      if (fenced) {
        this.onFenced?.();
        throw error;
      }
      if (this.signal.aborted) throw fail(toolErrors.stopped + " Try again if it is still needed.", error);
      throw error;
    }
  }

  listItems(pageToken: string) {
    return this.#request({ case: "listItems", value: create(LibraryRequest_ListItemsSchema, { pageToken }) }, "items", "Library root");
  }

  getItem(itemId: string, path = ""): Promise<Results["item"]> {
    return this.#request({ case: "getItem", value: create(LibraryRequest_GetItemSchema, { itemId }) }, "item", itemPath(itemId, path));
  }

  listEntries(itemId: string, path: string, pageToken: string) {
    const value = create(LibraryRequest_ListFolderSchema, { itemId, path, pageToken });
    return this.#request({ case: "listFolder", value }, "entries", itemPath(itemId, path));
  }

  async readChunk(itemId: string, path: string, offset: number, remaining: number) {
    let length = 0;
    const chunk = await this.#request((peer) => {
      // Leave room for both envelopes, including the file size and digest.
      length = Math.min(remaining, LIBRARY_CHUNK_BYTES, peer.frameBytes - 384 - Buffer.byteLength(path));
      if (length < 1) throw new Error("The Library connection cannot fit an inline read. Use the downloaded copy.");
      return { case: "readChunk", value: create(LibraryRequest_ReadChunkSchema, { itemId, path, offset: BigInt(offset), length }) };
    }, "chunk", itemPath(itemId, path));
    if (chunk.data.length > length) throw new Error("The Library returned more bytes than requested.");
    return chunk;
  }

  // The control plane enforces the progress deadline for checks and transfers.
  // Both can run longer than a short reply timeout while the device makes progress.
  prepareDevice({ retryOnLimit = true } = {}) {
    const value = create(LibraryRequest_PrepareDeviceSchema);
    return this.#request({ case: "prepareDevice", value }, "ok", ".circus/", { onDevice: true, retryOnLimit });
  }

  downloadToDevice(itemId: string, path: string) {
    const value = create(LibraryRequest_DownloadToDeviceSchema, { itemId, path });
    return this.#request({ case: "downloadToDevice", value }, "downloaded", itemPath(itemId, path), { onDevice: true });
  }

  scanDeviceUpload(path: string) {
    const value = create(LibraryRequest_ScanDeviceUploadSchema, { path });
    return this.#request({ case: "scanDeviceUpload", value }, "scanned", path, { onDevice: true });
  }

  uploadFromDevice(path: string, name: string, fingerprint: string): Promise<Results["item"]> {
    const value = create(LibraryRequest_UploadFromDeviceSchema, { path, name, fingerprint });
    return this.#request({ case: "uploadFromDevice", value }, "item", path, { onDevice: true });
  }
}

function itemPath(itemId: string, path: string) {
  return path ? `${itemId}/${path}` : itemId;
}
