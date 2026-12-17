import { ProjectContextResult_ContextFile_Scope as Scope, type ProjectContextResult, type ProjectContextResult_ContextFile } from "@circus/proto/circus/v1/device_pb";
import { completeLines } from "./project-instructions.js";

export const devicePrompt = `# Device
File and shell tools normally run on the user's device, not on the computer running this conversation. The device's environment and git status are in "# Device environment" and "# gitStatus" at the start of the conversation. The "# Environment" and "# Environment update" sections describe the computer running this conversation: don't take a platform, shell or path for a tool call from it. "Today's date" is the date on that computer: convert it to the device's time zone, given in that context, before you use it. The difference is expected: do not run commands to verify which one applies. To see an image again, use Read on the path in "[Image: source: …]". Commands cannot reach that path. To process the image, use the original file on the device.`;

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

const preamble = "Codebase instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n";

export const projectHeader = "<system-reminder>\n" + preamble;

export function projectReminder(instructions: string): string {
  return instructions ? "<system-reminder>\n" + instructions + "</system-reminder>" : "";
}

// Paths and formatting can dwarf the collected file contents. Apply the
// same UTF-8 budget before wrapping the text for any Claude recipient.
export const maxInstructionBytes = 300 * 1024;
const truncation = "[This file was truncated.]\n\n";

export function projectInstructions(files: InstructionFile[]): string {
  const readable = files.filter((file) => file.scope === Scope.PROJECT && !file.error);
  if (!readable.length) return "";
  const sections = [preamble];
  let remaining = maxInstructionBytes - Buffer.byteLength(preamble);
  for (const [index, { path, content, truncated }] of readable.entries()) {
    const heading = `Contents of ${path} (project instructions, checked into the codebase):\n\n`;
    const body = content.endsWith("\n") ? content : content + "\n";
    const section = heading + body + (truncated ? truncation : "\n");
    const size = Buffer.byteLength(section);
    // Reserve the notice in case even the next file's heading won't fit.
    const reserve = index < readable.length - 1 ? truncation.length : 0;
    if (size + reserve > remaining) {
      const space = remaining - Buffer.byteLength(heading) - truncation.length;
      if (space >= 0) sections.push(heading, completeLines(body, space));
      sections.push(truncation);
      break;
    }
    sections.push(section);
    remaining -= size;
  }
  return sections.join("");
}
