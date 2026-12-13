import { ProjectContextResult_ContextFile_Scope as Scope, type ProjectContextResult } from "@circus/proto/circus/v1/device_pb";

export function devicePrompt(cwd: string, { environment, files }: ProjectContextResult): string {
  const { platform, arch, osVersion, hostname, shell } = environment!;
  const note = [
    "# Device",
    "Every tool call (bash, read, write, edit) runs on the user's device, not on the computer running this conversation.",
    ` - Primary working directory: ${cwd}`,
    ` - Platform: ${platform}`,
    ` - Architecture: ${arch}`,
    ` - OS Version: ${osVersion}`,
    ` - Hostname: ${hostname}`,
    ` - Shell: ${shell}`,
    "",
    `Of the environments given in this conversation (working directory, platform, OS, shell, git status), the one whose working directory is ${cwd} is the one every tool runs in. Any other one describes a computer no tool runs on: don't take a platform, shell or path for a tool call from it. Nothing has changed and there is no need to check. Paths in "[Image: source: …]" notes are on the computer running this conversation, not on the device: no tool can read them.`,
  ].join("\n");
  const sections = files.filter((file) => !file.error).map(({ scope, path, content, truncated }) => {
    const label = scope === Scope.USER ? "user's private global instructions for all projects" : "project instructions, checked into the codebase";
    const body = truncated ? `${content}${content.endsWith("\n") ? "" : "\n"}[This file was truncated.]` : content;
    return `Contents of ${path} (${label}):\n\n${body}${body.endsWith("\n") ? "\n" : "\n\n"}`;
  });
  if (!sections.length) return note;
  return note + "\n\n" +
    "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n" +
    sections.join("");
}
