import { create } from "@bufbuild/protobuf";
import { SessionReply_Inputs_Input_Kind as InputKind, TakeInputsSchema, type SessionReply_Inputs_Input } from "@circus/proto/circus/v1/worker_link_pb";
import { Kind, QUESTION_ANSWER_NOTE, userMessagePayload } from "./events.js";
import { snapshotNoteKinds } from "./ledger.js";
import { systemReminder } from "./notes.js";
import type { SessionOps } from "./ops.js";

interface InputBatch {
  take(): Promise<void>;
  started(): void;
  failed(error: unknown): Promise<void> | void;
  settled(): void;
  ending(): boolean;
}

/** Coalesces input nudges and filters out inputs already delivered locally. */
export class SessionInputs {
  #busy = false;
  #again = false;
  readonly #pushed = new Set<string>();

  constructor(private readonly ops: SessionOps, private readonly batch: InputBatch) {}

  get busy(): boolean { return this.#busy; }
  get again(): boolean { return this.#again; }
  has(id: string): boolean { return this.#pushed.has(id); }
  pushed(id: string): void { this.#pushed.add(id); }
  forget(id: string): void { this.#pushed.delete(id); }

  async read(snapshotPushed = false): Promise<SessionReply_Inputs_Input[]> {
    // A persistence acknowledgement can race a TakeInputs response whose
    // snapshot was taken before that patch committed.
    const pushed = snapshotPushed ? new Set(this.#pushed) : this.#pushed;
    const { inputs } = await this.ops.call({ case: "takeInputs", value: create(TakeInputsSchema) });
    return inputs.filter((input) => !pushed.has(input.inputId) && !this.#pushed.has(input.inputId));
  }

  kick(): void {
    if (this.#busy) {
      this.#again = true;
      return;
    }
    this.#busy = true;
    this.batch.started();
    void (async () => {
      try {
        do {
          this.#again = false;
          await this.batch.take();
        } while (this.#again && !this.batch.ending());
      } catch (error) {
        const handling = this.batch.failed(error);
        if (handling) await handling;
      } finally {
        this.#busy = false;
        this.batch.settled();
      }
    })();
  }
}

/** Only model input gets the wrapper. The view parses the original note body. */
export function modelInput(input: SessionReply_Inputs_Input): string {
  return input.kind === InputKind.NOTE ? systemReminder(input.text, input.note === "agent_stopped") : input.text;
}

export function inputView(sessionId: string, input: SessionReply_Inputs_Input, timestamp: string) {
  // A control-plane note keeps its category as given, empty included. Snapshot
  // notes and answers are ordinary user messages whose view names the category.
  const isNote = input.kind === InputKind.NOTE;
  const answer = input.kind === InputKind.ANSWER;
  const snapshot = isNote && snapshotNoteKinds.has(input.note);
  const synthetic = isNote && !snapshot;
  const note = input.kind === InputKind.APPROVAL ? "approval_retry" : isNote ? input.note
    : answer ? QUESTION_ANSWER_NOTE : undefined;
  return {
    synthetic,
    event: {
      kind: Kind.USER,
      payload: {
        ...userMessagePayload(sessionId, input.inputId, input.text, note, timestamp, note !== undefined && !snapshot && !answer),
        ...(input.attachments.length ? { attachments: input.attachments.map((item) => ({
          id: item.itemId, name: item.name, kind: item.kind === 2 ? "folder" : "file", version: item.version,
          size_bytes: Number(item.sizeBytes), source: item.source, file_count: item.fileCount,
        })) } : {}),
      },
    },
  };
}
