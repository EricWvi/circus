import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  BashRequestSchema, DaemonFault_Code, JobEvent_State as State, TaskStopRequestSchema, type BashResult,
} from "@circus/proto/circus/v1/device_pb";
import {
  CallOutcome, CallUpdateSchema, CallUpdate_Rejected_Code as Code, PatchSessionState_BackgroundTaskSchema, SessionReply_Rejected_Code,
  type CallUpdate, type SessionState_Call, type SessionState_Job,
} from "@circus/proto/circus/v1/worker_link_pb";
import { deviceErrors } from "../prompts/device-errors.js";
import type { Logger } from "../log.js";
import { clipUtf8 } from "./approvals.js";
import { TASK_OUTPUT_BYTES, TaskOutputPoller, tailUtf8, type TaskOutput } from "./bgtasks.js";
import { checkCallFence, DeviceOfflineError, deviceOutput, inlineResult, outputText, taskStopNotFound, type RecoveryLink, type RemoteDevice } from "./device.js";
import { bgtaskOutputPayload, closedTaskSummary, endedTaskPayload, Kind, type EventPublisher } from "./events.js";
import { clipTaskText, bgtaskStoppedText, lostTaskSummary, lostTaskText, taskNotification, type Note, type NoteImage } from "./notes.js";
import { FencedError, RejectedError, ReleaseRequiredError } from "./ops.js";

export interface RemoteNote extends Note {
  kind: "job_notice" | "call_notice" | "recovered_call" | "lost_bgtask" | "bgtask_stopped";
}

const SHELL = "local_bash";
const OUTPUT_READ_MS = 2_000;
const OUTPUT_MISSING = "CIRCUS_OUTPUT_MISSING";
class OutputMissing extends Error {}
const terminalJob = (state: State) => state === State.EXITED || state === State.KILLED || state === State.LOST;
const pendingCall = ({ update }: CallUpdate) => update.case === "accepted" || update.case === "dispatched" || update.case === "unknown";
const pendingOutcome = (outcome: CallOutcome) => outcome === CallOutcome.ACCEPTED ||
  outcome === CallOutcome.DISPATCHED || outcome === CallOutcome.UNKNOWN || outcome === CallOutcome.UNSPECIFIED;

interface Task {
  id: string;
  toolUseId: string;
  description: string;
  startedAt: number;
  runId: string;
  stopNote?: boolean;
  stopping?: boolean;
}

interface Job extends Task {
  commandLabel: string;
  callId: string;
  outputPath: string;
  snapshot?: SessionState_Job;
  ready: Promise<void>;
}

interface RecoveredCall extends Task {
  call: SessionState_Call;
}

export class RemoteTasks {
  #jobs = new Map<string, Job>();
  #seenJobs = new Set<string>();
  // Rebuild from persisted session jobs, including already handed notices.
  // A call result may expire before the worker recovers it.
  #jobByCall = new Map<string, string>();
  #calls = new Map<string, RecoveredCall>();
  #finishedCalls = new Map<string, { main: ReturnType<typeof stopReply>; agent: ReturnType<typeof stopReply> }>();
  #poller: TaskOutputPoller;
  #closed = new AbortController();

