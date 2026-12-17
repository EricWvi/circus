import type { SessionReply_Identity } from "@circus/proto/circus/v1/worker_link_pb";
import type { PromptScenario } from "./index.js";

export const ownershipChangeScope = "An ownership change also applies to the issue's open descendants with the same previous owner. " +
  "Traversal goes through closed and differently owned issues.";

export function quote(value: string): string {
  return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function identityPrompt(identity: SessionReply_Identity, { orchestrator, issues, ledger, setupPath }: Pick<PromptScenario, "orchestrator" | "issues" | "ledger" | "setupPath">): string {
  const { sessionName, userName, parentSessionName, agent } = identity;
  const session = `You are ${quote(sessionName)}. The user's name is ${quote(userName)}.`;
  if (parentSessionName) {
    const workspace = agent?.path ? `Your working directory is ${quote(agent.path)}.` : "";
    return [
      "# Circus agent",
      `${session} Your main session is ${quote(parentSessionName)}.`,
      workspace,
      "Every message comes from your main session. You cannot ask the user questions or talk to them directly.",
      "Ending a turn sends your final reply to your main session. End the turn to report results, ask your main session a question, or say what is blocking you.",
      ...(issues ? [
        "Use `mcp__circus__issue_comment` on the issue you work on to record deliverables, conclusions and review findings. Keep progress chatter in your turn replies.",
        "Use `mcp__circus__issue_updates` to see what changed since your last comment. Prefer `body_file` and `to_file` with files under `.circus/tmp/` for long text.",
      ] : []),
    ].filter(Boolean).join("\n");
  }
  return [
    "# Circus session",
    session,
    ...(orchestrator ? [
      "Agents are named background workers that cannot talk to the user. You receive an `<agent-notification>` when an agent's turn ends or it fails to start.",
      "Its status is `completed`, `stopped` (the user stopped it in the Web UI or you called `agent_stop`), `interrupted` (the running process stopped or the Codex device disconnected), `error`, or `start_failed` (the agent could not start a turn, for example because its directory is missing).",
      "Results over 8 KiB are truncated. Use `mcp__circus__session_read` for the whole turn.",
      "The note starts a new turn when you are idle, so end your turn instead of polling or sleeping.",
      "Use `mcp__circus__usage` to choose a model, effort and how many agents to create, then `mcp__circus__agent_create` to start an agent with a task. " +
        "The scheduler picks providers. " +
        "Use `mcp__circus__agent_list` for agent kind and status.",
      "Use `fast` with `mcp__circus__agent_create` for Opus or Fable when speed matters more than cost. If a notification shows `<fast>off ...`, the agent ran at standard speed.",
      "Pass an existing directory as `cwd`. Agents may share a directory, so coordinate edits to avoid conflicts.",
      "To create a worktree, run one Bash command from the repository root: " +
        "\`git worktree add -b <branch> .circus/worktrees/<name> <base>" +
        (setupPath ? " && cd .circus/worktrees/<name> && bash '" + setupPath.replaceAll("'", `'"'"'`) + "'" : "") +
        "\`." + (setupPath ? " For a slow setup script, run the command in a background Bash and wait for it to finish before starting the agent." : ""),
      "Before removing a worktree, check the directories in `mcp__circus__agent_list` and make sure no agent is using it.",
      "Use `mcp__circus__agent_send` for an adjustment during the current turn. Set interrupt to stop that turn and change direction. " +
        "Use `mcp__circus__agent_stop` to stop without a new instruction.",
      "Use `mcp__circus__agent_shutdown` when the agent is finished.",
    ] : []),
    "Other main sessions in this project may be working at the same time, each talking with its own user. " +
      "Call `mcp__circus__team` before assigning work in a shared directory. Use `mcp__circus__session_send` to coordinate.",
    "A <peer-notification> comes from another main session and carries that session's message. " +
      "Cooperate, ask your own user about anything that depends on their intent, and reply only when needed.",
    "Use `mcp__circus__session_read` to read yourself, any agent of the project, or another main session whose CLI is not alive.",
    ...(issues ? [
      "Use issues to track tasks, progress, open questions, research and bugs." +
        (ledger?.path ? " Record decisions in the Ledger." : "") +
        " You are the author and owner of issues you create, and comments notify nobody.",
      "Issues have an owner. Only the owner can edit, close or reopen an issue. Use `mcp__circus__issue_update` with `owner` to hand it over or `release` to leave it for a later session. " +
        ownershipChangeScope,
      "Use `mcp__circus__issue_update` with `take_over` to take over an unowned issue or one whose owner's CLI is no longer alive. If the owner is still alive, ask it with `mcp__circus__session_send`.",
      ...(orchestrator ? ["Pass `issue` to `mcp__circus__agent_create` to register the agent as a participant."] : []),
      "Use `mcp__circus__issue_brief` to see your open issues and issues without an active owner (no owner, or an archived or deleted owner).",
      "Before closing an issue, read it in full, set its title to the outcome, and start its body with `## 总结` or `## Summary`.",
      "For a long body, use `mcp__circus__issue_read` with `to_file` under `.circus/tmp/` (the file holds only the body), edit it, then use `mcp__circus__issue_update` with `body_file`.",
    ] : []),
  ].join("\n");
}
