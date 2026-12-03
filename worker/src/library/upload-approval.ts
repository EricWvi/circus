import { basename } from "node:path";
import type { LibraryTransferResult_Scanned } from "@circus/proto/circus/v1/daemon_link_pb";
import { clipUtf8, sha256, type ApprovalSubject } from "../runner/approvals.js";
import { LIBRARY_FILE, LIBRARY_FOLDER, UPLOAD_TOOL, libraryName } from "./contract.js";

export interface UploadPlan {
  devicePath: string;
  kind: "file" | "folder";
  files: number;
  bytes: number;
  name: string;
  fingerprint: string;
}

export function uploadPlan(scanned: LibraryTransferResult_Scanned, name?: string): UploadPlan {
  const { devicePath, kind, sizeBytes, fileCount, fingerprint } = scanned;
  const bytes = Number(sizeBytes);
  if (!devicePath || (kind !== LIBRARY_FILE && kind !== LIBRARY_FOLDER) ||
    !Number.isSafeInteger(bytes) || bytes < 0 || fileCount < 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new Error("The device returned an invalid upload summary. Check the path and try again.");
  }
  return {
    devicePath, kind: kind === LIBRARY_FOLDER ? "folder" : "file", files: fileCount, bytes,
    name: libraryName(name ?? basename(devicePath)), fingerprint,
  };
}

export function uploadSubject(plan: UploadPlan): ApprovalSubject {
  const { devicePath: path, kind, files, bytes, name, fingerprint } = plan;
  const display = (shownPath: string) => JSON.stringify({ path: shownPath, kind, files, bytes, name });
  let shown = display(path);
  if (Buffer.byteLength(shown) > 1024) {
    const budget = 1024 - Buffer.byteLength(display("…"));
    const reversed = Array.from(path).reverse().join("");
    // Measure the JSON representation as quotes, backslashes and controls take extra bytes.
    for (let half = Math.floor(budget / 2); half >= 0; half--) {
      const head = clipUtf8(path, half);
      const tail = Array.from(clipUtf8(reversed, half)).reverse().join("");
      shown = display(head + "…" + tail);
      if (Buffer.byteLength(shown) <= 1024) break;
    }
  }
  return { tool: UPLOAD_TOOL, matchKey: sha256(display(path) + "\n" + fingerprint), display: shown };
}
