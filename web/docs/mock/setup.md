# Demo accounts and storage, URL parameters, Folder picker and Listen mode

English | [中文](setup.zh.md)

Part of [The Web UI's API mock](../mock.md).

## Demo accounts and storage

The demo accounts are `eric@example.com` (super user, display name
"Eric") and `dev@example.com` ("Dev"), both with password `circus`.
Setup asks for the super user's name (setting up through the mock's OIDC
provider names it "Ada Admin", as a provider's `name` claim would), and
the account settings change it, with the server's rules (trimmed, 1 to 64
characters, no control characters). An account saved before display names
existed is called by the part of its email before "@" (`?mock=oldaccount`
makes the demo owner one). Each account keeps its appearance settings
(theme, language, code font and size, terminal font and size, interface
and content sizes), with
the server's defaults and rules; the settings page's sub-states
`shell.settings/sizesLarge` and `sizesSmall` change the signed-in account's.
Projects, devices,
accounts and notifications persist in `localStorage`; sessions, workers, providers, ledgers,
project memory, the Library and terminals live in the tab's memory.

## URL parameters

`?mock=<mode>` modes combine with commas (`?mock=reset,nooidc`); the
parameter is removed from the address once read (`src/api/mock/index.ts`).
`fresh` and `reset` replace the stored state; every other mode is a preset
(`src/api/mock/presets.ts`) that lasts until the next page load. The states
panel writes these parameters for its scenarios, with the switches'
`mockSlow`, `mockFail`, `mockStream`, `mockDev` and `mockClockSkew`
([Global switches](states-panel.md#global-switches)).

| Parameter | Effect |
| --- | --- |
| `?mock=fresh` | An uninitialized server; the setup link is printed in the browser console |
| `?mock=reset` | Restores the demo data |
| `?mock=nooidc` | Hides the OIDC button |
| `?mock=queue` | Sessions that wait, one for each queue reason but a missing agent, Claude Max's per-model windows (as `fable`) with Fable 5.2's used up, and a lease whose provider was deleted ([Sessions](sessions.md#sessions), [Workers and agents](devices.md#workers-and-agents)) |
| `?mock=worker` | Sessions whose worker lost its connection, one running a turn and one idle; the worker does not come back, so their leases end a minute later |
| `?mock=agents` | Workers with Claude Code in every state an agent can be in, an online worker with wishes it hasn't acted on, a never-reported entry and a failure without an error ([Workers and agents](devices.md#workers-and-agents)) |
| `?mock=noagents` | Takes Claude Code off every worker |
| `?mock=workersoffline` | Every worker offline, so none offers a model until it connects; `web-vite` holds a lease on `devbox`'s worker |
| `?mock=modelsreporting` | Every worker online, none has reported its models yet; `web-vite` holds a lease on `devbox`'s worker |
| `?mock=nooffers` | Every worker reported no model with its providers |
| `?mock=samenames` | devbox's ChatGPT Pro catalog lists a dated snapshot of GPT-6.2 Astra under the same display name, so the model list shows both with their ids |
| `?mock=fable` | Claude Max's per-model weekly windows: `model_claude_fable_5_2` (model match `claude-fable-5-2`) at 35 %, labelled with the model `cloud-runner` offers ("Fable 5.2"), and `model_` without a model match, labelled as one model's |
| `?mock=fablereset` | As `fable`, with the Fable 5.2 window past its reset, so the providers list shows it reset |
| `?mock=listen` | Adds `lab-nas`, an offline machine in listen mode ([Listen mode](#listen-mode)) |
| `?mock=machines` | The demo owner's machines report their OS users, so their cards are titled `user@hostname` (palace-builder, without a hostname, keeps its name); adds `devbox-dev`, a second worker instance on devbox whose card has the same title as devbox's, and `ci-vm`, whose device and worker report the same machine id with different host boot ids, so its card warns that the machine id is duplicated |
| `?mock=release` | Makes the server a release (`v0.2.0`) instead of a development build, for the setup commands |
| `?mock=many` | 14 more sessions in `circus`, more than the sidebar shows ([Sessions](sessions.md#sessions)) |
| `?mock=archived` | 120 archived sessions in `palace` ([Sessions](sessions.md#sessions)) |
| `?mock=unread` | An unread session whose unread part is taller than a screen ([Sessions](sessions.md#sessions)) |
| `?mock=cache` | Sessions with the prompt cache and keepalive in each state, edge states included ([Sessions](sessions.md#sessions)) |
| `?mock=remote` | A remote-mode session, whose file and shell tools ran on the device ([Remote mode](project-features.md#remote-mode)) |
| `?mock=codexmain` | Codex main sessions in circus on devbox: approvals of every kind, auto-reviews, questions and circus's tool cards ([Codex main sessions](agent-sessions.md#codex-main-sessions)) |
| `?mock=team` | A main session with agents in every state, the notes and agent tool calls between them, a second main session with the messages between the two, a third with tool calls in every form, their issues with different owners, and Claude Max's per-model windows (as `fable`) with Fable 5.2's used up, which `e2e-flaky` waits for ([Agents](agent-sessions.md#agents), [Main sessions](agent-sessions.md#main-sessions), [Issues](project-features.md#issues)) |
| `?mock=codexlogin` | "ChatGPT Pro" left logging in, as a page closed during its login leaves it ([Codex providers](devices.md#codex-providers-and-the-chatgpt-login)) |
| `?mock=codexlogin-fail` | Logins fail once their code is entered, the bound worker having dropped out ([Codex providers](devices.md#codex-providers-and-the-chatgpt-login)) |
| `?mock=codexlogin-short`, `?mock=codexlogin-expire` | Nobody enters a login's code, which lasts 65 or 6 seconds: its last minute's countdown, or its expiry ([Codex providers](devices.md#codex-providers-and-the-chatgpt-login)) |
| `?mock=codexlease` | With `team`: the Codex agent thumb-cache holds a lease with "ChatGPT Pro", which can't be logged out then ([Codex providers](devices.md#codex-providers-and-the-chatgpt-login)) |
| `?mock=providers` | Providers in their edge states: ChatGPT accounts that need a login, without an email or unknown, workers of two Claude Code versions offering different models with one subscription, a worker offering one model, none or not reported yet, usage near and at its limits, unreadable OAuth and Codex secrets ([Codex providers](devices.md#codex-providers-and-the-chatgpt-login)) |
| `?mock=join`, `?mock=joinoffline`, `?mock=shortlink` | A link's machine joins a moment after the link is issued, connected or never connected; or links expire after 8 seconds ([Adding a machine by link](#adding-a-machine-by-link)) |
| `?mock=updatefail` | Machine updates started from a card fail after 4 seconds, without output |
| `?mock=stress` | Ledger decisions at the size limits ([Ledgers](project-features.md#ledgers)) |
| `?mock=ledgerstates` | Sessions whose Ledger snapshot is in each state the session page shows: preparing, applying, collection due, every kind of change, big diffs, lost merge races, each error ([Ledgers](project-features.md#ledgers)) |
| `?mock=ledgererrors` | Only a session per Ledger snapshot error, spread over the three projects so the sidebar lists every one, each titled by its error; nothing else. For opening them one by one ([Ledgers](project-features.md#ledgers)) |
| `?mock=notes` | `Notes demo: every note Claude gets` in circus, with every note the view shows as a row ([Sessions](sessions.md#sessions)) |
| `?mock=viewfull` | `View full demo: the session's history filled` in circus, whose durable view is full ([Sessions](sessions.md#sessions)) |
| `?mock=approvals` | `Approvals demo: decided approval cards` in circus, with an approved, a denied and a pushed-out Bash approval ([Sessions](sessions.md#sessions)) |
| `?mock=settings` | `Settings demo: the CLI's answers to settings changes` in circus, with every notice of a setting the CLI ran other than chosen, and a "CLI" that refuses any speed but Standard ([Sessions](sessions.md#sessions)) |
| `?mock=switchrefused` | The CLI in `web-vite` refuses model and effort switches. The composer returns to the value in effect ([Sessions](sessions.md#sessions)). |
| `?mock=turnerrors` | `Turn errors demo: every cause a failed or unstarted turn names` in circus, a Codex session whose turns each failed or couldn't start for another reason ([Sessions](sessions.md#sessions)) |
| `?mock=steperrors` | `Step errors demo: what failed while a turn went on` in circus, a Claude Code session whose turns each went on after something failed inside them ([Sessions](sessions.md#sessions)) |
| `?mock=streamdrop`, `?mock=streamdown` | Session streams drop as the states panel's stream switch does ("Drops once", "Stays down") when the switch is off ([Global switches](states-panel.md#global-switches)) |
| `?mock=storagehigh`, `?mock=storagefull` | The demo owner's storage past 80 % or past the quota ([Library](project-features.md#library)) |
| `?mock=workspaces` | Two projects of default folders with a session in each folder, every folder state at once ([Default folders demo](sessions.md#default-folders-demo)) |
| `?mock=shared` | Three projects that use circus's folders ([Projects demos](sessions.md#projects-demos)) |
| `?mock=longtext` | Projects with 64-character names, sessions with long titles and from 9, 40 and 400 days ago, a project with neither sessions nor locations ([Projects demos](sessions.md#projects-demos)) |
| `?mock=ledgeroff` | Turns toolbox's Ledger and issues off ([Ledgers](project-features.md#ledgers)) |
| `?mock=ledgeredges` | One decision in toolbox, whose history has a move at a page's end ([Ledgers](project-features.md#ledgers)) |
| `?mock=memoryedges` | Only a long `MEMORY.md` in toolbox, and changesets not collected ([Memory](project-features.md#memory)) |
| `?mock=manyissues` | 70 issues in palace, with the edge cases of an issue ([Issues](project-features.md#issues)) |
| `?mock=manyitems` | More Library items than a page, and a folder with more entries than a page ([Library](project-features.md#library)) |
| `?mock=itemsfull` | The Library at its item limit ([Library](project-features.md#library)) |
| `?mock=attachments` | `Benchmark the thumbnails` in circus, whose messages carry attachments and whose replies link them: the model's report in three versions, a folder, and an attachment cleared since ([Session attachments](project-features.md#session-attachments)) |
| `?mock=oldaccount` | The demo owner without a display name, as an account saved before they existed ([Demo accounts and storage](#demo-accounts-and-storage)) |
| `?mock=notifications` | Three notifications of deleted projects' folders left behind for the demo owner, the newest not seen yet ([Notifications](sessions.md#notifications)) |
| `?mock=notifylater` | A notification arrives 1.5 seconds after the page loads, which the page floats ([Notifications](sessions.md#notifications)) |
| `?mockClockSkew=<seconds>` | Puts the mock server's clock that far ahead of this browser's (negative: behind), read at load and kept for the tab like the states panel's other switches; the mock's timestamps and the server time every call reports (the real server's `Circus-Server-Time` header) come from it, so relative times and countdowns can be checked against a browser clock that is off. Combines with `?mock=`. Times saved by an earlier load keep the clock they were made with. |

The demo owner's machines also show each state of a machine update
(offered, running and failed; `src/api/mock/machine-updates.ts`).
palace-builder's update runs for as long as the page is open and starts
again on the next load, while the machine is behind. An update started from
a card completes after 12 seconds; with `?mock=updatefail` it fails after 4
seconds as a command failure without output, which the card shows as
"Update failed" alone.

## Folder picker

The folder picker of a location's path browses a fake folder tree, the same
on every mock device (`src/api/mock/directories.ts`): a home folder with
projects, git repositories, hidden, linked and unreadable folders, an empty
one and `many-folders` (more than a listing keeps); `~/src/repo-link`
links to a repository. Folders under `/mnt` misbehave: `slow` answers
after two seconds, `stale-nfs` times out, `bad-disk` can't be read,
`busy`, `unreachable` and `hung` fail the request as a busy, unreachable
(or too old) and silent device, `drops-offline` and `removed-device` as a
device that went offline or was removed while the picker was open, and
`strange` with an error the picker doesn't know. Offline devices fail as
offline.
Its git repositories have origin URLs for reading a project's repository
URL from a location's folder: `~/src/palace` has no origin and
`~/src/toolbox` answers after 1.5 seconds.

## Listen mode

palace-builder's device is in listen mode (the server dials it at
`http://palace-builder.lan:28286`); `?mock=listen` adds `lab-nas`, an
offline machine in listen mode whose device can't be reached and whose
worker refuses the token. `?mock=release` makes the server a release
(`v0.2.0`) instead of a development build, for the setup commands.
The mock dials nothing (`src/api/mock/listen.ts`): in the add device
dialog's "Server connects to the device" and in an address edited on
`/devices`, a word in the host decides what the dial meets, the first one
found counting:

| Host contains | Problem |
| --- | --- |
| `refused`, `unreachable` | unreachable |
| `timeout` | no answer, after three seconds |
| `tls` | TLS failed |
| `rejected` | token refused |
| `busy` | held by another server |
| `nginx` | not circus at this address |
| `paired` | already paired |
| `taken` | name taken |
| `handshake` | handshake failed |
| `nolink` | pairs and joins, but its first link fails, so it stays offline |

A pairing token containing `wrong` is refused too, and a name one of your
devices (or workers) already has is taken. Anything else pairs and joins
under the name given, else the host's first label, connected; the roles
joined with one pairing token share a machine. For both roles each
address is dialed on its own, so a device at `box.lan` and a worker at
`refused.lan` pair the device only, and a retry pairs the worker. Edited
addresses are dialed at once: one without a problem word brings the
identity online.

### Adding a machine by link

A link the add device dialog generates for the machine to dial the server
enrolls nothing by default (the mock has no enrollment endpoint) and lasts
an hour (`src/api/mock/enroll.ts`). Presets make its machine join:

- `?mock=join`: two seconds after the link is issued the machine joins
  and connects; a link for both roles enrolls the worker two seconds after
  the device. A rejoin link replaces the device or worker it is for (the
  new identity has a new id and the old name).
- `?mock=joinoffline`: the machine joins but never connects; a link for
  both roles enrolls the device only, and links last 20 seconds, so the
  worker's own command is offered until the link expires.
- `?mock=shortlink`: nothing joins and links expire after 8 seconds.

The server learns the name the machine asks for only when it enrolls, so
the mock names it: `new-box`, then `new-box-2` and so on. Leave the name
field empty, or the dialog keeps waiting for the name typed there.

