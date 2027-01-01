# Library and session attachments

English | [中文](library-attachment.zh.md)

circus keeps a user's files in two places. The **Library** belongs to the
user: files and folder snapshots uploaded on the Library page, available to
every project. **Attachments** belong to one main session: the files the user
attaches to its messages or saves from the device and the files the model
publishes. Nothing in either place is overwritten. The two connect only
by copying. Choosing a
Library item for a message copies it into the session. Saving an attachment
version to the Library creates a new Library item that records the source
session. The model sees only its session's attachments and has no Library
tools. Agents have neither.

This page covers what attachments are, how they reach the model and what
the model is told. The rest is documented elsewhere:

- components and code: [architecture.md, "The Library and attachments"](../architecture.md#the-library-and-attachments);
- storage, quota and cleanup: [operations.md, "Library storage"](../operations.md#library-storage);
- browser API: [web-api.md, "Session attachments"](../web-api.md#session-attachments) and
  ["Library"](../web-api.md#library);
- upload checks and previews: [security.md, "Session attachments"](../security.md#session-attachments) and
  ["Library and attachment previews"](../security.md#library-and-attachment-previews);
- protocol: [wire/sessions.md, "Message attachments"](../wire/sessions.md#message-attachments),
  [wire/turns.md, "Attachment delivery"](../wire/turns.md#attachment-delivery),
  [wire/worker-link.md, "Attachments on the worker link"](../wire/worker-link.md#attachments-on-the-worker-link) and
  [wire/daemon-link.md, "Attachment transfers on the daemon link"](../wire/daemon-link.md#attachment-transfers-on-the-daemon-link);
- the worker's side in detail: [worker/DESIGN.md, "Session attachments"](../../worker/DESIGN.md#session-attachments).

## Attachments

A message carries up to ten attachments. The user picks files from the
computer or items from the Library. A folder can only come from the Library.
A session holds at most 1,000 attachments. Each is a file or an immutable
folder snapshot, with a source (`user` or `model`) and numbered versions:

- A user attachment has exactly one version, version 1. Each save of a
  [session file](files.md) creates a new user attachment, even when an
  existing attachment has the same name.
- A model attachment starts at version 1. The model publishes another
  version by passing the attachment's ID to `attachment_upload`. The new
  version keeps the attachment's name and kind. An attachment holds up to
  100 versions.

A file can be up to 2 GiB. A folder holds up to 10,000 files, a path
inside it is at most 1,024 bytes and each name at most 255 bytes. The
session's attachments tab, in the tab panel beside the conversation, lists
every attachment with its versions. From there the user opens or
downloads any version and can save it to the Library, optionally under a
new name.

Replies refer to attachments with `circus://attachment/<id>` links, which
open in a tab of the tab panel. A slash and the percent-encoded path select
a file inside a folder, and `?v=<n>` selects a version. Without a version, the
link opens the latest one.

A draft is a main session that holds tabs before the first message.
Files uploaded with its session ID belong to it immediately. They stay
attached when the draft moves or becomes an ordinary session. The Library's
session list omits drafts. Deleting a draft also deletes its attachments.
Committing an upload or saving a session file as an attachment updates
the draft's last activity time. The daily job deletes a draft only after
more than seven days of inactivity, when its device is connected and has
reported its terminals and the draft has no live terminal.

Files uploaded without a session ID are **pending**. They count toward the user's quota at once and expire after 24
hours unless the session's first message binds them. A user may have up to
100 pending attachments, holding at most 100,000 folder entries in total,
empty files included.

## Storage and cleanup

Identical content shares one stored object, but every copy and every
version counts at its full original size toward the user's storage quota
(20 GiB by default). A session's size is its transcript plus its
attachments. The 256 MiB transcript cap counts only the transcript, except
for images sent inline with messages, which the transcript stores (see
below).

After 30 days without activity by default, cold storage clears the
session's transcript. Its daily job then clears each attachment of that
session whose latest version is at least as old. The job checks cleared
sessions again every day, so an attachment too recent at first is cleared
on a later run. Clearing deletes the content of every version and releases
its charge in one transaction. The name, version sizes and times remain, and the
attachment is marked cleared. Large folders release their stored files in
batches, and an interrupted run picks up where it stopped.

Deleting a session deletes its attachments. Library items saved from them
stay, and keep the source session's ID.

## In a session

The worker serves three tools to main sessions from its in-process
`circus` MCP server (`worker/src/library/`). Agents get none of them.
Content moves between the control plane and the session's device over the
daemon link, so the tools work the same in local and remote mode. Paths
start from the session's start directory, and copies land under its
`.circus/`.

- **`attachment_list`** lists the session's attachments with source,
  versions and cleared status, or the entries of one directory in a
  folder, in pages of about 20 KiB.
- **`attachment_read`** downloads a version (the latest by default), or one
  file or directory of a folder, to
  `.circus/attachments/<id>/v<version>/<name>`. The daemon verifies size
  and SHA-256 and installs the copy read-only (mode 0400). A cached copy
  that still matches is reused. Text from the first 256 KiB comes back
  inline with line numbers (`offset` and `limit` page through it), up to
  about 24 KiB per call. An image comes back inline if its base64 fits in
  5 MB. For other types the model gets only the path and works on the copy
  with its own tools.
- **`attachment_upload`** publishes a local file or folder as a new
  attachment, or as a new version of a model attachment. It needs no
  approval in any permission mode. The path must resolve inside the
  session's start directory. The daemon checks this when it scans the path,
  when it reopens each file and before the commit. The model copies outside
  files in first, and a Bash command that does so follows Bash's usual
  approval rules. An upload takes regular files and directories only, a
  folder must contain at least one file, and uploading the start directory
  itself skips `.circus/`. Content that changes after the scan fails the
  upload.

The daemon prepares `.circus/` in the session's start directory before the
first turn. Git ignores it, and `.circus/local/` is the place for derived
files that do not belong in the project.

### Delivering message attachments

The CLI never receives a message before its attachments are on the device.
The worker downloads them one at a time into
`.circus/attachments/<id>/v1/<name>` and appends a note to the message
text with each attachment's name, kind and device path. A download that
fails does not hold the message back: the note gives the reason and tells
the model to retry with `attachment_read`. All transfers of one message
share a 120-second deadline.

Images (PNG, JPEG, GIF and WebP, recognized by content) also go to the model
inline, in message order, while their base64 fits in a budget of 5 MB
(5,000,000 bytes) per message. The note marks images that did not fit,
which remain available on disk. Inline images are stored in the Claude
transcript or Codex rollout, so they count toward the transcript cap. The
30-day clear replaces them with `[Tool result removed after 30 days]`, in
both the transcript and the session's stored view.

The turn starts before the transfer, so the user can stop it while files
are still moving. Stop cancels the transfer, and the message stays queued
to go to the model with the user's next message. A NOW message interrupts
the running turn before its attachments transfer. See
[wire/turns.md, "Attachment delivery"](../wire/turns.md#attachment-delivery).

## Prompts

This section quotes what circus tells the model about attachments. The
system section is in `worker/src/prompts/attachments.ts` (snapshots in
`worker/test/prompts/__snapshots__/`). Tool descriptions and results are in
`worker/src/library/` (snapshots in `worker/test/tools/__snapshots__/`).

### Where each session gets it

| Session | System section | Tools |
| --- | --- | --- |
| Claude Code main session | Appended to the system prompt, after the Ledger section | list, read and upload, all pre-allowed |
| Codex main session | One `turn/start.additionalContext` entry (a developer message) | list, read and upload in the `mcp__circus` namespace |
| Claude Code or Codex agent | None | None |

The section does not depend on the session's state, so it never changes
the prompt prefix. Claude Code's CLI subagents get no attachment section
(see [Features](README.md)) but can call the main thread's attachment
tools.

### System section

```text
# Attachments
This session holds immutable user files and folder snapshots, plus attachments you create. Message attachments are downloaded to `.circus/attachments/<id>/v<version>/<name>` under the session's start directory. Copies are read-only. Write derived files outside the project under `.circus/local/`.
Use `mcp__circus__attachment_list` to browse attachments and versions and `mcp__circus__attachment_read` to download a copy and view text or images. Use `mcp__circus__attachment_upload` to share files or folders inside the session's start directory. Copy outside files into that directory first. Pass the ID of one you created to publish a new version.
In replies use Markdown links like `[name](circus://attachment/<id>)`. Append a slash and percent-encoded path segments for a folder member. Append `?v=<n>` for a specific version. Without it the link opens the latest version.
```

### Tool descriptions

| Tool | Description | Parameters |
| --- | --- | --- |
| `attachment_list` | List this session's attachments with source, versions and cleared status or the entries of one folder directory. | `id`: Folder item ID. Omit to list top-level items. `path`: Directory path inside the folder. `page_token`: Next page token from an earlier list result. |
| `attachment_read` | Download an immutable attachment or file to `.circus/attachments/` in the session's start directory, with inline text or image content when possible. | `version`: Version to read. Omit for latest. `id`: attachment ID. `path`: File path inside the folder. Omit to download the whole item. `offset`: First line of inline text, counting from 1. `limit`: Maximum lines of inline text. |
| `attachment_upload` | Upload a local file or folder as a new attachment or version. | `id`: Publish a new version of this model attachment. Keeps its original name and kind. `path`: File or folder inside the session's start directory. Copy outside files into this directory first. `name`: Name for the new attachment. Defaults to the local basename. |

### Tool results

An `attachment_list` page, and a folder listing:

```text
- [report.txt](circus://attachment/att_example) (att_example, file, model, latest v1, available): v1: 5 bytes, 2026-12-16T00:00:00.000Z

Next page token: page2
```

```text
- Directory "dir", 0 bytes
- [report.txt](circus://attachment/att_example/report.txt) ("report.txt"), 5 bytes
```

An `attachment_read` result starts with the copy's path, followed by the
inline text or image when there is one:

```text
Attachment copy is available at "/project/.circus/attachments/att_example/v1/report.txt" (11 bytes). It is a read-only copy of [report.txt](circus://attachment/att_example?v=1) (attachment att_example). Do not modify it. You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".

1	hello
2	world
```

A successful `attachment_upload`:

```text
Published attachment [report.txt](circus://attachment/att_example?v=1) (v1).
```

Errors and the other inline cases are in
`worker/test/tools/__snapshots__/attachment-results.txt`.
