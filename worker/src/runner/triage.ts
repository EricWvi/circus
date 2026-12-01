import { createHash } from "node:crypto";
import type { SDKActiveGoalMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { CLAUDE_CODE_VERSION } from "../agents/claude-code.generated.js";
import type { Logger } from "../log.js";

// What the worker does with each kind of SDK message, in one table typed
// against the SDK's SDKMessage union: an SDK upgrade that adds or removes a
// message fails tsc here until the table is updated (docs/agents/sdk-upgrade.md).

type SubtypeOf<M> = Exclude<M[Extract<"subtype", keyof M>], undefined>;

/**
 * A message's discriminant: its type, or type/subtype for a message that
 * has a subtype field (system and result messages). An optional subtype
 * gives its values: a message without it has no discriminant at run time.
 */
type DiscriminantOf<M> = M extends { type: infer T extends string }
  ? "subtype" extends keyof M ? `${T}/${SubtypeOf<M> & string}` : T
  : never;

/** The members of T that are not string literals: string, template literal types, numbers, ... */
type NotLiteral<T> = T extends string ? (string extends T ? T : {} extends Record<T, 1> ? T : never) : T;

/**
 * Members the table could not tell apart at run time: a type or subtype
 * that is not a string literal (a subtype that can only be undefined
 * included), or a type containing "/". tsc names them.
 */
type Unkeyable<M> = M extends { type: infer T }
  ? [NotLiteral<T>] extends [never]
    ? [Extract<T, `${string}/${string}`>] extends [never]
      ? "subtype" extends keyof M
        ? [SubtypeOf<M>] extends [never] ? M : [NotLiteral<SubtypeOf<M>>] extends [never] ? never : M
        : never
      : M
    : M
  : M;

/**
 * Messages the CLI sends and the SDK's query passes on (Query.readMessages
 * in sdk.mjs) although SDKMessage does not declare them.
 */
type Undeclared = "command_lifecycle" | DiscriminantOf<SDKActiveGoalMessage> | "autocompact_state" |
  "system/post_turn_summary" | "system/session_metadata" | "system/task_summary";

/** Every discriminant the table must cover, exactly. */
export type SdkDiscriminant = DiscriminantOf<SDKMessage> | Undeclared;

// Checks tsc reports by naming what is wrong instead of "none".
// A message the table cannot key.
const unkeyable: [Unkeyable<SDKMessage>] extends [never] ? "none" : Unkeyable<SDKMessage> = "none";
// A type that is keyed both with and without a subtype: run time keys one type one way.
type SubtypedType = SdkDiscriminant extends infer K ? K extends `${infer T}/${string}` ? T : never : never;
type MixedType = Extract<Exclude<SdkDiscriminant, `${string}/${string}`>, SubtypedType>;
const mixed: [MixedType] extends [never] ? "none" : MixedType = "none";
// Once the SDK declares an Undeclared message, it leaves Undeclared.
type DeclaredNow = Extract<Undeclared, DiscriminantOf<SDKMessage>>;
const declaredNow: [DeclaredNow] extends [never] ? "none" : DeclaredNow = "none";
void [unkeyable, mixed, declaredNow];

/** A view event a message is published as, its JSON (the message) the payload. */
export interface ViewEvent {
  readonly kind: Kind;
  /** Published as an ephemeral event, which the publisher may drop under back-pressure. */
  readonly ephemeral?: true;
  /** Published by the runner itself, and only for some of these messages (see runner). */
  readonly byRunner?: true;
}

/**
 * What happens to a message: forwarded to the view and/or acted on by the
 * runner, or deliberately ignored (neither: the view does not show it and
 * the worker needs nothing from it).
 */
export type Disposition = "ignored" | {
  /** Forwarded to the view as this event (sdkEvent). */
  readonly view?: ViewEvent;
  /** What the runner (SessionRunner.#onMessage) does with it. */
  readonly runner?: string;
};

/** Every result: also a result subtype the table does not know (UNKNOWN_RESULT). */
const RESULT = {
  view: { kind: Kind.RESULT }, runner: "starts a turn if none runs; reads context usage and ends the turn, or records silent notes",
} as const satisfies Disposition;

/**
 * The disposition of every discriminant. The view events drive sdkEvent;
 * the runner's handling is written in SessionRunner.#onMessage and described here.
 */
export const SDK_MESSAGES = {
  "assistant": {
    view: { kind: Kind.ASSISTANT },
    runner: "starts a turn if none runs; publishes main-thread context usage and remembers tool uses; authentication_failed starts the next input in a new query",
  },
  "stream_event": { view: { kind: Kind.ASSISTANT, ephemeral: true }, runner: "starts a turn if none runs" },
  // sdkEvent marks the CLI's annotation of a user's interrupt as a user_interrupt note.
  "user": { view: { kind: Kind.USER }, runner: "starts a turn if none runs; notes a background task's output file from its Bash result" },
  // Every result alike; the turn's outcome is COMPLETED for a success that is not is_error, ERROR otherwise.
  "result/success": RESULT,
  "result/error_during_execution": RESULT,
  "result/error_max_budget_usd": RESULT,
  "result/error_max_structured_output_retries": RESULT,
  "result/error_max_turns": RESULT,
  "system/init": { runner: "starts a turn if none runs, unless it opens silent notes" },
  "command_lifecycle": { runner: "attributes pushed inputs to turns (queued, started, cancelled)" },
  "system/permission_denied": { view: { kind: Kind.PERMISSION_DENIED }, runner: "may request an approval for the denied call" },
  "system/task_started": {
    view: { kind: Kind.BGTASK_STARTED, byRunner: true },
    runner: "tracks the task; a background one is published and recorded with the control plane",
  },
  "system/task_updated": {
    runner: "publishes a held task_started once patch.is_backgrounded is true; the other patch fields are ignored",
  },
  "system/task_notification": {
    view: { kind: Kind.BGTASK_ENDED, byRunner: true },
    runner: "ends the task; published and recorded for a background one",
  },
  "system/mirror_error": { runner: "the SessionStore transcript is broken: publishes an ERROR event and repairs it" },
  "system/informational": { view: { kind: Kind.SDK_NOTICE, byRunner: true }, runner: "publishes informational notices, except auto_mode_no_server_check as ERROR" },
  "rate_limit_event": { view: { kind: Kind.SDK_NOTICE, byRunner: true }, runner: "reports unified windows and publishes changed warnings or rejections" },

  "auth_status": "ignored",
  "conversation_reset": "ignored",
  "prompt_suggestion": "ignored",
  "tool_progress": "ignored",
  "tool_use_summary": "ignored",
  "system/api_retry": { view: { kind: Kind.SDK_NOTICE, ephemeral: true } },
  // A level signal of the live background tasks; the runner follows their task_* edges.
  "system/background_tasks_changed": "ignored",
  "system/commands_changed": "ignored",
  "system/compact_boundary": { view: { kind: Kind.SDK_NOTICE }, runner: "reads context usage" },
  "system/control_request_progress": "ignored",
  "system/elicitation_complete": "ignored",
  "system/files_persisted": "ignored",
  "system/hook_progress": "ignored",
  "system/hook_response": "ignored",
  "system/hook_started": "ignored",
  "system/local_command_output": "ignored",
  "system/memory_recall": "ignored",
  "system/model_refusal_fallback": { view: { kind: Kind.SDK_NOTICE } },
  "system/model_refusal_no_fallback": { view: { kind: Kind.SDK_NOTICE } },
  "system/notification": "ignored",
  "system/plugin_install": "ignored",
  // Turns end with their result.
  "system/session_state_changed": "ignored",
  "system/session_writes_lost": "ignored",
  "system/status": { view: { kind: Kind.SDK_NOTICE, ephemeral: true } },
  "system/task_progress": "ignored",
  "system/thinking_tokens": "ignored",
  // Sent by the bridge of a remote session.
  "system/worker_shutting_down": "ignored",

  // Undeclared.
  "active_goal": "ignored",
  "autocompact_state": "ignored",
  "system/post_turn_summary": "ignored",
  "system/session_metadata": "ignored",
  "system/task_summary": "ignored",
} as const satisfies Record<SdkDiscriminant, Disposition>;

const table: Readonly<Record<SdkDiscriminant, Disposition>> = SDK_MESSAGES;

/** Types keyed with their subtype (system, result): one without a string subtype is unknown. */
const SUBTYPED = new Set(Object.keys(table).filter((k) => k.includes("/")).map((k) => k.slice(0, k.indexOf("/"))));

/**
 * The key of a result whose subtype the table does not know (missing, not
 * a string, or new): handled as every result is (forwarded; the runner
 * settles the turn by its usual rules, STOPPED or ERROR for one that is
 * not a success), and logged.
 */
export const UNKNOWN_RESULT = "result/?";
export type ResultKey = Extract<SdkDiscriminant, `result/${string}`> | typeof UNKNOWN_RESULT;

export function isResult(key: SdkDiscriminant | typeof UNKNOWN_RESULT): key is ResultKey {
  return key.startsWith("result/");
}

export interface Triaged {
  key: SdkDiscriminant | typeof UNKNOWN_RESULT;
  disposition: Disposition;
}

type Lookup = Triaged & { known: boolean };

function known(key: string): key is SdkDiscriminant {
  return Object.hasOwn(table, key);
}

/**
 * The table's entry for a message. Only a string type without "/" (and
 * for system messages a string subtype) has a key; anything else is
 * unknown. A result whose subtype is not in the table (missing, not a
 * string or new) is UNKNOWN_RESULT: every result is the turn's end. Never
 * throws, whatever the message holds.
 */
function lookup(message: Record<string, unknown>): Lookup | undefined {
  const { type, subtype } = message;
  if (typeof type !== "string" || type.includes("/")) return undefined;
  if (!SUBTYPED.has(type)) return known(type) ? { key: type, disposition: table[type], known: true } : undefined;
  const key = typeof subtype === "string" ? `${type}/${subtype}` : undefined;
  if (key && known(key)) return { key, disposition: table[key], known: true };
  return type === "result" ? { key: UNKNOWN_RESULT, disposition: RESULT, known: false } : undefined;
}

/** A message's disposition, undefined for one the table does not know; never logs. */
export function dispositionOf(message: Record<string, unknown>): Disposition | undefined {
  return lookup(message)?.disposition;
}

/** At most this many unknown kinds are logged per worker process; later ones are not. */
export const MAX_REPORTED = 1024;
const reported = new Set<string>();

/** A field's value for the log: a string clipped to 128 characters, else its kind. */
function label(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 128);
  return `(${value === null ? "null" : Array.isArray(value) ? "array" : typeof value})`;
}

