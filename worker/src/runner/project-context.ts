import { create } from "@bufbuild/protobuf";
import { ProjectContextRequestSchema } from "@circus/proto/circus/v1/device_pb";
import { CallUpdate_Rejected_Code as CallCode } from "@circus/proto/circus/v1/worker_link_pb";
import { DeviceOfflineError, deviceOutput, outputText, type RemoteDevice } from "./device.js";
import { CodedError } from "./events.js";
import { sleep } from "./ops.js";

/** The device couldn't give the session's project context; `code` when its working directory is the cause. */
export class ProjectContextError extends CodedError {}

export async function loadDeviceContext(device: RemoteDevice, memoryDir: string, lease: AbortSignal, purpose: "memory" | "launch" | "probe" = "memory") {
  const request = { case: "projectContext", value: create(ProjectContextRequestSchema, {
    cwd: device.startCwd, memoryDir, skipGit: purpose === "memory", probeGit: purpose === "probe",
  }) } as const;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new ProjectContextError("Reading the device's project context timed out.")), 30_000);
  const signal = AbortSignal.any([lease, timeout.signal]);
  let retryMs = 1_000;
  try {
    for (;;) {
      const response = await device.internal(request, signal, `circus-context-${device.epoch}`);
      const { update } = response;
      if (update.case === "offline") throw new DeviceOfflineError();
      if (update.case === "lost" || (update.case === "rejected" &&
        (update.value.code === CallCode.DEVICE_SHUTTING_DOWN || update.value.code === CallCode.STORE_UNAVAILABLE ||
          update.value.code === CallCode.OVERLOADED))) {
        // A shutting-down daemon can still be attached, so releasing here would reoffer the same work.
        await sleep(retryMs, signal);
        retryMs = Math.min(retryMs * 2, 10_000);
        continue;
      }
      if (update.case === "result") {
        // Short of a daemon fault, the tool answers with an error only when it
        // can't stat the working directory as one: missing, or unreadable.
        if (update.value.output?.isError) {
          throw new ProjectContextError(outputText(deviceOutput(response)), update.value.fault ? undefined : "cwd_not_directory");
        }
        const detail = update.value.detail;
        if (detail.case === "projectContext" && detail.value.environment) {
          device.home = detail.value.environment.home;
          return detail.value;
        }
      }
      throw new ProjectContextError("The device could not provide the session's project context.");
    }
  } finally {
    clearTimeout(timer);
  }
}
