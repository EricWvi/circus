import { readFileSync, readdirSync } from "node:fs";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { describe, expect, test } from "vitest";
import { CLAUDE_CODE_VERSION } from "../src/agents/claude-code.generated.js";
import { sdkEvent } from "../src/runner/events.js";
import {
  SDK_MESSAGES, UNKNOWN_RESULT, dispositionOf, triage, type Disposition, type SdkDiscriminant,
} from "../src/runner/triage.js";
import { captureLogger } from "./runner/harness.js";
import type { Step } from "./runner/replay.js";

const table: Record<SdkDiscriminant, Disposition> = SDK_MESSAGES;
const keys = Object.keys(table) as SdkDiscriminant[];
const messageOf = (key: string): Record<string, unknown> => {
  const at = key.indexOf("/");
  return at < 0 ? { type: key } : { type: key.slice(0, at), subtype: key.slice(at + 1) };
};

/** Every SDK message of the recorded sequences (test/fixtures/sdk). */
const recorded = readdirSync(new URL("./fixtures/sdk/", import.meta.url)).filter((f) => f.endsWith(".json"))
  .flatMap((f) => (JSON.parse(readFileSync(new URL(`./fixtures/sdk/${f}`, import.meta.url), "utf8")) as { steps: Step[] }).steps)
  .flatMap((s) => (s.t === "msg" ? [s.m] : []));

describe("SDK_MESSAGES", () => {
  test("every message of the recorded sequences has a disposition", () => {
    expect(recorded.length).toBeGreaterThan(100);
    for (const message of recorded) expect(dispositionOf(message), `${message.type}/${message.subtype}`).toBeDefined();
  });

  test("representative messages", () => {
    const at = (message: Record<string, unknown>) => dispositionOf(message);
    expect(at({ type: "assistant" })).toMatchObject({ view: { kind: Kind.ASSISTANT } });
    expect(at({ type: "stream_event" })).toMatchObject({ view: { kind: Kind.ASSISTANT, ephemeral: true } });
    expect(at({ type: "user" })).toMatchObject({ view: { kind: Kind.USER } });
    // Every result subtype is a result, also one the table does not know.
    for (const subtype of ["success", "error_during_execution", "error_max_turns", "error_from_a_newer_cli"]) {
      expect(at({ type: "result", subtype })).toMatchObject({ view: { kind: Kind.RESULT } });
    }
    expect(at({ type: "system", subtype: "permission_denied" })).toMatchObject({ view: { kind: Kind.PERMISSION_DENIED } });
    expect(at({ type: "system", subtype: "task_started" })).toMatchObject({ view: { kind: Kind.BGTASK_STARTED, byRunner: true } });
    expect(at({ type: "system", subtype: "task_notification" })).toMatchObject({ view: { kind: Kind.BGTASK_ENDED, byRunner: true } });
    for (const handled of [{ type: "system", subtype: "init" }, { type: "command_lifecycle" }, { type: "system", subtype: "task_updated" },
      { type: "system", subtype: "mirror_error" }, { type: "system", subtype: "informational" }, { type: "rate_limit_event" }]) {
      const disposition = at(handled);
      expect(disposition !== "ignored" && disposition?.runner && !disposition.view, JSON.stringify(handled)).toBe(true);
    }
    for (const ignored of [{ type: "system", subtype: "status" }, { type: "system", subtype: "background_tasks_changed" },
      { type: "system", subtype: "task_progress" }, { type: "tool_progress" }, { type: "active_goal" }]) {
      expect(at(ignored), JSON.stringify(ignored)).toBe("ignored");
    }
    // Only a string type without "/", and a string subtype for system messages, has a key.
    for (const odd of [{ type: "system" }, { type: "system", subtype: 1 }, { type: "toString" },
      { type: "system/permission_denied" }, { type: "result/success" }, { type: ["assistant"] }, { type: { toString: null } },
      { type: "assistant/x" }, { subtype: "init" }, { type: null }]) {
      expect(at(odd), JSON.stringify(odd)).toBeUndefined();
      expect(sdkEvent(odd), JSON.stringify(odd)).toBeUndefined();
    }
  });

  test("sdkEvent forwards exactly the messages with a view, as its kind", () => {
    for (const key of keys) {
      const disposition = table[key];
      const view = disposition === "ignored" ? undefined : disposition.view;
      const event = sdkEvent(messageOf(key));
      expect(event && { kind: event.kind, ephemeral: event.ephemeral }, key)
        .toEqual(view && { kind: view.kind, ephemeral: view.ephemeral === true });
    }
  });
});

