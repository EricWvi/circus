import { create } from "@bufbuild/protobuf";
import { AttachmentDeviceError_Code as DeviceCode } from "@circus/proto/circus/v1/daemon_link_pb";
import {
  AttachmentReply_Rejected_Code as Code,
  AttachmentRequest_DownloadToDeviceSchema, AttachmentRequest_GetItemSchema, AttachmentRequest_ListFolderSchema,
  AttachmentRequest_ListItemsSchema, AttachmentRequest_PrepareDeviceSchema, AttachmentRequest_ReadChunkSchema, AttachmentRequest_ScanDeviceUploadSchema,
  AttachmentRequest_UploadFromDeviceSchema, type AttachmentReply,
} from "@circus/proto/circus/v1/worker_link_pb";
import {
  LIBRARY_FIRST_BACKOFF_MS, LIBRARY_MAX_BACKOFF_MS, LIBRARY_REPLY_MS, AttachmentRequestNotSentError,
  LinkLostError, type LibraryConnection, type LibraryLink, type LibraryOp,
} from "../link/index.js";
import { sleep } from "../runner/ops.js";
import { LIBRARY_CHUNK_BYTES } from "../wire/codec.js";
import { rejectionText, toolErrors } from "../prompts/tool-errors.js";

const UNAVAILABLE_RETRIES = 6;
const LIMIT_BACKOFF_BUDGET_MS = 30_000;

type Result = Exclude<AttachmentReply["result"], { case: undefined }>;
type Results = { [R in Result as R["case"]]: R["value"] };