  constructor(
    readonly device: RemoteDevice,
    readonly link: RecoveryLink,
    readonly claudeSessionId: string,
    readonly publisher: EventPublisher,
    readonly log: Logger,
    readonly signal: AbortSignal,
    readonly onFatal: (error: unknown) => void,
    intervalMs: number,
    idle: () => boolean,
  ) {
    this.#poller = new TaskOutputPoller(
      (id) => this.#readOutput(this.#jobs.get(id)!),
      (id, toolUseId, output) => this.publisher.add(Kind.BGTASK_OUTPUT, bgtaskOutputPayload(id, toolUseId, output), true),
      log, device.sessionId, intervalMs, idle, { maxIntervalMs: 30_000, transient: (error) => !(error instanceof OutputMissing) });
  }

  get running(): Task[] {
    return [...this.#jobs.values(), ...this.#calls.values()];
  }

  get hasOwedCalls(): boolean {
    return this.#calls.size !== 0;
  }

  get hasEndedJobs(): boolean {
    return [...this.#jobs.values()].some(({ snapshot }) => snapshot && terminalJob(snapshot.state));
  }

  owns(id: string): boolean {
    return this.#seenJobs.has(id) || this.#calls.has(id) || this.#finishedCalls.has(id);
  }

  linkResumed(): void {
    this.#poller.resume();
  }

  withJobMetadata(message: Record<string, unknown>): Record<string, unknown> {
    if (message.type !== "user" || !this.#jobs.size) return message;
    const content = (message.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return message;
    for (const block of content as Array<{ type?: string; tool_use_id?: string }>) {
      if (block.type !== "tool_result" || !block.tool_use_id) continue;
      const job = [...this.#jobs.values()].find((candidate) => candidate.toolUseId === block.tool_use_id);
      if (job) return { ...message, tool_use_result: { backgroundTaskId: job.id } };
    }
    return message;
  }

  #task(id: string, toolUseId: string, description: string): Task {
    return { id, toolUseId, description: clipUtf8(description, 1024),
      startedAt: performance.now(), runId: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}` };
  }

  #event(task: Task, subtype: string) {
    return {
      type: "system", subtype, session_id: this.claudeSessionId, uuid: randomUUID(),
      task_id: task.id, tool_use_id: task.toolUseId, run_id: task.runId,
    };
  }

  async #start(task: Task): Promise<void> {
    this.publisher.add(Kind.BGTASK_STARTED, {
      ...this.#event(task, "task_started"), task_type: SHELL, description: task.description, is_backgrounded: true,
    });
    try {
      await this.device.patch({ bgtasksStarted: [create(PatchSessionState_BackgroundTaskSchema, {
        taskId: task.id, toolUseId: task.toolUseId, kind: SHELL, description: task.description,
      })] });
    } catch (error) {
      if (!(error instanceof RejectedError) || error.code !== SessionReply_Rejected_Code.LIMIT) throw error;
      this.log.warn("remote background task could not be recorded", { session_id: this.device.sessionId, task_id: task.id });
    }
  }

  #rememberJob(callId: string, id: string): void {
    if (!callId || !id) return;
    this.#jobByCall.set(callId, id);
    if (this.#jobByCall.size > 1024) this.#jobByCall.delete(this.#jobByCall.keys().next().value!);
  }

  async startJob(bash: BashResult, toolUseId: string, callId: string, description: string): Promise<void> {
    this.#rememberJob(callId, bash.jobId);
    await this.#job(bash.jobId, toolUseId, callId, description, bash.outputPath)?.ready;
  }

  #job(id: string, toolUseId: string, callId: string, description: string, outputPath: string): Job | undefined {
    const existing = this.#jobs.get(id);
    if (existing) {
      if (existing.callId !== callId) return;
      // A job snapshot can arrive before the submitting call's result.
      if (!existing.commandLabel && description) {
        existing.commandLabel = description;
        existing.description = clipUtf8(description, 1024);
      }
      return existing;
    }
    if (this.#seenJobs.has(id) || this.#closed.signal.aborted) return;
    this.#seenJobs.add(id);
    if (this.#seenJobs.size > 1024) this.#seenJobs.delete(this.#seenJobs.values().next().value!);
    const job: Job = { commandLabel: description, ...this.#task(id, toolUseId, description), callId, outputPath, ready: Promise.resolve() };
    this.#jobs.set(id, job);
    job.ready = this.#start(job);
    if (outputPath) this.#poller.add(id, toolUseId);
    return job;
  }

  async observeJobs(jobs: readonly SessionState_Job[]): Promise<void> {
    for (const snapshot of jobs) {
      const id = snapshot.key?.jobId;
      if (!id || snapshot.device !== this.device.device) continue;
      this.#rememberJob(snapshot.callId, id);
      if (snapshot.handed) continue;
      const job = this.#job(id, snapshot.toolUseId, snapshot.callId, snapshot.description, snapshot.outputPath);
      if (!job) continue;
      job.snapshot = snapshot;
      await job.ready;
    }
  }

  async finishJobs(): Promise<RemoteNote[]> {
    const notes: RemoteNote[] = [];
    for (const job of this.#jobs.values()) {
      const snapshot = job.snapshot;
      if (!snapshot?.key || !terminalJob(snapshot.state)) continue;
      await job.ready;
      const { state, exitCode } = snapshot;
      const command = `Background command "${job.commandLabel}"`;
      const status = state === State.KILLED ? "stopped" : state === State.EXITED && exitCode === 0 ? "completed" : "failed";
      const summary = state === State.LOST ? lostTaskSummary(job.id) : clipTaskText(
          state === State.KILLED ? `${command} was stopped`
          : status === "completed" ? `${command} completed (exit code 0)` : `${command} failed with exit code ${exitCode}`);
      const output = state === State.LOST ? undefined : await this.#poller.final(job.id, OUTPUT_READ_MS);
      this.#poller.remove(job.id);
      await this.device.patch({ handedJobs: [snapshot.key] });
      this.#jobs.delete(job.id);
      this.publisher.add(Kind.BGTASK_ENDED, {
        ...this.#event(job, "task_notification"), status, summary, output_file: job.outputPath,
        ...(state === State.LOST ? { reason: "worker_restart" } : {}),
        ...(output ? { circus_output: withEndMarker(output, state === State.KILLED ? "\n[killed]\n" : `\n[exited with code ${exitCode}]\n`) } : {}),
      });
      if (job.stopNote) notes.push({ kind: "bgtask_stopped", text: bgtaskStoppedText(job.id, job.description) });
      notes.push({
        kind: state === State.LOST ? "lost_bgtask" : "job_notice",
        text: state === State.LOST ? lostTaskText(job.id, job.toolUseId, job.description)
          : taskNotification(job.id, job.toolUseId, status, summary, { outputFile: job.outputPath }),
        taskNotification: true, job: snapshot.key, rowTask: job.id,
        jobEvent: {
          job_id: job.id, call_id: snapshot.callId, tool_use_id: job.toolUseId, device: snapshot.device,
          state: State[state].toLowerCase(), exit_code: exitCode, output_path: job.outputPath,
        },
      });
    }
    return notes;
  }

  async recover(call: SessionState_Call): Promise<RemoteNote | undefined> {
    const id = call.callId;
    if (call.toolUseId.startsWith("circus_") || (!call.noticeOwed && call.outcome === CallOutcome.CANCELLED)) {
      await this.device.patch({ persisted: { callIds: [id] } });
      return;
    }
    const initial = call.noticeOwed || !call.returned || call.outcome === CallOutcome.RESULT || pendingOutcome(call.outcome)
      ? await this.#query(id) : undefined;
    const update = initial?.update;
    if (!call.returned && call.outcome !== CallOutcome.OFFLINE && (update?.case === "offline" ||
      (update?.case === "unknown" && update.value.reason === "DEVICE_OFFLINE"))) throw new DeviceOfflineError();
    if (!call.noticeOwed && initial && interruptedCall(initial)) {
      await this.device.patch({ persisted: { callIds: [id] } });
      return;
    }
    const description = `${call.tool} call on ${call.device}`;
    const wasRunning = pendingOutcome(call.outcome);
    const waiting = initial ? pendingCall(initial) && (!call.returned || wasRunning) : wasRunning;
    let unavailable = false;
    if (call.noticeOwed || waiting) {
      if (!call.noticeOwed) {
        try {
          await this.device.patch({ awaitingCallIds: [id] });
        } catch (error) {
          if (!(error instanceof RejectedError) || error.code !== SessionReply_Rejected_Code.LIMIT) throw error;
          unavailable = true;
        }
      }
      if (!unavailable) {
        const task = { ...this.#task(id, call.toolUseId, description), call };
        await this.#start(task);
        if (initial && !pendingCall(initial)) return this.#finishCall(task, initial);
        this.#calls.set(id, task);
        const progress = wasRunning ? "is still running" : "is awaiting its result";
        return { kind: "recovered_call", callId: id,
          text: `${description} ${progress} as background task ${id}. A completion notice will follow. To stop it, use TaskStop with task_id "${id}".` };
      }
    }
    return this.#callNotice(call, unavailable ? undefined : initial, false, unavailable);
  }

  async pollCalls(): Promise<RemoteNote[]> {
    const notes: RemoteNote[] = [];
    for (const [id, task] of this.#calls) {
      const update = await this.#query(id);
      if (pendingCall(update)) continue;
      if (task.stopNote) notes.push({ kind: "bgtask_stopped", text: bgtaskStoppedText(id, task.description) });
      notes.push(this.#finishCall(task, update));
    }
    return notes;
  }

  #finishCall(task: RecoveredCall, update: CallUpdate): RemoteNote {
    this.#calls.delete(task.id);
    this.#finishedCalls.set(task.id, { main: stopReply(task.id, update, false), agent: stopReply(task.id, update, true) });
    if (this.#finishedCalls.size > 1024) this.#finishedCalls.delete(this.#finishedCalls.keys().next().value!);
    this.publisher.add(Kind.BGTASK_ENDED, {
      ...this.#event(task, "task_notification"), status: callStatus(update), output_file: "",
      summary: `${task.description} finished.`,
    });
    return this.#callNotice(task.call, update, true);
  }

  async #query(id: string): Promise<CallUpdate> {
    const update = await this.link.queryDeviceCall(id, this.signal).catch((error: unknown) => {
      if (!(error instanceof DOMException) || error.name !== "TimeoutError") throw error;
      return create(CallUpdateSchema, { callId: id, update: { case: "unknown", value: { reason: "QUERY_TIMEOUT" } } });
    });
    checkCallFence(update);
    return update;
  }

  #callNotice(call: SessionState_Call, update: CallUpdate | undefined, late: boolean, unavailable = false): RemoteNote {
    const retained = update?.update.case === "result" ? update.update.value.output : undefined;
    const detail = update?.update.case === "result" ? update.update.value.detail : undefined;
    const jobId = (detail?.case === "bash" && detail.value.jobId) || this.#jobByCall.get(call.callId);
    // Zero is also the default exit code on a background handoff.
    const ambiguous = call.tool.toLowerCase() === "bash" && detail?.case !== "bash" && call.exitCode === 0;
    const known = jobId ? `The command moved to the background as job ${jobId}. The job notification carries the final status.`
      : call.exitCode === undefined || ambiguous ? "Outcome: result." : `The command exited with code ${call.exitCode}.`;
    const missing = unavailable || !update || pendingCall(update) || update.update.case === "lost" ||
      (update.update.case === "result" && !retained) ||
      (update.update.case === "rejected" && update.update.value.code === Code.NOT_FOUND);
    const status = missing ? undefined : callStatus(update);
    const output = !missing && (late || !call.returned)
      ? inlineResult(deviceOutput(update, this.device.agent), call.tool, detail) : undefined;
    const outcome = output ? outputText(output) : retained
      ? (retained.isError ? "The device returned a tool error." : known)
      : jobId || (call.returned && call.outcome === CallOutcome.RESULT) ? known
      : update && !pendingCall(update) ? outputText(deviceOutput(update, this.device.agent))
        : call.outcome === CallOutcome.OFFLINE ? deviceErrors.offline(this.device.agent)
          : call.outcome === CallOutcome.REJECTED ? deviceErrors.rejected
            : deviceErrors.lost;
    const images: NoteImage[] = [];
    for (const block of output?.content ?? []) {
      if (block.type !== "image") continue;
      const { data, mimeType } = block;
      if (mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/gif" || mimeType === "image/webp") {
        images.push({ type: "image", source: { type: "base64", data, media_type: mimeType } });
      }
    }
    return {
      kind: late ? "call_notice" : "recovered_call", callId: call.callId,
      ...(late ? { lateCallId: call.callId, rowTask: call.callId } : {}),
      text: taskNotification(call.callId, call.toolUseId, status, `${call.tool} call on ${call.device} finished.`, { result: outcome }),
      taskNotification: true, images,
    };
  }

  /** A model stop of a job is submitted under the model's tool use ID by RemoteDevice. */
  async stopFromModel(id: string, signal: AbortSignal, agentId = "") {
    const call = this.#calls.get(id);
    if (call) {
      return stopReply(id, await this.link.cancelDeviceCall(this.device.sessionId, this.device.epoch, id, signal), this.device.agent || !!agentId);
    }
    const finished = this.#finishedCalls.get(id);
    if (finished) return this.device.agent || agentId ? finished.agent : finished.main;
    const job = this.#jobs.get(id);
    if ((job?.snapshot && terminalJob(job.snapshot.state)) || (!job && this.#seenJobs.has(id))) return taskStopNotFound(id);
  }

  async stopFromWeb(id: string): Promise<void> {
    const task = this.#jobs.get(id) ?? this.#calls.get(id);
    if (!task || task.stopping) return;
    task.stopNote = true;
    task.stopping = true;
    const signal = AbortSignal.any([this.signal, this.#closed.signal, AbortSignal.timeout(10_000)]);
    try {
      if (this.#calls.has(id)) {
        const update = await this.link.cancelDeviceCall(this.device.sessionId, this.device.epoch, id, signal);
        checkCallFence(update);
        if (update.update.case === "rejected") throw new Error("The device did not cancel the call.");
      } else {
        const update = await this.#stopJob(id, signal);
        if (deviceOutput(update).isError) throw new Error("The device did not stop the job.");
      }
    } catch (error) {
      if (error instanceof FencedError || error instanceof ReleaseRequiredError) throw error;
      task.stopping = false;
      this.log.warn("stopping a remote background task failed", { session_id: this.device.sessionId, task_id: id });
    }
  }

  async #stopJob(id: string, signal: AbortSignal): Promise<CallUpdate> {
    return this.device.internal({ case: "taskStop", value: create(TaskStopRequestSchema, { jobId: id }) }, signal);
  }

  async close(releaseIdle: boolean, listJobs: (signal: AbortSignal) => Promise<SessionState_Job[]>): Promise<void> {
    this.#closed.abort();
    this.#poller.close();
    if (!releaseIdle || !this.#jobs.size) return;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(3_000)]);
    let snapshots: Map<string, SessionState_Job>;
    try {
      snapshots = new Map((await listJobs(signal)).map((job) => [job.callId, job]));
    } catch {
      return;
    }
    // A successfully stopped job is acknowledged as part of release. Its task
    // row remains for the next lease to tell the model about the loss.
    for (const job of this.#jobs.values()) {
      if (signal.aborted) return;
      const snapshot = snapshots.get(job.callId);
      if (!snapshot?.key || terminalJob(snapshot.state)) continue;
      try {
        const update = await this.#stopJob(job.id, signal);
        if (deviceOutput(update).isError) continue;
        await this.device.patch({ persisted: { jobs: [snapshot.key] } }, signal);
        const payload = endedTaskPayload(this.claudeSessionId, randomUUID(), { taskId: job.id, toolUseId: job.toolUseId },
          closedTaskSummary(job.id, SHELL, job.description), "session_released", { outputFile: job.outputPath, runId: job.runId });
        const output = this.#poller.cached(job.id);
        this.publisher.add(Kind.BGTASK_ENDED, output ? { ...payload, circus_output: output } : payload);
      } catch (error) {
        if (error instanceof FencedError || error instanceof ReleaseRequiredError) return;
        this.log.warn("remote background job stop at release failed", { session_id: this.device.sessionId, task_id: job.id });
      }
    }
  }

  async #readOutput(job: Job): Promise<TaskOutput> {
    const f = "'" + job.outputPath.replaceAll("'", "'\\''") + "'";
    const size = TASK_OUTPUT_BYTES;
    // Use the sampled size for both offsets so an append cannot change the
    // tail. Base64 preserves control bytes and whitespace through Bash.
    const command = `set -o pipefail; f=${f}; if [ ! -e "$f" ] && [ -x "\${f%/*}" ]; then echo ${OUTPUT_MISSING}; exit 0; fi; ` +
      `n=$(wc -c < "$f") && echo "$n" && ` +
      `tail -c +$(( n > ${size} ? n - ${size} + 1 : 1 )) "$f" | head -c $(( n < ${size} ? n : ${size} )) | base64 | tr -d '\\n'`;
    const signal = AbortSignal.any([this.signal, this.#closed.signal, AbortSignal.timeout(OUTPUT_READ_MS)]);
    let update: CallUpdate;
    try {
      update = await this.device.internal({ case: "bash", value: create(BashRequestSchema, {
        command, cwd: this.device.startCwd, workingDirs: [this.device.startCwd], description: "Read background task output",
      }) }, signal, `circus-output-${randomUUID()}`);
    } catch (error) {
      if (error instanceof FencedError || error instanceof ReleaseRequiredError) this.onFatal(error);
      throw error;
    }
    const output = deviceOutput(update, this.device.agent);
    const [count, encoded = ""] = outputText(output).trim().split("\n");
    if (!output.isError && count === OUTPUT_MISSING) throw new OutputMissing("The background output file is missing.");
    const total = Number(count);
    const bytes = Buffer.from(encoded, "base64");
    if (output.isError || !/^\d+$/.test(count.trim()) || !Number.isSafeInteger(total) || bytes.length !== Math.min(total, size)) {
      throw new Error("The device did not return a background task output snapshot.");
    }
    let start = 0;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    const decoded = bytes.subarray(start).toString();
    const tail = tailUtf8(decoded, size);
    return { output: tail, total_bytes: total, truncated: start > 0 || total > bytes.length || tail !== decoded };
  }
}

function callStatus(update: CallUpdate): string {
  if (interruptedCall(update)) return "stopped";
  // Check the original execution status without encoding images for delivery.
  const output = update.update.case === "result" ? update.update.value.output : undefined;
  return output && !output.isError ? "completed" : "failed";
}

function stopReply(id: string, update: CallUpdate, agent: boolean) {
  checkCallFence(update);
  const offlineResult = update.update.case === "unknown" && update.update.value.reason === "DEVICE_OFFLINE";
  const summary = clipUtf8(outputText(deviceOutput(update, agent)), 1024) || "The device returned a result.";
  const text = offlineResult ? summary
    : pendingCall(update) ? `Cancellation requested for call ${id}.`
    : interruptedCall(update) ? `Call ${id} was stopped.`
    : update.update.case === "rejected" ? `Could not cancel call ${id}. ${summary}`
    : `Call ${id} finished. ${summary}`;
  return { content: [{ type: "text" as const, text }],
    ...(update.update.case === "rejected" ? { isError: true } : {}) };
}

function interruptedCall({ update }: CallUpdate): boolean {
  return update.case === "cancelled" || (update.case === "result" &&
    (update.value.fault?.code === DaemonFault_Code.ABANDONED_AFTER_CANCEL ||
      (update.value.detail.case === "bash" && update.value.detail.value.interrupted)));
}

function withEndMarker(output: TaskOutput, marker: string): TaskOutput {
  const body = output.output.replace(/\n\[exited with code -?\d+\]\n$/, "");
  const text = body + marker;
  const tail = tailUtf8(text, TASK_OUTPUT_BYTES);
  return {
    output: tail, total_bytes: output.total_bytes - Buffer.byteLength(output.output.slice(body.length)) + Buffer.byteLength(marker),
    truncated: output.truncated || tail !== text,
  };
}