describe("unknown messages", () => {
  test("are ignored and logged once per discriminant, without the payload", () => {
    const log = captureLogger();
    const message = { type: "system", subtype: "triage_test_new", uuid: "u", session_id: "s", secret: "payload" };
    expect(triage(message, log)).toBeUndefined();
    expect(triage({ ...message, uuid: "v" }, log)).toBeUndefined();
    expect(triage({ type: "triage_test_type", data: 1 }, log)).toBeUndefined();
    const warn = (fields: Record<string, string>, message = "unknown SDK message ignored") =>
      ({ level: "warn", message, fields: { ...fields, claude_code_version: CLAUDE_CODE_VERSION } });
    expect(log.lines).toEqual([warn({ type: "system", subtype: "triage_test_new" }), warn({ type: "triage_test_type" })]);
    // Known ones are not logged.
    expect(triage({ type: "system", subtype: "status" }, log)).toEqual({ key: "system/status", disposition: "ignored" });
    expect(log.lines).toHaveLength(2);
    expect(sdkEvent(message)).toBeUndefined();
  });

  test("odd type and subtype values are unknown, never matched and never thrown on", () => {
    const log = captureLogger();
    const odd = [
      { type: "system/permission_denied" }, { type: ["assistant"] }, { type: { toString: null } }, { type: "system" },
      { type: "system", subtype: { toString: null } }, { type: null },
    ];
    for (const message of odd) expect(triage(message, log), JSON.stringify(message)).toBeUndefined();
    expect(log.lines.map((l) => l.fields)).toEqual([
      { type: "system/permission_denied", claude_code_version: CLAUDE_CODE_VERSION },
      { type: "(array)", claude_code_version: CLAUDE_CODE_VERSION },
      { type: "(object)", claude_code_version: CLAUDE_CODE_VERSION },
      { type: "system", subtype: "(undefined)", claude_code_version: CLAUDE_CODE_VERSION },
      { type: "system", subtype: "(object)", claude_code_version: CLAUDE_CODE_VERSION },
      { type: "(null)", claude_code_version: CLAUDE_CODE_VERSION },
    ]);
  });

  test("a result subtype the table does not know is handled as a result and logged once", () => {
    const log = captureLogger();
    const result = { type: "result", subtype: "triage_test_result", is_error: true };
    expect(triage(result, log)).toEqual({ key: UNKNOWN_RESULT, disposition: SDK_MESSAGES["result/success"] });
    expect(triage(result, log)?.key).toBe(UNKNOWN_RESULT);
    expect(log.lines).toEqual([{
      level: "warn", message: "unknown SDK result subtype handled as a result",
      fields: { type: "result", subtype: "triage_test_result", claude_code_version: CLAUDE_CODE_VERSION },
    }]);
    expect(sdkEvent(result)?.kind).toBe(Kind.RESULT);
    // So is a result without a string subtype.
    for (const odd of [{ type: "result" }, { type: "result", subtype: null }, { type: "result", subtype: 3 }]) {
      expect(triage(odd, log)?.key, JSON.stringify(odd)).toBe(UNKNOWN_RESULT);
      expect(sdkEvent(odd)?.kind).toBe(Kind.RESULT);
    }
    expect(log.lines.slice(1).map((l) => l.fields?.subtype)).toEqual(["(undefined)", "(null)", "(number)"]);
  });

  test("kinds are told apart by their whole values, logged clipped", () => {
    const log = captureLogger();
    const long = "x".repeat(200);
    triage({ type: "system", subtype: `${long}A` }, log);
    triage({ type: "system", subtype: `${long}B` }, log);
    triage({ type: "system", subtype: `${long}A` }, log);
    expect(log.lines.map((l) => l.fields?.subtype)).toEqual([long.slice(0, 128), long.slice(0, 128)]);
  });
});
