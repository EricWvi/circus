const libraryIntro = [
  "# Library",
  "The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` " +
    "when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.",
];
const libraryInputs = "- Do not modify original inputs, including the read-only copies in `.circus/library/`.";
const libraryOutputs = "- Write outputs under `.circus/local/`.";
export const libraryPrompt = [
  ...libraryIntro,
  "Use `mcp__circus__library_list` to browse, `mcp__circus__library_read` to download a copy and view text or images, " +
    "and `mcp__circus__library_upload` to share a local file or folder as a new Library item.",
  libraryInputs,
  "- Writing to the Library always creates a new item. Never overwrite an existing file or folder.",
  libraryOutputs,
  "- Before uploading to the Library, ask the user for approval and say exactly which file or folder you will upload.",
].join("\n");
export const agentLibraryPrompt = [
  ...libraryIntro,
  "Use `mcp__circus__library_list` to browse and `mcp__circus__library_read` to download a copy and view text or images. " +
    "If you need to upload to the Library, tell your main session.",
  libraryInputs,
  libraryOutputs,
  "- Files under `.circus/local/` are not committed and are deleted with your worktree. Name them in your report so your main session can keep them.",
].join("\n");
