# Library

English | [中文](library.zh.md)

The Library holds a user's uploaded files and folder snapshots. It belongs to
the user, not to a project, so every session of the user can refer to it.
Items sit at the top level, each with its own id; a folder is an immutable
snapshot, and a file inside it is addressed by the folder's id and its
relative path. Names need not be unique, and writing always creates a new
item: nothing in the Library is overwritten. The Web UI lists items on the
Library page, and a conversation refers to them as
`circus://library/<item_id>[/<path>]` links, which open in the side panel.

This page covers what sessions do with the Library and what the model is
told. The rest is documented elsewhere:

- components and code: [architecture.md, "The Library"](../architecture.md#the-library);
- storage, quota and cleanup: [operations.md, "Library storage"](../operations.md#library-storage);
- browser API: [web-api.md, "Library"](../web-api.md#library);
- upload approval and previews: [security.md, "Library uploads"](../security.md#library-uploads) and
  ["Library previews"](../security.md#library-previews);
- protocol: [wire/worker-link.md, "Library on the worker link"](../wire/worker-link.md#library-on-the-worker-link) and
  [wire/daemon-link.md, "Library transfers on the daemon link"](../wire/daemon-link.md#library-transfers-on-the-daemon-link);
- the worker's side in detail: [worker/DESIGN.md, "Library"](../../worker/DESIGN.md#library).

## In a session

The worker serves three tools from its in-process `circus` MCP server
(`worker/src/library/`). File content moves between the Library and the
session's device over the daemon link, so the tools work the same in local
and remote mode. Downloads land in, and relative upload paths start from,
the session's start directory (an agent's `cwd`), not the main thread's
current directory, so the session keeps one `.circus/`.

- **`library_list`** lists the user's top-level items, or the entries of one
  directory in a folder, in pages of about 20 KiB.
- **`library_read`** downloads a copy of an item, or of one file or
  directory in a folder, to `.circus/library/` in the session's start directory on the device. The
  daemon verifies its size and SHA-256 and installs it read-only (mode
  0400); a cached copy whose metadata still matches is reused. Text (with
  line numbers, `offset` and `limit`) and images up to 5 MiB also come back
  inline; for other types the model gets only the path and works on the
  copy with its own tools.
- **`library_upload`** creates a new item from a local file or folder
  (regular files and directories only). It needs the user's approval every
  time, in every permission mode: the daemon scans the path, the user sees
  an approval card with the absolute path, kind, file count, byte count and
  name, and the approval binds the scan's fingerprint, so content changed
  after the approval fails the upload. There is no "always allow". Agents do
  not get this tool.

The daemon prepares `.circus/` in the session's start directory before
the first turn: it ignores itself in Git, and `.circus/local/` is the place
for files derived from Library items that do not belong in the project. An
agent's `.circus/local/` is the one in its `cwd`: sessions that share the
directory share it, and it goes when the directory is removed.

## Prompts

This section quotes everything circus tells the model about the Library.
The system section is in `worker/src/prompts/library.ts` (snapshots in
`worker/test/prompts/__snapshots__/`); tool descriptions and results are in
`worker/src/library/`.

### Where each session gets it

| Session | System section | Tools | Upload |
| --- | --- | --- | --- |
| Claude Code main session | Main version, appended to the end of the system prompt | list and read pre-allowed; upload | Dedicated PreToolUse hook and `canUseTool`: the call is denied and an approval card goes to the user |
| Claude Code agent | Agent version, appended to the end of the system prompt | list and read; upload is in `disallowedTools` | — |
| Codex main session | Main version, one `turn/start.additionalContext` entry (a developer message) | list, read, upload in the `mcp__circus` namespace | The MCP handler fails the call and an approval card goes to the user |
| Codex agent | Agent version, one `additionalContext` entry | list and read; upload is not mounted | — |

Every session gets the section; its text does not depend on the session's
state, so it never changes the prompt prefix. Claude Code's CLI subagents
get no Library section (see [Features](README.md)) but can call the main thread's Library
tools; an upload from one still needs the approval card.

### System section, main session

```
# Library
The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.
Use `mcp__circus__library_list` to browse, `mcp__circus__library_read` to download a copy and view text or images, and `mcp__circus__library_upload` to share a local file or folder as a new Library item.
- Library copies under `.circus/library/` are read-only. Do not modify them.
- Writing to the Library always creates a new item. Never overwrite an existing file or folder.
- Write files you derive from Library items that do not belong in the project, such as converted files or reports, under `.circus/local/`.
- Each upload shows the user an approval card with the path, file count, size and name. The call is declined until the user approves it, and then you will be told to retry it.
```

### System section, agent

```
# Library
The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.
Use `mcp__circus__library_list` to browse and `mcp__circus__library_read` to download a copy and view text or images. If you need to upload to the Library, tell your main session.
- Library copies under `.circus/library/` are read-only. Do not modify them.
- Write files you derive from Library items that do not belong in the project, such as converted files or reports, under `.circus/local/`.
- Files under `.circus/local/` are not committed and may be lost if the directory is removed. Name them in your report so your main session can keep them.
```

### Tool descriptions

| Tool | Description | Parameters |
| --- | --- | --- |
| `library_list` | List this user's top-level Library items or the entries of one folder directory. | `item_id`: Folder item ID. Omit to list top-level items. `path`: Directory path inside the folder. `page_token`: Next page token from an earlier list result. |
| `library_read` | Download an immutable Library item or file to `.circus/library/` in the session's start directory, with inline text or image content when possible. | `item_id`: Library item ID. `path`: File path inside the folder. Omit to download the whole item. `offset`: First line of inline text, counting from 1. `limit`: Maximum lines of inline text. |
| `library_upload` | With the user's approval, upload a local file or folder as a new Library item. | `path`: Local file or folder path, absolute or relative to the session's start directory. `name`: Name for the new Library item. Defaults to the local basename. |

### Tool results

A `library_read` result starts with:

```
Library copy is available at "/project/.circus/library/lib_example.txt" (12 bytes). It is a read-only copy of [text.txt](circus://library/lib_example) (Library item lib_example). Do not modify it. You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".
```

followed by the inline text or image when there is one. A successful
upload returns `Created a new Library item [name](circus://library/<item_id>).`

### Upload approval

The first call of an upload is refused while the card waits for the user.
Claude Code's denial reason:

```
Upload denied pending user approval. This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

Codex's tool error:

```
Upload was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged.
```

When the user approves, the control plane sends an ordinary user message
(`internal/prompts/approvals.go`), and the retried call uses the one-time
grant:

```
The user approved this mcp__circus__library_upload call on device "laptop" once: {"path":"/project/report.pdf","kind":"file","files":1,"bytes":2048,"name":"report.pdf"}
Retry it now.
```

This example uses a remote session. Local sessions omit `on device "laptop"`.
