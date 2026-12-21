import { create, toBinary } from "@bufbuild/protobuf";
import { TurnOrigin, type TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  PatchSessionStateSchema, ReportTurnSchema, ReportTurn_PersistedSchema, ReportTurn_Phase,
  type ReportTurn, type ReportTurn_Persisted,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Kind, turnStartedPayload, type EventPublisher, type TurnOriginName } from "./events.js";
import type { SessionOps } from "./ops.js";

const origins: Record<TurnOriginName, TurnOrigin> = {
  input: TurnOrigin.INPUT, notification: TurnOrigin.NOTIFICATION, cli: TurnOrigin.CLI,
};

export interface ReportedTurn {
  readonly localSeq: bigint;
  readonly origin: TurnOriginName;
  readonly started: Promise<bigint>;
  noteMarks: ReportTurn_Persisted;
  turnNo: bigint;
  resolveStarted(turnNo: bigint): void;
  rejectStarted(error: unknown): void;
}

/** Reports epoch-local turn boundaries, flushing view events before either boundary. */
export class TurnReporter {
  #localSeq = 0n;

  constructor(private readonly ops: SessionOps, private readonly publisher: EventPublisher) {}

  get localSeq(): bigint { return this.#localSeq; }

  next(origin: TurnOriginName): ReportedTurn {
    const { promise, resolve, reject } = Promise.withResolvers<bigint>();
    promise.catch(() => {});
    return {
      localSeq: ++this.#localSeq, origin, started: promise, noteMarks: create(ReportTurn_PersistedSchema),
      turnNo: 0n, resolveStarted: resolve, rejectStarted: reject,
    };
  }

  async joinApproval(turn: ReportedTurn, inputId: string): Promise<void> {
    await this.ops.call({
      case: "reportTurn",
      value: create(ReportTurnSchema, {
        localSeq: turn.localSeq, phase: ReportTurn_Phase.STARTED, origin: origins[turn.origin], approvalInputIds: [inputId],
      }),
    });
  }

  async start(turn: ReportedTurn, { beforeReport, check, onStarted, approvalInputIds }: {
    approvalInputIds?: string[];
    beforeReport?: () => Promise<void>;
    check?: () => void;
    onStarted?: () => void;
  } = {}): Promise<void> {
    try {
      // The preceding turn's events go first (docs/wire/turns.md, "Inputs and turns").
      await this.publisher.flush();
      if (beforeReport) await beforeReport();
      check?.();
      const reply = await this.ops.call({
        case: "reportTurn",
        value: create(ReportTurnSchema, { localSeq: turn.localSeq, phase: ReportTurn_Phase.STARTED, origin: origins[turn.origin], approvalInputIds }),
      });
      turn.turnNo = reply.turnNo;
      turn.resolveStarted(reply.turnNo);
    } catch (error) {
      turn.rejectStarted(error);
      throw error;
    }
    this.publisher.add(Kind.TURN_STARTED, turnStartedPayload(turn.turnNo, turn.origin));
    onStarted?.();
    // The start and its inputs belong in the view even if the worker dies early in the turn.
    await this.publisher.flush();
  }

  async end(turn: ReportedTurn, outcome: TurnOutcome, {
    marks, transcriptIncomplete = false, beforeReport, details, onPersisted,
  }: {
    marks?: ReportTurn_Persisted;
    transcriptIncomplete?: boolean;
    beforeReport?: () => Promise<void> | void;
    details?: () => Partial<Pick<ReportTurn, "usageJson" | "speed" | "codexEnvironmentDisconnected" | "deferredInputIds">>;
    onPersisted?: (marks: ReportTurn_Persisted) => void;
  } = {}): Promise<void> {
    await this.publisher.flush();
    const preparation = beforeReport?.();
    if (preparation) await preparation;
    const persisted = transcriptIncomplete || !marks ? undefined : await this.#splitMarks(marks);
    await this.ops.call({
      case: "reportTurn",
      value: create(ReportTurnSchema, {
        localSeq: turn.localSeq, phase: ReportTurn_Phase.ENDED, outcome, persisted, transcriptIncomplete, ...details?.(),
      }),
    });
    if (marks && persisted) onPersisted?.(marks);
  }

  async patchPersisted(marks: ReportTurn_Persisted): Promise<void> {
    await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, { persisted: await this.#splitMarks(marks) }) });
  }

  async #splitMarks(marks: ReportTurn_Persisted): Promise<ReportTurn_Persisted> {
    const remainder = create(ReportTurn_PersistedSchema, {
      ...marks, inputIds: [...new Set(marks.inputIds)], callIds: [...new Set(marks.callIds)],
      jobs: [...marks.jobs], lateCallIds: [...new Set(marks.lateCallIds)],
    });
    while (remainder.inputIds.length > 32 ||
      remainder.inputIds.length + remainder.callIds.length + remainder.jobs.length + remainder.lateCallIds.length > 1024 ||
      remainder.lateCallIds.length > 16 || toBinary(ReportTurn_PersistedSchema, remainder).length > (56 << 10)) {
      const part = create(ReportTurn_PersistedSchema, {
        inputIds: remainder.inputIds.splice(0, 32),
        callIds: remainder.callIds.splice(0, 192), jobs: remainder.jobs.splice(0, 64), lateCallIds: remainder.lateCallIds.splice(0, 16),
      });
      await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, { persisted: part }) });
    }
    return remainder;
  }
}
