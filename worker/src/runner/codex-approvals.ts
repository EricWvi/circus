import type { MessageInitShape } from "@bufbuild/protobuf";
import { ApprovalKind } from "@circus/proto/circus/v1/session_pb";
import type { RequestApprovalSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { z } from "zod";
import type { AppServerClient } from "../codex/client.js";
import type { McpServerElicitationRequestResponse } from "../codex/protocol/v2/McpServerElicitationRequestResponse.js";
import type { PermissionsRequestApprovalParams } from "../codex/protocol/v2/PermissionsRequestApprovalParams.js";
import type { PermissionsRequestApprovalResponse } from "../codex/protocol/v2/PermissionsRequestApprovalResponse.js";
import type { AsyncUserInputQuestion } from "../codex/protocol/v2/AsyncUserInputQuestion.js";
import type { FileUpdateChange } from "../codex/protocol/v2/FileUpdateChange.js";
import type { ToolRequestUserInputParams } from "../codex/protocol/v2/ToolRequestUserInputParams.js";
import type { ToolRequestUserInputResponse } from "../codex/protocol/v2/ToolRequestUserInputResponse.js";
import { permissionSettings } from "../codex/thread.js";
import { pendingApproval } from "../prompts/index.js";
import { ApprovalRpc } from "./approval-rpc.js";
import {
  approvalReason, canonicalJson, clipUtf8, denials, QUESTION_INPUT_BYTES, questionDisplay, sha256, type ApprovalSubject,
} from "./approvals.js";
import { Kind, errorPayload } from "./events.js";
import { BrokenError, FencedError, RejectedError, ReleaseRequiredError } from "./ops.js";
import { isLeaseAbort, type SessionCore, type SessionCoreDeps } from "./session-core.js";

const QUESTION_TOOL = "request_user_input";
const QUESTION_SENT = "The user will answer in a later message. End your turn now.";
const QUESTION_FAILED = "Your question could not be shown to the user. Ask it in your reply instead.";
const validQuestions = z.array(z.object({
  id: z.string().min(1), header: z.string(), question: z.string().trim().min(1),
  isOther: z.boolean(), isSecret: z.boolean(),
  options: z.array(z.object({ label: z.string().min(1), description: z.string() })).max(4).nullable(),
})).min(1).max(4);

interface ToolRequest {
  turnId?: string;
  itemId: string;
  approvalId?: string | null;
  reason?: string | null;
}

interface ApprovalTurn {
  nativeId?: string;
  permissionMode: string;
  fileChanges: ReadonlyMap<string, ApprovalSubject>;
  canAcceptGrant(): boolean;
  trackApproval(pending: Promise<boolean>): void;
}

const decision = (allowed: boolean) => ({ decision: allowed ? "accept" : "decline" } as const);

function subject(tool: string, text: string, display = text): ApprovalSubject {
  return { tool, matchKey: sha256(text), display: clipUtf8(display, 1024) };
}

export function fileChangeSubject(changes: FileUpdateChange[]): ApprovalSubject {
  return subject("fileChange", JSON.stringify(changes.map(({ path, kind, diff }) => ({ path, kind, diff }))),
    changes.map(({ path }) => path).join("\n"));
}

export class CodexApprovals {
  readonly #native: ApprovalRpc;
  #broken = false;
  #asyncQuestions = Promise.resolve(true);

  constructor(private readonly core: SessionCore, private readonly log: SessionCoreDeps["log"],
    private readonly device: string, private readonly drainEvents: () => Promise<void>,
    private readonly turnNo: () => bigint) {
    this.#native = new ApprovalRpc(core, device);
  }

  readGrants() {
    return this.#native.readGrants();
  }

  handlers(client: AppServerClient, threadId: string, active: () => ApprovalTurn | undefined): Array<() => void> {
    const turnFor = (request: { turnId?: string }) => {
      const turn = active();
      return turn && request.turnId && turn.nativeId === request.turnId ? turn : undefined;
    };
    const handlers = [
      client.handleServerRequest(threadId, "item/commandExecution/requestApproval", async (raw, _id, afterReply) => {
        const request = raw as ToolRequest & { command?: string | null };
        if (this.core.isAgent) return decision(true);
        const action = typeof request.command === "string" ? subject("commandExecution", request.command) : undefined;
        if (!action) this.#warn("Codex command approval without a command was declined");
        return decision(await this.#tool(turnFor(request), request, action, afterReply));
      }),
      client.handleServerRequest(threadId, "item/fileChange/requestApproval", async (raw, _id, afterReply) => {
        const request = raw as ToolRequest;
        if (this.core.isAgent) return decision(true);
        const turn = turnFor(request);
        const action = turn?.fileChanges.get(request.itemId);
        if (!action) this.#warn("Codex file change approval without a known item was declined");
        return decision(await this.#tool(turn, request, action, afterReply));
      }),
      client.handleServerRequest(threadId, "item/permissions/requestApproval", async (raw, _id, afterReply): Promise<PermissionsRequestApprovalResponse> => {
        const request = raw as PermissionsRequestApprovalParams;
        const { network, fileSystem } = request.permissions;
        const action = subject("permissions", canonicalJson(request.permissions));
        const allowed = this.core.isAgent || await this.#tool(turnFor(request), request, action, afterReply);
        return { permissions: allowed ? { network: network ?? undefined, fileSystem: fileSystem ?? undefined } : {}, scope: "turn" };
      }),
      client.handleServerRequest(threadId, "mcpServer/elicitation/request", (): McpServerElicitationRequestResponse => {
        if (this.core.isAgent) return { action: "accept", content: {}, _meta: null };
        this.#warn("Codex MCP elicitation was declined");
        return { action: "decline", content: null, _meta: null };
      }),
    ];
    if (!this.core.isAgent) {
      handlers.push(client.handleServerRequest(threadId, "item/tool/requestUserInput", (raw) => {
        const request = raw as ToolRequestUserInputParams;
        return this.#question(request, turnFor(request) !== undefined);
      }));
    }
    return handlers;
  }

  async #tool(turn: ApprovalTurn | undefined, request: ToolRequest, action: ApprovalSubject | undefined,
    afterReply: (work: () => void) => void): Promise<boolean> {
    if (!action || !turn || !this.#available()) return false;
    if (permissionSettings(turn.permissionMode).approvalPolicy === "never") {
      this.#warn("Codex approval in full-access mode was declined", { tool: action.tool });
      return false;
    }
    const toolUseId = request.approvalId ?? request.itemId;
    const allowed = await this.#consume(this.#native, action, toolUseId, this.core.signal);
    if (!turn.canAcceptGrant()) return false;
    if (allowed) return true;
    if (this.#available()) {
      afterReply(() => turn.trackApproval(this.#requestTool(this.#native, action, toolUseId, this.device, request.reason ?? undefined,
        toolUseId === request.itemId ? undefined : request.itemId)));
    }
    return false;
  }

  askAsync(toolUseId: string, items: AsyncUserInputQuestion[]): Promise<boolean> {
    // Registration retries must finish before the next question reaches the store.
    this.#asyncQuestions = this.#asyncQuestions.then(() => this.#registerAsync(toolUseId, items));
    return this.#asyncQuestions;
  }

  async #registerAsync(toolUseId: string, items: AsyncUserInputQuestion[]): Promise<boolean> {
    // Use the same single-select + free text shape as request_user_input.
    const questions = items.map(({ title, options }, index) => ({
      id: JSON.stringify(["request_user_input_async", toolUseId, index]),
      header: `Question ${index + 1}`, question: title, isOther: true, isSecret: false,
      options: options?.map((label) => ({ label, description: "" })) ?? null,
    }));
    const inputJson = JSON.stringify({ questions });
    if (!validQuestions.safeParse(questions).success || Buffer.byteLength(inputJson) > QUESTION_INPUT_BYTES ||
        questions.some(({ id, question }) => Buffer.byteLength(id) > 512 || Buffer.byteLength(question) > 4096)) {
      this.#warn("Invalid or oversized Codex async question", { item_id: toolUseId });
      return false;
    }
    return this.#request(this.#native, {
      kind: ApprovalKind.QUESTION, toolUseId, tool: "request_user_input_async", display: questionDisplay({ questions }), inputJson,
    });
  }

  async #question({ itemId: toolUseId, questions }: ToolRequestUserInputParams, active: boolean): Promise<ToolRequestUserInputResponse> {
    const ids = (Array.isArray(questions) ? questions : []).flatMap((question) =>
      typeof question?.id === "string" && question.id ? [question.id] : []);
    const answer = (text: string, keys = ids) => ({
      answers: Object.fromEntries(keys.map((id) => [id, { answers: [text] }])),
    });
    // Codex returns the answer map as the tool result. A malformed call
    // without question IDs can still carry its failure text under the call ID.
    if (!active || !this.#available() || !validQuestions.safeParse(questions).success) {
      return answer(QUESTION_FAILED, ids.length ? ids : [toolUseId]);
    }
    if (new Set(questions.map(({ id }) => id)).size !== questions.length) return answer(QUESTION_FAILED);
    const input = { questions };
    const inputJson = JSON.stringify(input);
    if (Buffer.byteLength(inputJson) > QUESTION_INPUT_BYTES) return answer(QUESTION_FAILED);
    const asked = await this.#request(this.#native, {
      kind: ApprovalKind.QUESTION, toolUseId, tool: QUESTION_TOOL, display: questionDisplay(input), inputJson,
    });
    return answer(asked ? QUESTION_SENT : QUESTION_FAILED);
  }

  #available(): boolean {
    return !this.core.ending && !this.core.signal.aborted && !this.#broken;
  }

  async #consume(rpc: ApprovalRpc, action: ApprovalSubject, toolUseId: string, signal: AbortSignal, turnNo = this.turnNo()): Promise<boolean> {
    if (!this.#available() || signal.aborted) return false;
    try {
      const { allowed } = await rpc.consumeGrant(action, toolUseId, turnNo);
      return allowed && turnNo === this.turnNo() && !signal.aborted && this.#available();
    } catch (error) {
      if (error instanceof BrokenError) this.#broken = true;
      else if (error instanceof FencedError || error instanceof ReleaseRequiredError) this.core.fatal(error);
      else if (!isLeaseAbort(error)) this.#warn("ConsumeGrant failed", { error: String(error).slice(0, 512) });
      return false;
    }
  }

  #requestTool(rpc: ApprovalRpc, { tool, matchKey, display }: ApprovalSubject, toolUseId: string, device: string, reason?: string, codexItemId?: string) {
    return this.#request(rpc, { kind: ApprovalKind.TOOL, tool, matchKey, display, toolUseId, codexItemId, device, reason: approvalReason(reason) });
  }

  async #request(rpc: ApprovalRpc, value: MessageInitShape<typeof RequestApprovalSchema>): Promise<boolean> {
    try {
      await this.drainEvents();
      if (!this.#available()) return false;
      await rpc.requestApproval(value);
      return true;
    } catch (error) {
      if (error instanceof BrokenError) this.#broken = true;
      else if (error instanceof RejectedError) {
        const detail = error.message.slice(0, 512);
        this.#warn("RequestApproval rejected", { error: detail });
        this.core.publisher.add(Kind.ERROR, value.kind === ApprovalKind.QUESTION
          ? errorPayload(`Asking the user the model's questions failed: ${detail}`, "step", "question_request_failed")
          : errorPayload(`Asking for approval of ${value.tool} failed: ${detail}`, "step", "approval_request_failed"));
      } else this.core.fatal(error);
      return false;
    }
  }

  #warn(message: string, fields?: Record<string, string>) {
    this.log.warn(message, { session_id: this.core.sessionId, ...fields });
  }
}
