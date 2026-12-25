# circus MCP tools

English | [中文](tools.zh.md)

Generated from the tool definitions by `npm -w worker run tools:docs`. Do not edit by hand.

The worker exposes attachment, collaboration, agent and issue tools through the circus MCP server.
Both CLIs defer loading the definitions. Claude Code lists tool names first and uses `ToolSearch`
to load their definitions. Codex exposes them in the deferred `mcp__circus` namespace.

## Live output from foreground Bash commands

While Claude Code runs a foreground Bash command, its tool card shows the latest
8 KiB of combined standard output and standard error. In a local session, the
worker starts reading from the CLI after about three seconds. Shorter commands
show only their final result. The worker only sends changes, so if you open
a local session mid-command, the preview may stay blank until the command
writes again. In a remote session, the device daemon sends the current tail
when you open the session and sends changes while you watch.

The card updates at most twice a second. These previews are for display only.
They are never saved or sent to the model. The tool result replaces the
preview when the command finishes.

## Availability

The first three columns assume Ledger and issues are enabled. Turning them off removes all issue
tools and the `issue` parameter of `agent_create`. The last column shows this for an orchestrator.
Only main sessions can use `session_read`, `session_send` and `team`. An agent ends its turn
to report to its main session, which decides what to share with other sessions.
Only main sessions have attachment tools.

