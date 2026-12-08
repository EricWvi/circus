import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ProjectContextResultSchema } from "@circus/proto/circus/v1/device_pb";
import { CallUpdateSchema, type SubmitCall } from "@circus/proto/circus/v1/worker_link_pb";
import type { DeviceLink, RecoveryLink } from "../../src/runner/device.js";

export const deviceEnvironment = {
  platform: "darwin", arch: "arm64", osVersion: "Darwin 24.1.0", hostname: "device.local", shell: "zsh",
};

export function contextReply({ call }: SubmitCall, files: MessageInitShape<typeof ProjectContextResultSchema>["files"] = [],
  memoryIndex?: MessageInitShape<typeof ProjectContextResultSchema>["memoryIndex"], home = "") {
  return create(CallUpdateSchema, { callId: call!.callId, update: { case: "result", value: {
    callId: call!.callId, output: {}, detail: { case: "projectContext", value: { environment: { ...deviceEnvironment, home }, files, memoryIndex } },
  } } });
}

export function withDeviceContext(link: DeviceLink): RecoveryLink {
  return {
    deviceCall: (submit, signal, interrupt) => submit.call?.tool.case === "projectContext"
      ? Promise.resolve(contextReply(submit)) : link.deviceCall(submit, signal, interrupt),
    queryDeviceCall: async () => { throw new Error("unexpected CallQuery"); },
    cancelDeviceCall: async () => { throw new Error("unexpected CancelCall"); },
  };
}
