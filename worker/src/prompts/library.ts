const libraryIntro = [
  "# Library",
  "The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` " +
    "when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.",
];
const libraryInputs = "- Library copies under `.circus/library/` are read-only. Do not modify them.";
const libraryOutputs = "- Write files you derive from Library items that do not belong in the project, such as converted files or reports, under `.circus/local/`.";
export const libraryPrompt = [
  ...libraryIntro,
  "Use `mcp__circus__library_list` to browse, `mcp__circus__library_read` to download a copy and view text or images, " +
    "and `mcp__circus__library_upload` to share a local file or folder as a new Library item.",
  libraryInputs,
  "- Writing to the Library always creates a new item. Never overwrite an existing file or folder.",
  libraryOutputs,
  "- Each upload shows the user an approval card with the path, file count, size and name. The call is declined until the user " +
    "approves it, and then you will be told to retry it.",
].join("\n");
export const agentLibraryPrompt = [
  ...libraryIntro,
  "Use `mcp__circus__library_list` to browse and `mcp__circus__library_read` to download a copy and view text or images. " +
    "If you need to upload to the Library, tell your main session.",
  libraryInputs,
  libraryOutputs,
  "- Files under `.circus/local/` are not committed and may be lost if the directory is removed. Name them in your report so your main session can keep them.",
].join("\n");
