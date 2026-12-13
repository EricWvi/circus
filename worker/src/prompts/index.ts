import type { SessionReply_Identity } from "@circus/proto/circus/v1/worker_link_pb";
import { identityPrompt } from "./identity.js";
import { ledgerPrompt } from "./ledger.js";
import { agentLibraryPrompt, libraryPrompt } from "./library.js";

export { memorySection, type MemoryScenario } from "./memory.js";

export function snapshotDenial(issues: boolean): string {
  return issues
    ? "The directory is read-only for this session. Put proposed Ledger decisions or memories in your reply or an issue comment for the main session."
    : "The directory is read-only for this session. Put proposed memories in your reply for the main session.";
}

export function memoryReadOnly(agent: boolean, snapshotPathsReadOnly: boolean): boolean {
  return agent || snapshotPathsReadOnly;
}

export interface PromptScenario {
  cli: "claude" | "codex";
  agent: boolean;
  orchestrator: boolean;
  issues: boolean;
  ledger?: { path: string; readOnly: boolean };
  identity?: SessionReply_Identity;
  device?: string;
  projectInstructions?: string;
  permissionMode?: string;
}

function approvalPrompt(mode?: string): string {
  const questions = "When you use request_user_input, Circus shows your questions to the user in a card. End your turn and wait for the user's answer in the next message.";
  if (mode !== "ask" && mode !== "auto-review") return questions;
  return [
    "In Ask for approval or Auto-review mode, a command, file change, permission request, or tool call that Circus declines has been sent to the user for approval. End your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry the same action unchanged.",
    questions,
  ].join("\n");
}

export function instructionSections(s: PromptScenario): string[] {
  return [
    s.ledger?.path ? ledgerPrompt(s.ledger.path, s.ledger.readOnly) : "",
    s.agent ? agentLibraryPrompt : libraryPrompt,
    s.cli === "claude" ? s.device ?? "" : "",
    s.cli === "claude" ? s.projectInstructions ?? "" : "",
    s.identity ? identityPrompt(s.identity, s) : "",
    s.cli === "codex" && !s.agent ? approvalPrompt(s.permissionMode) : "",
  ].filter(Boolean);
}
