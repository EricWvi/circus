import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ProjectContextResultSchema } from "@circus/proto/circus/v1/device_pb";
import { CallUpdateSchema, TranscriptEntrySchema, type SubmitCall } from "@circus/proto/circus/v1/worker_link_pb";
import { deviceReminder } from "../../src/prompts/device.js";
import type { FakeLink } from "./fake-link.js";
import type { DeviceLink, RecoveryLink } from "../../src/runner/device.js";

export const deviceEnvironment = {
  platform: "darwin", arch: "arm64", osVersion: "Darwin 24.1.0", hostname: "device.local", shell: "zsh",
};

export function contextReply({ call }: SubmitCall, files: MessageInitShape<typeof ProjectContextResultSchema>["files"] = [],
  memoryIndex?: MessageInitShape<typeof ProjectContextResultSchema>["memoryIndex"], home = "", git?: MessageInitShape<typeof ProjectContextResultSchema>["git"]) {
  return create(CallUpdateSchema, { callId: call!.callId, update: { case: "result", value: {
    callId: call!.callId, output: {}, detail: { case: "projectContext", value: { environment: { ...deviceEnvironment, home, timeZone: git ? "Asia/Shanghai" : "" }, git, files, memoryIndex } },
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

// A lease flag alone does not mean that a reminder reached the CLI.
export function seedSnapshot(fake: FakeLink) {
  const reminder = deviceReminder("/device", create(ProjectContextResultSchema, { environment: deviceEnvironment }));
  const uuid = crypto.randomUUID();
  const json = JSON.stringify({ type: "user", uuid, message: { role: "user", content: [
    { type: "text", text: reminder }, { type: "text", text: "previous turn" },
  ] } });
  fake.transcripts.set("", { seq: 1n, epoch: 0n, entries: [create(TranscriptEntrySchema, { uuid, json })], uuids: new Set([uuid]) });
}