function libraryNextStep(op: LibraryOp, code: Code, agent: boolean): string | undefined {
  switch (code) {
    case Code.INVALID:
      if ((op.case === "listItems" || op.case === "listFolder") && op.value.pageToken) {
        return "Call attachment_list for the same location without page_token, then use the returned token.";
      }
      if (op.case === "listFolder" || op.case === "downloadToDevice" || op.case === "getItem") {
        return "Check the item ID and path with attachment_list.";
      }
      break;
    case Code.NOT_FOUND:
      if (op.case === "downloadToDevice" || op.case === "listFolder" || op.case === "getItem" || op.case === "readChunk") {
        return "Use attachment_list to check the item ID and choose an existing path.";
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
  [DeviceCode.REFUSED]: ["The attachment service refused the device's transfer."],
  [DeviceCode.NOT_FOUND]: ["The path or session working directory was not found on the device.", "Choose an existing path or ask the user to check the working directory."],
  [DeviceCode.NOT_REGULAR]: ["The upload contains a symbolic link or special file.", "Choose a regular file or a folder containing only regular files and directories."],
  [DeviceCode.TOO_LARGE]: ["The transfer exceeds a size or count limit."],
  [DeviceCode.INVALID_NAME]: ["A file or directory name is invalid for the attachment service.", "Rename it or choose another path."],
  [DeviceCode.CHANGED]: ["The content changed since the scan.", "Retry the upload to scan the current content."],
  [DeviceCode.NO_SPACE]: ["The device has insufficient disk space.", "Ask the user to free space."],
  [DeviceCode.NAME_CONFLICT]: ["Two names in the attachment service map to the same name on the device.", "Choose a single file or another path."],
  [DeviceCode.CORRUPT]: ["The copy did not match the attachment service file.", "Try again later."],
  [DeviceCode.IO]: ["The device could not read or write the path.", "Check permissions or ask the user to check the device's file system."],
  // Only a transfer the browser asked for gives this; a worker's request reports permissions as IO.
  [DeviceCode.PERMISSION_DENIED]: ["The device's user is not allowed to read the path.", "Choose a readable path or ask the user to check its permissions."],
};

function deviceRecovery(op: LibraryOp, code: DeviceCode, agent: boolean): DeviceRecovery {
  if (op.case === "downloadToDevice" && code === DeviceCode.NOT_FOUND) {
    if (op.value.path) {
      const next = agent ? "report the device problem to your main session." : "ask the user to check the working directory.";
      return ["The attachment service path or device working directory was not found.", `Check the folder path with attachment_list. If it exists, ${next}`];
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
  // Each call has a private client. Pin all steps of a read to one immutable version.
  version = 0;
  constructor(readonly link: LibraryLink, readonly sessionId: string, readonly epoch: bigint, readonly signal: AbortSignal,
    private readonly onFenced?: () => void, private readonly isAgent = false) {}

  async #request<K extends keyof Results>(request: LibraryOp | ((peer: LibraryConnection) => LibraryOp),
    expected: K, target: string, { onDevice = false, retryOnLimit = true } = {}): Promise<Results[K]> {
    let backoff = LIBRARY_FIRST_BACKOFF_MS;
    let unavailable = 0;
    let limitWait = 0;
    const fail = (message: string, cause?: unknown) => new Error(`Attachment request for ${JSON.stringify(target)}: ${message}`, { cause });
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
        let result: AttachmentReply["result"];
        try {
          ({ result } = await peer.request(this.sessionId, this.epoch, op, this.signal,
            onDevice ? undefined : { replyMs: LIBRARY_REPLY_MS }));
          this.signal.throwIfAborted();
        } catch (error) {
          if (this.signal.aborted) throw error;
          if (error instanceof AttachmentRequestNotSentError || (!onDevice && error instanceof LinkLostError)) {
            if (++unavailable > UNAVAILABLE_RETRIES) throw fail(toolErrors.disconnected, error);
            await sleep(backoff, this.signal);
            backoff = Math.min(backoff * 2, LIBRARY_MAX_BACKOFF_MS);
            continue;
          }
          if (error instanceof LinkLostError) {
            const recovery = op.case === "uploadFromDevice" ? "Check the attachment service before retrying the upload." : "Try again when the connection is ready.";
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
          const reason = rejectionText(message, libraryNextStep(op, code, this.isAgent));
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
        if (result.case !== expected) throw fail("The attachment service returned an unexpected reply. Try again later.");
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
    return this.#request({ case: "listItems", value: create(AttachmentRequest_ListItemsSchema, { pageToken }) }, "items", "attachments");
  }

  getItem(itemId: string, path = ""): Promise<Results["item"]> {
    return this.#request({ case: "getItem", value: create(AttachmentRequest_GetItemSchema, { itemId, version: this.version }) }, "item", itemPath(itemId, path));
  }

  listEntries(itemId: string, path: string, pageToken: string) {
    const value = create(AttachmentRequest_ListFolderSchema, { itemId, path, pageToken, version: this.version });
    return this.#request({ case: "listFolder", value }, "entries", itemPath(itemId, path));
  }

  async readChunk(itemId: string, path: string, offset: number, remaining: number) {
    let length = 0;
    const chunk = await this.#request((peer) => {
      // Leave room for both envelopes, including the file size and digest.
      length = Math.min(remaining, LIBRARY_CHUNK_BYTES, peer.frameBytes - 384 - Buffer.byteLength(path));
      if (length < 1) throw new Error("The attachment service connection cannot fit an inline read. Use the downloaded copy.");
      return { case: "readChunk", value: create(AttachmentRequest_ReadChunkSchema, { itemId, path, version: this.version, offset: BigInt(offset), length }) };
    }, "chunk", itemPath(itemId, path));
    if (chunk.data.length > length) throw new Error("The attachment service returned more bytes than requested.");
    return chunk;
  }

  // The control plane enforces the progress deadline for checks and transfers.
  // Both can run longer than a short reply timeout while the device makes progress.
  prepareDevice({ retryOnLimit = true, setupScript }: { retryOnLimit?: boolean; setupScript?: string } = {}) {
    const value = create(AttachmentRequest_PrepareDeviceSchema, { setupScript });
    return this.#request({ case: "prepareDevice", value }, "ok", ".circus/", { onDevice: true, retryOnLimit });
  }

  downloadToDevice(itemId: string, path: string) {
    const value = create(AttachmentRequest_DownloadToDeviceSchema, { itemId, path, version: this.version });
    return this.#request({ case: "downloadToDevice", value }, "downloaded", itemPath(itemId, path), { onDevice: true });
  }

  scanDeviceUpload(path: string) {
    const value = create(AttachmentRequest_ScanDeviceUploadSchema, { path });
    return this.#request({ case: "scanDeviceUpload", value }, "scanned", path, { onDevice: true });
  }

  uploadFromDevice(path: string, name: string, fingerprint: string, attachmentId?: string): Promise<Results["item"]> {
    const value = create(AttachmentRequest_UploadFromDeviceSchema, { path, name, fingerprint, attachmentId });
    return this.#request({ case: "uploadFromDevice", value }, "item", path, { onDevice: true });
  }
}

function itemPath(itemId: string, path: string) {
  return path ? `${itemId}/${path}` : itemId;
}