/**
 * A message's discriminant and disposition; undefined for a message the
 * table does not know (the CLI is newer than the SDK's types, or sends a
 * message they lack), which is ignored. Unknown kinds, and result subtypes
 * handled as UNKNOWN_RESULT, are logged once per worker process (at most
 * MAX_REPORTED of them), never with the payload.
 */
export function triage(message: Record<string, unknown>, log: Logger): Triaged | undefined {
  const found = lookup(message);
  if (found?.known) return { key: found.key, disposition: found.disposition };
  const fields: Record<string, string> = { type: label(message.type) };
  if (Object.hasOwn(message, "subtype") || (typeof message.type === "string" && SUBTYPED.has(message.type))) {
    fields.subtype = label(message.subtype);
  }
  // Deduplicated on the whole values, logged clipped.
  const whole = (value: unknown) => (typeof value === "string" ? value : label(value));
  const id = createHash("sha256").update(JSON.stringify([whole(message.type), "subtype" in fields ? whole(message.subtype) : null])).digest("hex");
  if (!reported.has(id) && reported.size <= MAX_REPORTED) {
    if (reported.size === MAX_REPORTED) {
      log.warn("too many unknown SDK message kinds; further ones are not logged", { claude_code_version: CLAUDE_CODE_VERSION });
    } else {
      log.warn(found ? "unknown SDK result subtype handled as a result" : "unknown SDK message ignored", {
        ...fields, claude_code_version: CLAUDE_CODE_VERSION,
      });
    }
    reported.add(id);
  }
  return found && { key: found.key, disposition: found.disposition };
}
