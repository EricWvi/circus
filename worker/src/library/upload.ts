import { basename } from "node:path";
import type { AttachmentTransferResult_Scanned } from "@circus/proto/circus/v1/daemon_link_pb";
import { LIBRARY_FILE, LIBRARY_FOLDER, libraryName } from "./contract.js";

export interface UploadPlan {
  devicePath: string;
  kind: "file" | "folder";
  files: number;
  bytes: number;
  name: string;
  fingerprint: string;
}

export function uploadPlan(scanned: AttachmentTransferResult_Scanned, name?: string): UploadPlan {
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
