import { ProjectContextResult_ContextFile_Scope as Scope, type ProjectContextResult, type ProjectContextResult_ContextFile } from "@circus/proto/circus/v1/device_pb";

export const devicePrompt = `# Device
Every file and shell tool call runs on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. Paths in "[Image: source: …]" notes are on the computer running this conversation, not on the device: no tool can read them.`;

const worktreeNotes = [
  " - This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root.",
  " - The git stash stack is shared with the main checkout and all other worktrees, and other Claude sessions may push or pop it concurrently. Never use bare `git stash` / `git stash pop` — you could pop another session's changes. Prefer a temporary WIP commit to set work aside; if you must stash, use `git stash push -u -m \"<unique-tag>\"`, immediately capture your entry's SHA via `git stash list --format='%H %gs'`, restore with `git stash apply <sha>` (not pop), and afterwards drop the entry, re-finding its current `stash@{n}` by tag first.",
];

export const deviceHeader = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# Device environment\n";

export function deviceReminder(cwd: string, { environment, git }: ProjectContextResult): string {
  const { platform, arch, osVersion, hostname, shell, timeZone } = environment!;
  const lines = [
    ` - Primary working directory: ${cwd}`,
    ...(git?.isWorktree ? worktreeNotes : []),
    ` - Is a git repository: ${!!git}`,
    ` - Platform: ${platform}`,
    ` - Architecture: ${arch}`,
    ` - OS Version: ${osVersion}`,
    ` - Hostname: ${hostname}`,
    ` - Shell: ${shell}`,
  ];
  if (timeZone) lines.push(` - Time zone: ${timeZone}`);
  if (git && !git.statusUnavailable) {
    lines.push("# gitStatus", [
      "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
      `Current branch: ${git.currentBranch}`,
      `Main branch (you will usually use this for PRs): ${git.mainBranch}`,
      ...(git.userName ? [`Git user: ${git.userName}`] : []),
      `Status:\n${git.status || "(clean)"}`,
      `Recent commits:\n${git.recentCommits}`,
    ].join("\n\n"));
  }
  return deviceHeader + [...lines, "</system-reminder>"].join("\n");
}

export type InstructionFile = Pick<ProjectContextResult_ContextFile, "scope" | "path" | "importedBy" | "content" | "truncated" | "error">;

export function projectInstructions(files: InstructionFile[]): string {
  const sections = files.filter((file) => file.scope === Scope.PROJECT && !file.error).map(({ path, content, truncated }) => {
    const body = truncated ? `${content}${content.endsWith("\n") ? "" : "\n"}[This file was truncated.]` : content;
    return `Contents of ${path} (project instructions, checked into the codebase):\n\n${body}${body.endsWith("\n") ? "\n" : "\n\n"}`;
  });
  if (!sections.length) return "";
  return "Codebase instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n" +
    sections.join("");
}