| Tool | Orchestrator main | Other main | Agent | Orchestrator main with Ledger and issues off |
| --- | --- | --- | --- | --- |
| [attachment_list](#attachment_list) | Yes | Yes | — | Yes |
| [attachment_read](#attachment_read) | Yes | Yes | — | Yes |
| [attachment_upload](#attachment_upload) | Yes | Yes | — | Yes |
| [agent_create](#agent_create) | Yes | — | — | Yes |
| [agent_send](#agent_send) | Yes | — | — | Yes |
| [agent_stop](#agent_stop) | Yes | — | — | Yes |
| [agent_shutdown](#agent_shutdown) | Yes | — | — | Yes |
| [agent_list](#agent_list) | Yes | — | — | Yes |
| [usage](#usage) | Yes | — | — | Yes |
| [session_read](#session_read) | Yes | Yes | — | Yes |
| [session_send](#session_send) | Yes | Yes | — | Yes |
| [team](#team) | Yes | Yes | — | Yes |
| [issue_create](#issue_create) | Yes | Yes | — | — |
| [issue_update](#issue_update) | Yes | Yes | — | — |
| [issue_comment](#issue_comment) | Yes | Yes | Yes | — |
| [issue_close](#issue_close) | Yes | Yes | — | — |
| [issue_reopen](#issue_reopen) | Yes | Yes | — | — |
| [issue_read](#issue_read) | Yes | Yes | Yes | — |
| [issue_comments](#issue_comments) | Yes | Yes | Yes | — |
| [issue_brief](#issue_brief) | Yes | Yes | — | — |
| [issue_search](#issue_search) | Yes | Yes | Yes | — |
| [issue_updates](#issue_updates) | — | — | Yes | — |

## Tool reference

Issue file paths use the current working directory. Claude Code tracks the local CLI directory
or the remote device directory. Codex uses the thread's fixed working directory.
Attachment downloads and relative upload paths use the session's start directory.

The Required column describes individual fields. For `issue_create` and `issue_comment`,
supply exactly one of `body` and `body_file`. For `issue_update`, supply at most one.

### attachment_list

List this session's attachments with source, versions and cleared status or the entries of one folder directory.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | No | Folder item ID. Omit to list top-level items. |
| `path` | string | No | Directory path inside the folder. |
| `page_token` | string | No | Next page token from an earlier list result. |

### attachment_read

Download an immutable attachment or file to `.circus/attachments/` in the session's start directory, with inline text or image content when possible.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `version` | integer | No | Version to read. Omit for latest. |
| `id` | string | Yes | attachment ID. |
| `path` | string | No | File path inside the folder. Omit to download the whole item. |
| `offset` | integer | No | First line of inline text, counting from 1. |
| `limit` | integer | No | Maximum lines of inline text. |

### attachment_upload

Upload a local file or folder as a new attachment or version.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | No | Publish a new version of this model attachment. Keeps its original name and kind. |
| `path` | string | Yes | File or folder inside the session's start directory. Copy outside files into this directory first. |
| `name` | string | No | Name for the new attachment. Defaults to the local basename. |

### agent_create

Create a named background agent and give it its first task. Call usage to choose its model and effort. The model determines the agent kind. The agent can only talk to you. It works in cwd, which can be a worktree you created, an existing worktree or your own directory. Several agents can share a directory. Coordinate edits to avoid conflicts. At most eight of your agents can be busy at once. You receive an `<agent-notification>` when its turn ends or it fails to start.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | A project-wide unique name, up to 48 characters. Use lowercase letters, digits and single hyphens between words. |
| `prompt` | string | Yes | First message to the agent. State its task and what to report back. |
| `model` | string | Yes | A model id from usage. |
| `speed` | `fast`, `ultrafast` | No | Optional higher-priced speed from usage. Omit for standard. Check agent_list or `<speed>` in a notification for the actual tier. |
| `effort` | `""`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | No | Reasoning effort. Choose a level listed by usage for the model. Omit to use the supported catalog default, then medium if offered, then the first supported effort in catalog order. An empty list falls back to medium. |
| `cwd` | string | Yes | An existing directory, absolute or relative to your start directory. |
| `issue` | integer or string | No | Issue number, such as 12 or "#12". Registers the new agent as a participant and starts its first message with a line naming the issue, so the prompt need not repeat it. |

### agent_send

Send a message to one of your agents. An idle agent starts a turn. A running agent gets the message during its current turn. Use interrupt to stop that turn and start a new one when you need to change direction. Only the new turn sends an `<agent-notification>` in that case.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | Name of one of your agents. |
| `message` | string | Yes | Message for the agent. |
| `interrupt` | boolean | No | Set true to interrupt the running turn and start a new one with this message. Omit for an adjustment in the current turn. |

### agent_stop

Interrupt an agent's running turn without sending a new instruction. The stopped turn sends an `<agent-notification>`, and you can send to the agent again.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | Name of one of your agents. |

### agent_shutdown

Permanently shut down an agent and drop its pending messages. A running turn ends without an `<agent-notification>`. Its history remains readable.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | Name of one of your agents. |

### agent_list

List your agents, newest first, including shut-down agents, as a table: name, kind (Claude Code or Codex), status, provider, model, effort, turn count, last turn outcome and directory.

No parameters.

### usage

List available models, speeds, reasoning efforts and quota windows. Use this to choose a model, effort and how many agents to create. The scheduler picks providers.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `agents` | array of `claude-code`, `codex` | No | Agent kinds to include. Omit or use an empty list to include all kinds. |

### session_read

Read one turn of any agent in this project, yourself, or another main session without a live CLI. For a live main session, use session_send. Returns messages, tool calls and results in pages.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | Name of the session or agent in this project. |
| `turn` | integer | No | 1-based turn number. Omit or use 0 for the latest turn. |
| `page_token` | string | No | Next page token from the same turn. Use its returned turn number to continue reading. |

### session_send

Send a message to another main session in this project. The result reports its disposition at acceptance.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | Name of another main session in this project. |
| `message` | string | Yes | Message for that session. |

### team

List the project's main sessions and their busy agents. Call before assigning work in a shared directory.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `include_archived` | boolean | No | Include archived main sessions. The caller is always included. |

### issue_create

Create an open issue in this project.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | string | Yes | Single-line issue title, 1 to 512 UTF-8 bytes. |
| `body` | string | No | Inline Markdown. Use body_file for a file instead. |
| `body_file` | string | No | UTF-8 Markdown file, absolute or relative to your current working directory. |
| `type` | `task`, `bug`, `idea` | Yes | Use task for work to do, bug for a defect, or idea for a proposal to consider. |
| `priority` | `p0`, `p1`, `p2`, `p3` | Yes | Priority from p0 (most urgent) to p3 (least urgent). |
| `parent` | integer or string | No | Parent issue number. Omit to create a top-level issue. |
| `depends_on` | array of integer or string | No | Up to 64 distinct issue numbers this issue depends on. |

### issue_update

Edit an issue you own or change its owner. An ownership change also applies to the issue's open descendants with the same previous owner. Traversal goes through closed and differently owned issues. Omitted fields stay as they are.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | Yes | Issue number, such as 12 or "#12". |
| `title` | string | No | Single-line issue title, 1 to 512 UTF-8 bytes. |
| `body` | string | No | Inline Markdown. Use body_file for a file instead. |
| `body_file` | string | No | UTF-8 Markdown file, absolute or relative to your current working directory. |
| `type` | `task`, `bug`, `idea` | No | Use task for work to do, bug for a defect, or idea for a proposal to consider. |
| `priority` | `p0`, `p1`, `p2`, `p3` | No | Priority from p0 (most urgent) to p3 (least urgent). |
| `parent` | integer or string or `0` | No | Parent issue number, or 0 to detach. |
| `add_depends_on` | array of integer or string | No | Issue numbers to add as direct dependencies of this issue. |
| `remove_depends_on` | array of integer or string | No | Issue numbers to remove from this issue's direct dependencies. |
| `owner` | string | No | Hand over to this non-archived main session in the project. |
| `take_over` | boolean | No | Take over an unowned issue or one whose owner's CLI is no longer alive. |
| `release` | boolean | No | Release ownership, leaving the issue unowned. |

### issue_comment

Add a comment without notifying anyone. An agent joins the issue on its first comment.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | Yes | Issue number, such as 12 or "#12". |
| `body` | string | No | Inline Markdown. Use body_file for a file instead. |
| `body_file` | string | No | UTF-8 Markdown file, absolute or relative to your current working directory. |

### issue_close

Close an issue after adding a summary (the body's first nonblank line is `## 总结` or `## Summary`) and closing its direct children.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | Yes | Issue number, such as 12 or "#12". |

### issue_reopen

Reopen a closed issue.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | Yes | Issue number, such as 12 or "#12". |

### issue_read

Read an issue with its owner, relations, participants and timeline previews. With to_file, export only the verbatim body.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | Yes | Issue number, such as 12 or "#12". |
| `to_file` | string | No | Write only the issue body to this path, absolute or relative to your current working directory. |

### issue_comments

Read full comments by ID.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | Yes | Issue number, such as 12 or "#12". |
| `comment_ids` | array of string | Yes | One to 50 comment IDs, in the order to return them. |
| `to_file` | string | No | Write Markdown to this path, absolute or relative to your current working directory. |

### issue_brief

Show your open issues as a tree with new comment counts, plus issues without an active owner (open issues with no owner or with an archived or deleted owner).

No parameters.

### issue_search

Search issue titles, bodies and comments for any of one to eight literal keywords. List the keywords each issue matched, with issues matching more keywords first.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `queries` | array of string | Yes | One to eight UTF-8 keywords, 1 to 256 bytes each. Keywords must be distinct ignoring case. Whitespace is literal. |
| `include_closed` | boolean | No | Include closed issues. Defaults to open issues only. |

### issue_updates

See what changed in issues you joined since your last comment or registration.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `issue` | integer or string | No | Limit updates to this issue number. Omit for all issues you joined. |
| `page_token` | string | No | Next page token from an earlier issue_updates result. Omit issue to page. |
