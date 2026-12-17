export const attachmentPrompt = [
  "# Attachments",
  "This session holds immutable user files and folder snapshots, plus attachments you create. Message attachments are downloaded to " +
    "`.circus/attachments/<id>/v<version>/<name>` under the session's start directory. Copies are read-only. Write derived files outside the project under `.circus/local/`.",
  "Use `mcp__circus__attachment_list` to browse attachments and versions and `mcp__circus__attachment_read` to download a copy and view text or images. " +
    "Use `mcp__circus__attachment_upload` to share files or folders inside the session's start directory. Copy outside files into that directory first. Pass the ID of one you created to publish a new version.",
  "In replies use Markdown links like `[name](circus://attachment/<id>)`. Append a slash and percent-encoded path segments for a folder member. " +
    "Append `?v=<n>` for a specific version. Without it the link opens the latest version.",
].join("\n");
