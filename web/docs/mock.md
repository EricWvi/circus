# The Web UI's API mock

By default (`VITE_CIRCUS_BACKEND=mock`, see
[README.md](../README.md#backends)) the Web UI runs against an in-browser
mock of the control plane (`src/api/mock/`, demo data in `src/mock/`). It
refuses what the server refuses and emits the same raw session events, so
the pages run the same code as against a server. The mock is development
tooling: a server build (`VITE_CIRCUS_BACKEND=server`) has none of it (see
[Kept out of the production build](#kept-out-of-the-production-build)).

The states panel is the way to every screen and state the mock can show;
the rest of this page is the reference of the mock's demo data, its URL
parameters and the words in messages, names and URLs that make it play
specific behavior.

## The states panel

With the mock backend, a "States" button sits at the bottom right of every
page; it and <kbd>Shift</kbd>+<kbd>S</kbd> (ignored while typing in a field)
open a drawer on the right. The page gives up the drawer's width and stays
usable beside it (on a window narrower than 720 px the drawer covers the
page). While a switch makes the mock misbehave (slow network, API failure,
session stream or clock skew), the button carries a red dot and its tooltip
lists those switches. Automated browsers (`navigator.webdriver`, such as
Playwright) don't show the panel unless the URL has `?states=show`, which
the tab remembers (`?states=hide` hides it again).

### Entries and sub-states

An entry is one showcase: a view that shows as many states of one kind of
thing at once as it can, such as a project page with a session in each
state, or the devices page with every machine and agent state. Mutually
exclusive variants of one place (the steps of a dialog, the errors of the
sign-in page) are the entry's sub-states. Loading and failure states have no
entries: the global switches layer them over any entry.

The drawer lists the entries by category, the current one highlighted and
scrolled into view. Each row shows the entry's name and its id; expanding it
shows what it is, a chip for each sub-state ("Base" is the entry alone) and
the i18n keys it shows. The search box filters by name (in either
language), id, sub-state and i18n key, so searching a key finds where its
text shows.

Clicking an entry or a chip writes the scenario into the URL and reloads
the page:

```text
/?[mock=<presets>&]mockState=<entry>[&mockVariant=<sub-state>][&mockKeep=1][&<switches>]
```

On that load the mock rebuilds its data from the seed (as `?mock=reset`
does; as `?mock=fresh` for an entry on an uninitialized server), applies the
presets, signs in the entry's account (`eric@example.com`, `dev@example.com`,
or nobody), lands on its route and runs its play: a script that opens
dialogs, menus and popovers, fills forms or sends a message with a magic
word and waits for the reply. A scenario without a play waits until the
mock has answered every call for a moment and its landmark, or one of its
entry's i18n keys, shows in the page's main area or a dialog, menu or
popover over it (never the rail or the sidebar, whose generic words would
match any page). Plays find things by role and visible text,
as tests do; the app's components have no hooks for them. While a play
runs the drawer's footer names its step; a failing play shows the step it
failed at in red (and logs it in the console). The footer also has "Replay"
(set the scenario up again) and "Copy link" (the URL above, which opens the
same scenario in another tab or browser).

With "Keep data when switching" on, switching neither rebuilds the data nor
signs in again: when the presets the scenario needs are already active, the
panel only navigates to its route and runs its play, without a reload;
otherwise it reloads with `mockKeep=1`, which applies the presets to the data
as it is (projects, devices and accounts persist; sessions, workers,
providers and the other in-memory data start from the seed on every load
anyway).

The scenario's parameters are named so that no page's own parameter (such
as the issue list's `state` filter) is taken for them, and are removed from
the address once read. Back and Forward therefore leave the scenario: they
load the previous address with the data as it is, without its play, while
the panel still names the scenario last switched to.

### Global switches

| Switch | Effect | URL parameter |
| --- | --- | --- |
| Theme | Light, dark or the system's for this tab, over the signed-in user's setting (also before sign-in); "User's" shows the user's | |
| Language | English, Chinese or the browser's for this tab, over the signed-in user's setting (also before sign-in); "User's" shows the user's | |
| Slow network | Every call but the sign-in ones (`auth.*`, so the app still renders) waits 3 seconds longer, or waits until the switch is turned off ("Hang", for skeletons and pending states; the held calls then carry on) | `mockSlow=3000`, `mockSlow=hang` |
| API failure | The chosen calls fail with the chosen error code: any client method (`service.method`), a whole service (`service.*`), all queries (`get…`, `list…`, `watch…`, `preview…`, `whoAmI`) or all mutations (everything else); a target with a leading `-` spares the calls it names; a stream fails before its first event | `mockFail=<targets>:<code>`, targets comma-separated: `mockFail=queries:unavailable`, `mockFail=sessions.getSession,ledger.getLedger:not_found`, `mockFail=queries,-auth.*:internal` |
| Session stream | Session event streams (WatchSession) stay up; drop four seconds after they open, fail the next three reconnects and then stay up ("Drops once"); or drop and never come back ("Stays down"), for the connection banner's countdown and Retry now and the "disconnected" reasons of disabled buttons. Applies on replay; the presets `streamdrop` and `streamdown` do the same for a scenario | `mockStream=flaky`, `mockStream=down` |
| Developer mode | The signed-in user's developer mode on each load; "As is" leaves it as stored | `mockDev=1`, `mockDev=0` |
| Clock skew | The mock server's clock that far ahead of the browser's, in seconds (negative: behind) | `mockClockSkew=<seconds>` |
| Keep data when switching | See above | |

Slow network and API failure apply to the calls that follow at once
(`src/api/mock/faults.ts` wraps the mock's client); replay the scenario to
load the whole page with them. The session stream switch, developer mode
and clock skew apply when the page loads, so changing them replays the
current scenario. The switches are
kept for the tab (`sessionStorage`), so a reload keeps them, and switching
writes them into the URL, so a copied link carries them; a URL parameter
overrides the stored switch.

Scripts read the panel's state from `window.__circus_states__`: the play's
`status` (`idle`, `running`, `done` or `failed`), its `entry`, `subState`,
`step` and `error`, `entries` (each entry's id and its sub-states' ids),
`rendered()` (the app's i18n keys resolved since the scenario started, as
i18next resolved them, with plural and context suffixes; the panel's own
`devStates` keys and the keys plays look up to find things aside),
`mutations()` (how many mutations the page asked the mock for since it
loaded) and `landmarkKey()` (the key that made the last scenario without a
play done).
A script can open each scenario's URL and wait for `done` or `failed`. The
plays that copy text (a session's name, Markdown code) need the clipboard:
in Playwright, give the context the `clipboard-read` and `clipboard-write`
permissions.

### Adding an entry

Entries live in `src/dev/states/entries/`, one file per category (the
categories and the `Entry` type are in `src/dev/states/registry.ts`). An
entry has:

- `id`: `<category>.<name>`, also its code in the URL (`mockState`);
- `category`, `title`, each sub-state's `title`:
  text in English and Chinese, which the panel adds to i18n as its own
  `devStates` namespace (the panel's own text is in `src/dev/states/i18n.ts`;
  none of it is in the app's catalogs);
- `presets`: the mock presets it needs (`src/api/mock/presets.ts`);
- `account`: `eric` (the default), `dev`, `signedOut` (the seeded server,
  nobody signed in) or `none` (an uninitialized server);
- `route`: the path, with its query, it lands on;
- `narrow` (optional): it has a narrow-window layout, so `--shots` also
  takes it 390 px wide;
- `play` (optional): what to do once the page renders, with the helpers of
  `src/dev/states/play.ts` (find, click, hover, type, send a message and wait
  for the turn to end, navigate, wait); name things with the app's text
  (`p.t("key")`), never English literals, so plays run in both languages.
  `src/dev/states/entries/other-tab.ts` plays another tab of the browser:
  it changes the stored projects and tells this tab through the `storage`
  event, as a real second tab does (a project saved, deleted or created
  elsewhere);
- `keys`: the main i18n keys it shows, from `src/i18n/locales/en.ts`;
- `landmark` (optional): what shows once a scenario without a play has
  loaded, instead of any of its `keys`: an i18n key, or a check of its own
  (`(p) => …`) for what shows outside the main area, such as the sidebar;
  give one where the keys are generic words or shared by the sub-states;
- `subStates` (optional): each with an `id` (the URL's `mockVariant`), a
  `title`, and its own `presets` (added to the entry's), `account`, `route`,
  `landmark` and `play` (each replacing the entry's; `NO_PLAY` from `play.ts` shows
  the sub-state's route without its entry's play).

The rules: one entry per showcase, mutually exclusive variants as
sub-states, no entries for loading and failure states, at most eight entries
per category (sub-states don't count). `src/dev/states/registry.test.ts`
checks ids, the category limit, that keys and presets exist and the Chinese
text's style. Data the mock can't show yet is a new preset (an entry of
`MOCK_PRESETS` in `src/api/mock/presets.ts`: a change to the state built for
the page load and options of the mock server), seed data or a magic word,
never a change to the app's components.

### Coverage scan

"Every state" is checked, not counted: `task web:states` (`web/scripts/states.mjs`)
starts the Vite dev server with the mock on a free port, plays every entry
and sub-state in English and in Chinese with Playwright, and collects the
i18n keys each one rendered (`rendered()` above). It plays them again under
the global switches, in English:

- the queries but the sign-in ones failing, once per entry (the page itself
  can't load), and also sparing the project list, once per route of each
  entry (each page's own parts fail); every query failing once (the app
  can't reach the server);
- the mutations failing (`unavailable`), for every scenario whose play asked
  for one, until a moment after its first;
- every call hanging, once per entry, for the loading states;
- developer mode on, once per session route and once for each entry
  without one.

A play that fails in English or Chinese fails the scan; under a failing
switch most plays stop early, which is expected. Then it compares the keys
with every key of `src/i18n/locales/en.ts` (the forms of one plural count
as one key) and writes `.tmp/states/coverage.md` and `coverage.json`: the
counts, the keys not rendered by namespace, which scenarios rendered each
key, and the page errors seen. A key no scenario can render goes into
`src/dev/states/coverage-allowlist.ts`, in a group with its reason (only
the server or a race shows it, an enum value the server doesn't send, the
browser decides, only screen readers get it, a pending state, an action's
failure no play does, or data the mock doesn't hold yet). The scan fails
when a key is neither rendered nor allowlisted, when an allowlisted key
rendered after all, or when the allowlist names a key the catalog doesn't
have.

```sh
task web:states                     # the whole scan, about nine minutes with 12 cores
task web:states -- --only devices.  # the entries whose id starts so; no verdict on the catalog
task web:states -- --shard 1/2      # half the entries; then --shard 2/2, and --merge 2 judges both
task web:states -- --shots          # also screenshots, into .tmp/states/shots/
task web:states -- --jobs 6         # fewer browser pages at once (default: the cores, at most 12)
```

`--shots` saves each scenario's page once it is done, in light and dark
(`<entry>[.<sub-state>].<language>.<light|dark>.png`), and at 390 px wide
(`….narrow.png`) for the entries marked `narrow`. The browser gets the clipboard permissions the copying
plays need.

Playwright is not a dependency of the Web UI. The script takes the package
named by `PLAYWRIGHT_MODULE`, or one in the workspace's `node_modules`, or
the main checkout's `.tmp/node_modules/playwright` (install it there with
`npm i --prefix .tmp playwright` and `npx --prefix .tmp playwright install
chromium`).

### Kept out of the production build

`VITE_CIRCUS_BACKEND` is a constant in the bundle (`vite.config.ts` defines
it and refuses any value but `mock` and `server`), and `src/api/backend.ts`
loads the mock with a dynamic `import()` in the branch a server build
drops as dead code, so a server build emits no mock chunk. The panel is
loaded only from the mock's entry (`src/api/mock/index.ts`). The mock's
entry and the panel each keep a sentinel string (`__circus_mock__`,
`__circus_states__`); `src/test/production-build.test.ts`, part of
`npm -w @circus/web run test`, builds the UI in server mode and fails when
any emitted file contains a sentinel or demo names such as `brave-otter` and
`eric@example.com`.

## Demo accounts and storage

The demo accounts are `eric@example.com` (super user, display name
"Eric") and `dev@example.com` ("Dev"), both with password `circus`.
Setup asks for the super user's name (setting up through the mock's OIDC
provider names it "Ada Admin", as a provider's `name` claim would), and
the account settings change it, with the server's rules (trimmed, 1 to 64
characters, no control characters). An account saved before display names
existed is called by the part of its email before "@" (`?mock=oldaccount`
makes the demo owner one). Each account keeps its appearance settings
(theme, language, code font and size, interface and content sizes), with
the server's defaults and rules; the settings page's sub-states
`shell.settings/sizesLarge` and `sizesSmall` change the signed-in account's.
Projects, devices and
accounts persist in `localStorage`; sessions, workers, providers, ledgers,
project memory and the Library live in the tab's memory.

## URL parameters

`?mock=<mode>` modes combine with commas (`?mock=reset,nooidc`); the
parameter is removed from the address once read (`src/api/mock/index.ts`).
`fresh` and `reset` replace the stored state; every other mode is a preset
(`src/api/mock/presets.ts`) that lasts until the next page load. The states
panel writes these parameters for its scenarios, with the switches'
`mockSlow`, `mockFail`, `mockStream`, `mockDev` and `mockClockSkew`
([Global switches](#global-switches)).

| Parameter | Effect |
| --- | --- |
| `?mock=fresh` | An uninitialized server; the setup link is printed in the browser console |
| `?mock=reset` | Restores the demo data |
| `?mock=nooidc` | Hides the OIDC button |
| `?mock=queue` | Sessions that wait, one for each queue reason but a missing agent, Claude Max's per-model windows (as `fable`) with Fable 5.2's used up, and a lease whose provider was deleted ([Sessions](#sessions), [Workers and agents](#workers-and-agents)) |
| `?mock=worker` | Sessions whose worker lost its connection, one running a turn and one idle; the worker does not come back, so their leases end a minute later |
| `?mock=agents` | Workers with Claude Code in every state an agent can be in, an online worker with wishes it hasn't acted on, a never-reported entry and a failure without an error ([Workers and agents](#workers-and-agents)) |
| `?mock=noagents` | Takes Claude Code off every worker |
| `?mock=localagentmissing` | Takes Claude Code off `eric-mbp`'s worker only: new sessions there run on another worker |
| `?mock=workersoffline` | Every worker offline, so none offers a model until it connects; `web-vite` holds a lease on `devbox`'s worker |
| `?mock=modelsreporting` | Every worker online, none has reported its models yet; `web-vite` holds a lease on `devbox`'s worker |
| `?mock=nooffers` | Every worker reported no model with its providers |
| `?mock=fable` | Claude Max's per-model weekly windows: `model_claude_fable_5_2` (model match `claude-fable-5-2`) at 35 %, labelled with the model `cloud-runner` offers ("Fable 5.2"), and `model_` without a model match, labelled as one model's |
| `?mock=fablereset` | As `fable`, with the Fable 5.2 window past its reset, so the providers list shows it reset |
| `?mock=listen` | Adds `lab-nas`, an offline machine in listen mode ([Listen mode](#listen-mode)) |
| `?mock=machines` | The demo owner's machines report their OS users, so their cards are titled `user@hostname` (palace-builder, without a hostname, keeps its name); adds `devbox-dev`, a second worker instance on devbox whose card has the same title as devbox's, and `ci-vm`, whose device and worker report the same machine id with different host boot ids, so its card warns that the machine id is duplicated |
| `?mock=release` | Makes the server a release (`v0.2.0`) instead of a development build, for the setup commands |
| `?mock=many` | 14 more sessions in `circus`, more than the sidebar shows ([Sessions](#sessions)) |
| `?mock=archived` | 120 archived sessions in `palace` ([Sessions](#sessions)) |
| `?mock=unread` | An unread session whose unread part is taller than a screen ([Sessions](#sessions)) |
| `?mock=cache` | Sessions with the prompt cache and keepalive in each state, edge states included ([Sessions](#sessions)) |
| `?mock=remote` | A remote-mode session, whose file and shell tools ran on the device ([Remote mode](#remote-mode)) |
| `?mock=codexmain` | Codex main sessions in circus on devbox: approvals of every kind, auto-reviews, questions and circus's tool cards ([Codex main sessions](#codex-main-sessions)) |
| `?mock=team` | A main session with agents in every state, the notes and agent tool calls between them, a second main session with the messages between the two, a third with tool calls in every form, their issues with different owners, and Claude Max's per-model windows (as `fable`) with Fable 5.2's used up, which `e2e-flaky` waits for ([Agents](#agents), [Main sessions](#main-sessions), [Issues](#issues)) |
| `?mock=codexlogin` | "ChatGPT Pro" left logging in, as a page closed during its login leaves it ([Codex providers](#codex-providers-and-the-chatgpt-login)) |
| `?mock=codexlogin-fail` | Logins fail once their code is entered, the bound worker having dropped out ([Codex providers](#codex-providers-and-the-chatgpt-login)) |
| `?mock=codexlogin-short`, `?mock=codexlogin-expire` | Nobody enters a login's code, which lasts 65 or 6 seconds: its last minute's countdown, or its expiry ([Codex providers](#codex-providers-and-the-chatgpt-login)) |
| `?mock=codexlease` | With `team`: the Codex agent thumb-cache holds a lease with "ChatGPT Pro", which can't be logged out then ([Codex providers](#codex-providers-and-the-chatgpt-login)) |
| `?mock=providers` | Providers in their edge states: ChatGPT accounts that need a login, without an email or unknown, workers of two Claude Code versions offering different models with one subscription, a worker offering one model, none or not reported yet, usage near and at its limits, unreadable OAuth and Codex secrets ([Codex providers](#codex-providers-and-the-chatgpt-login)) |
| `?mock=join`, `?mock=joinoffline`, `?mock=shortlink` | A link's machine joins a moment after the link is issued, connected or never connected; or links expire after 8 seconds ([Adding a machine by link](#adding-a-machine-by-link)) |
| `?mock=updatefail` | Machine updates started from a card fail after 4 seconds, without output |
| `?mock=stress` | Ledger decisions at the size limits ([Ledgers](#ledgers)) |
| `?mock=ledgerstates` | Sessions whose Ledger snapshot is in each state the session page shows: preparing, applying, collection due, every kind of change, big diffs, lost merge races, each error ([Ledgers](#ledgers)) |
| `?mock=notes` | `Notes demo: every note Claude gets` in circus, with every note the view shows as a row ([Sessions](#sessions)) |
| `?mock=viewfull` | `View full demo: the session's history filled` in circus, whose durable view is full ([Sessions](#sessions)) |
| `?mock=approvals` | `Approvals demo: decided approval cards` in circus, with an approved, a denied and a pushed-out Bash approval ([Sessions](#sessions)) |
| `?mock=settings` | `Settings demo: the CLI's answers to settings changes` in circus, with every notice of a setting the CLI ran other than chosen, and a "CLI" that refuses fast mode ([Sessions](#sessions)) |
| `?mock=streamdrop`, `?mock=streamdown` | Session streams drop as the states panel's stream switch does ("Drops once", "Stays down") when the switch is off ([Global switches](#global-switches)) |
| `?mock=storagehigh`, `?mock=storagefull` | The demo owner's storage past 80 % or past the quota ([Library](#library)) |
| `?mock=workspaces` | Two projects of default folders with a session in each folder, every folder state at once ([Default folders demo](#default-folders-demo)) |
| `?mock=shared` | Three projects that use circus's folders ([Projects demos](#projects-demos)) |
| `?mock=longtext` | Projects with 64-character names, sessions with long titles and from 9, 40 and 400 days ago, a project with neither sessions nor locations ([Projects demos](#projects-demos)) |
| `?mock=ledgeroff` | Turns toolbox's Ledger and issues off ([Ledgers](#ledgers)) |
| `?mock=ledgeredges` | One decision in toolbox, whose history has a move at a page's end ([Ledgers](#ledgers)) |
| `?mock=memoryedges` | Only a long `MEMORY.md` in toolbox, and changesets not collected ([Memory](#memory)) |
| `?mock=manyissues` | 70 issues in palace, with the edge cases of an issue ([Issues](#issues)) |
| `?mock=manyitems` | More Library items than a page, and a folder with more entries than a page ([Library](#library)) |
| `?mock=itemsfull` | The Library at its item limit ([Library](#library)) |
| `?mock=attachments` | `Benchmark the thumbnails` in circus, whose messages carry attachments and whose replies link them: the model's report in three versions, a folder, and an attachment cleared since ([Session attachments](#session-attachments)) |
| `?mock=oldaccount` | The demo owner without a display name, as an account saved before they existed ([Demo accounts and storage](#demo-accounts-and-storage)) |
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

## Workers and agents

Workers live in the tab's memory. The demo workers all have Claude Code
installed (the offline `eric-win` as it last reported). Installs and
uninstalls asked for on `/devices` play out as a worker would do them
(`src/api/mock/agents.ts`): an online worker downloads with progress reports
once a second and then has it installed, or uninstalls it in a couple of
seconds; an offline one keeps the wish. The mock refuses what the server
refuses: an install on a worker that never reported its agents, or that
reported without Claude Code (`fresh-worker` and `legacy-runner` in
`?mock=agents`, whose rows offer no Install), and an uninstall while the
worker holds a session's lease (`devbox` in `?mock=queue`). `?mock=agents`
also adds `pending-box`, online, whose wishes (install Claude Code,
uninstall Codex) it hasn't acted on yet, so they wait for it for as long as
the page is open; `new-runner`, which never connected, with a Claude Code
entry it never reported (a provider was chosen for it before it connected;
an install on it is refused as never reported); and `arm-runner`, whose
install failed without an error. A session waits
with the reason `agent_not_installed` while no online worker that may run
it has Claude Code installed. A session created in a location on a device
whose machine has a worker runs only on that worker (local mode) when the
worker offered its model then; otherwise, and on a machine
without a worker, any worker may take it (remote mode). The session's
details say which (`local`), and a session in local mode chooses only
among its machine worker's models.

Providers live in the tab's memory too, each with the workers that use it
and, per online worker that uses it, what that worker offers with it
(`workerModels`), computed as a worker's probe would report it: for
Claude Code, per alias the model id the provider maps it to (without a
name), else what the worker's CLI version resolves the alias to (2.1.3:
Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5; an older version Fable 5.1);
for Codex, the provider's catalog. Sessions store these real model ids
(`claude-opus-5-5` when a seed names none), never aliases, and a leased
session's details name the lease's worker (`leaseWorkerId`); a session
leased in a seed without one is held by the first online worker using its
provider. Claude Code runs with "Claude Max", an OAuth token, on `cloud-runner`,
with "Anthropic" on `eric-mbp` and with "Team proxy" on `devbox`;
`eric-win` has no provider yet, so its chip says so and a session in a
location on it chooses among the other workers' models and runs in remote
mode. A new session lists the models of every worker with Claude Code
installed and a provider chosen, those of its device's machine worker
first. "Claude Max" comes with the usage
a CLI reported (the five-hour window at 41 %, the weekly one at 80 % with
a warning, the weekly Opus one past its reset, so shown reset, and a window
the UI doesn't name; `?mock=fable` adds per-model weekly windows). A
per-model window is labelled with the display name of the model its
provider offers whose lowercased id is its model match, else of one whose
id contains it (`claude-fable-5-2[1m]`), else the match's name as any
provider's workers name it, else the match as it is. A session's context
card shows only the per-model windows that apply to the session's model.
Every model choice names a model as a worker named it.
Each reply of
a session leased with it moves its usage up a little. "Legacy key", whose secrets can't be read, is used by no
worker until `?mock=queue` gives it to `eric-mbp`. Choosing a worker's
provider on `/devices` applies to the next session it takes; deleting a
provider that a worker uses, or that a session holds a lease with, is
refused. A session waits with `no_provider` while no worker that may run it
has a provider, and with `model_unavailable` while none of them offers its
model with its provider. A leased session switches only to a model its
lease's worker offers with the lease's provider. A worker offers models
only while it is online with its agent installed at its build's version;
while none of the workers that could run a session does (offline, not
reported yet, or reported none), the model picker says why and the page
reads the workers and the providers again every 10 seconds.

### Codex providers and the ChatGPT login

Codex is installed on `devbox` (with "ChatGPT Pro" chosen) and on
`eric-mbp` (no provider chosen yet, so its chip asks for one); the other
online workers report it not installed, and `eric-win` never reported it.
Two Codex providers come with the demo: "ChatGPT Pro", a ChatGPT login
bound to `devbox`'s worker, logged in as eric@example.com on the Pro plan,
with the eight-model catalog `devbox` reports (GPT-6.2 Sol, the default,
Astra and mini, with their efforts and service tiers, and five older models
known only by their ids, enough to wrap on the row) and Codex's five-hour
and weekly windows; and "OpenAI API", an API key whose catalog holds two of
those models. A new session lists Codex's models after Claude Code's, and
one of them makes a Codex main session ([Codex main sessions](#codex-main-sessions)).

A new Codex provider's API key gets its catalog at once, which every
worker that uses it reports. A new ChatGPT provider must be bound to a worker that reports
Codex (offline, or without Codex installed, is fine; a worker that never
reported it is refused); it starts not logged in, with no models. The bound
worker and a Codex provider's credential can't change, Codex providers take
no environment variables, and a worker's Codex chip offers only Codex
providers: a ChatGPT login only on its bound worker (elsewhere it is listed,
disabled, with that worker's name; the mock refuses it as the server does).

The login is scripted (`src/api/mock/codex-login.ts`, in this tab's memory
only). Log out of "ChatGPT Pro" first (refused while a session holds a
lease with it), then Log in: after a second and a half the worker "supplies"
a code for `https://auth.openai.com/codex/device`, valid for 15 minutes,
and twenty seconds later the login succeeds, bringing the catalog and fresh
usage back. Canceling (or closing the dialog) ends it as canceled; the
bound worker going offline before the code or the completion ends it as
failed; a start while `devbox` is offline, without Codex installed,
logged in or with another login running is refused, and the dialog says
which. Deleting a provider is refused while its login runs. A Codex agent whose
ChatGPT provider isn't logged in waits with `model_unavailable`, as the
provider then has no catalog.
While a login runs the provider carries its `login_id` (`codexLoginId`).
`?mock=codexlogin` signs "ChatGPT Pro" out and leaves a login running that
nobody follows, as a page reloaded during its login does: its row offers
to show the code again (the dialog watches that attempt; closing it
cancels it) or to cancel it. That attempt never completes on its own: it
runs until it is canceled or its code expires.

Presets change the script for every login of the page load, the one
`?mock=codexlogin` leaves running included: with `?mock=codexlogin-fail`
the login fails five and a half seconds after the start ("the bound worker
disconnected", the server's reason), and with `?mock=codexlogin-short` or
`?mock=codexlogin-expire` nobody enters the code, which lasts 65 or 6
seconds, for the countdown's last minute or the expiry. `?mock=codexlease`
(with `?mock=team`) gives the team's Codex agent thumb-cache a lease with
"ChatGPT Pro", as a Codex agent keeps one after its turn: logging out is
refused because of it.

`?mock=providers` adds providers in their edge states: "ChatGPT Team"
(bound to `eric-mbp`, its account needing a new login), "ChatGPT Plus"
(bound to `eric-mbp`, whose Codex uses it, logged in without an email,
with a catalog of one model and Codex's primary window at 86 %, its secondary one at 100 % and a
second bucket's primary window without a reset time), "ChatGPT Home"
(bound to `eric-win`, which is offline and now reported Codex, its account
state unknown; the ChatGPT form marks `eric-win` offline), "OpenAI staging"
(a Codex API key that can't be read, with no catalog yet), "Claude Pro" (an
OAuth token at its five-hour limit, its weekly window at 88 % without a
status and Sonnet's weekly window without a reset time) and "Old Max" (an
OAuth token that can't be read). Three workers join: `old-runner`, whose
older Claude Code (2.1.1) offers Fable 5.1 with "Claude Max" where
`cloud-runner`'s offers Fable 5.2, and whose Codex uses "OpenAI staging"
and offers nothing with it; `late-runner`, which uses "Anthropic" and
hasn't reported its models yet; and `stale-runner`, whose outdated Claude
Code reports nothing with "Anthropic".

### Failures on the devices page

The API failure switch ([Global switches](#global-switches)) shows the
devices page's failures; switch it on before the step named (or replay the
scenario for those on load):

| Shows | Calls to fail | Code |
| --- | --- | --- |
| Machines couldn't load | `machines.listDevices` | any |
| Providers couldn't load | `modelProviders.listProviders` | any |
| The link list failing while the add dialog waits for a join | `machines.listDevices` (or `listWorkers`), after generating the link | any |
| Too many links / no public URL | `machines.createEnrollLink` | `resource_exhausted` / `failed_precondition` |
| The listen command couldn't load | `machines.getServerVersion` | any |
| Connecting failed / a rejoin's target online / gone | `machines.connectMachine` | `internal` / `failed_precondition` / `not_found` |
| The dial address couldn't change | `machines.setDialAddress` | any but `invalid_argument` |
| The integrator grant failed / the worker is gone | `machines.setWorkerGrant` | `internal` / `not_found` |
| Deleting failed | `machines.deleteDevice`, `machines.deleteWorker` | any but `not_found` (which counts as deleted) |
| An update's machine is gone / not offered / didn't start | `machines.updateMachine` | `not_found` / `failed_precondition` / `internal` |
| Install refused as never reported / unsupported / the worker gone | `machines.setWorkerAgent` (install) | `failed_precondition` / `invalid_argument` / `not_found` |
| A worker's provider gone / bound elsewhere | `machines.setWorkerAgentProvider` | `not_found` / `failed_precondition` |
| Canceling a login failed | `modelProviders.cancelCodexLogin`, with `?mock=codexlogin` | any |
| A login refused for another reason | `modelProviders.startCodexLogin` | `failed_precondition` (or any other, said as it is) |
| A login left running is gone | `modelProviders.getCodexLogin`, with `?mock=codexlogin`, then Show code | `not_found` |
| A login reconnecting / failed without a reason | `modelProviders.watchCodexLogin` | `unavailable` / `not_found` |
| A logout refused for another reason | `modelProviders.logoutCodex` | `failed_precondition` (or any other but `unavailable` and `deadline_exceeded`, which say the worker didn't answer) |
| A provider gone / over the limit / changed elsewhere | `modelProviders.updateProvider` (or `createProvider`) | `not_found` / `resource_exhausted` / `aborted` |

## Sessions

Sessions live in `src/api/mock/sessions.ts`, and each page load
starts with the demo sessions of the demo projects that still exist. One of
them waits for an approval (`Fix flaky auth token refresh tests`; an
approval waits until decided, as the control plane's do, and a session
keeps at most 32 pending requests, tool approvals and questions together,
a new one pushing out its oldest pending tool approval), one was
interrupted (`Rewrite the dotfiles installer in Go`), one is broken
(`Migrate thumbnailer to libvips`), one is read-only because its last
reply went over the session's transcript cap (`Spike: QUIC transport for
the worker link`), in one the user stopped a running Bash call (`Add a health check endpoint`), and one has
background Bash tasks (`Speed up the end-to-end suite`): one completed,
one failed, one the user stopped, one was lost with its worker and a dev
server still runs. The stop's and the loss's notes are in those tasks' end
rows. As after a reload, the dev server's output preview (from the session
header's background task list) waits for output until the session is
watched and the mock's worker publishes it again, every two seconds. Every message gets a
short scripted reply: streamed text, a Bash call and more text, which
quotes the message inside its Markdown (`About your message ("…")`), so a
message made of Markdown shows as rendered Markdown (the `markdown` word
below shows every kind at once). A message
containing "approve" asks for approval to run its Bash call instead, and
runs it once approved. A message containing "run the tests" runs a Bash
call whose output is long enough to scroll in its card. A message
containing "look around" makes several calls (Bash and Read, some lines
too wide for their card) with thinking between them, in two groups once
the turn ends; the text before its last call comes as a narration summary
(a thinking block whose signature says so), which streams as thinking and
then shows as text. A message containing "background" starts two background
Bash tasks, as Claude Code does with `run_in_background`: the end-to-end
suite, whose output grows every two seconds for about thirty seconds and
which then completes (exit code 0), and `go vet`, which fails after about
six seconds (exit code 1). Their live output is published every two
seconds, as the worker does. When a task ends while no turn runs, Claude
Code starts a turn for its notification with a short reply. Stopping a
task (its card's Stop, its output preview's, or the list behind the
session header's background task count) ends it as stopped with `[killed]` at the end of its output,
then that turn starts with the note that the user stopped it; stopping a
task that no longer runs fails with `not_found`. A message
containing "401" fails its turn the way Claude Code does when the provider
rejects the key: its own "Failed to authenticate" text and an error result. A new session needs a model
some provider of the user offers, and takes an effort. Each message
carries the composer's model and effort and they become the session's;
the session's CLI switches in place, its replies and context reports
naming the new model from the next reply on. While the session holds a
lease, a model its provider doesn't offer is refused with
`failed_precondition`, as on the server. A new session
starts in the permission mode it was created with (`auto` when none), with
fast mode when asked for; the mock accepts any of Claude Code's modes, as
the control plane does. It is an orchestrator when the
request says so (the project page's checkbox, checked by default) and not
otherwise, as on the server; a retry with the same key must ask the same,
like the rest of the request. The mock's agents don't depend on it. A main
session's composer changes its permission mode and fast mode at once
(`UpdateSession`, for a Claude Code or a Codex main session alike; refused
for an agent) and announces the change live (`settings`), as the control
plane does. Without a lease the value in effect is the choice at once, and
the CLI the next turn starts takes it; with one the value in effect stays
unknown (`effective_permission_mode`, `effective_fast` unset) until the
"CLI" takes it a turn step later, which the mock announces again. Only in
one tab: another tab learns of it when it reads the session again. Stopping the turn and continuing a broken session work as on the
server, and so does deleting a session, in any state: it is gone at once
(a running turn and its background tasks stop with it, an open stream
ends as not found), and deleting it again fails with `not_found`.
Deleting a project deletes its sessions the same way.

Archiving works as on the server: from a project page's list (a row's
right-click menu, which acts on every selected row when the row is
selected; or the heading's actions in selection mode) or a session's menu,
a session moves to the project's Archived section, which reads 50 at a
time; sending it a message, or resolving one of its approvals, brings it
back. Two switches add sessions for these lists, for that page load:
`?mock=many` adds 14 to circus, more than the sidebar shows for one
project (it shows ten and links to the rest), and `?mock=archived` adds
120 archived ones to palace, for paging the Archived section.
`Which Vite version does web use?` and
`Spike: QUIC transport for the worker link` hold Ledger changes that
aren't merged, so deleting them, alone or with others, asks to discard
those changes first; in a session started in the mock (in a project whose
Ledger is on), a message containing "ledger" makes such changes.

Unread sessions work as on the server: a turn that ends (with any outcome)
and a new approval or question make a session unread, and the user's own
messages and answers don't; the session page marks the session read while
it is visible. Lists show unread sessions in bold with a dot before the
time, and a project page's right-click menu on a row, its list's selection
mode and a session's menu mark them read or unread (marking the open
session unread goes to the project's page). Three demo sessions start
unread, read up to the end of an earlier turn, so their page opens with
the unread line above the first message after it:
`Fix flaky auth token refresh tests` (above the approval card),
`Migrate thumbnailer to libvips` (above the broken turn's error) and
`Speed up the end-to-end suite` (above Claude's report of `go vet`, past
the task's end row). Each page load starts them unread again.
`?mock=unread` adds `Write up the worker protocol` to circus, unread with
four long replies below its line, so its page opens scrolled to the line
rather than at the end. The mock keeps each user's auto-archive setting
(14 days at first) but archives nothing by it.

Reconnects come from the states panel's stream switch
([Global switches](#global-switches)), and failed calls (a message not
delivered, the keepalive switch or a rename refused) from its API failure
switch: `sessions.sendMessage` failing with `unavailable` shows the
message as unreachable, with `failed_precondition` as read-only, with
another code as not sent. For anything more (broken transcripts on
demand), run against the control plane with the scripted worker
([control-plane.md](control-plane.md)).

`?mock=viewfull` adds `View full demo: the session's history filled` to
circus, whose durable view filled as the server's 64 MiB cap does
(`Session.view_truncated`): an earlier response too large to keep shows
as a placeholder, the conversation ends with the line that the history
grew too large, and from the fill on the mock keeps only the turn
boundaries, without their payloads (`Recorder.durable`). A message sent
there is taken but not kept (`SendMessage` answers `event_seq` 0): it
shows as "won't show after a reload", and its reply streams but is gone
after a reload. `?mock=notes` adds `Notes demo: every note Claude gets`
to circus, whose two turns carry every note the view shows as a row, in
the worker's and the control plane's words: the recovery notes of a new
lease (history missing, previous turn interrupted, a recovered device
call, a lost background task, a stopped one), a device call's late notice,
the snapshot collector's Ledger notes (problems, merged, discarded) and
memory notes (problems, discarded), a note of a kind the Web doesn't know,
and an agent's and another main session's notes not in their usual shape
(no `<agent-notification>`; no user, and not a `<peer-notification>`).
`?mock=approvals` adds `Approvals demo: decided approval cards` to circus,
with three Bash approvals Claude asked for, each still its approval card
where the call was, saying how it ended: one approved (its retry runs as a
call of its own in the next turn), one denied, and one newer requests
pushed out before anyone decided it.
`?mock=settings` adds `Settings demo: the CLI's answers to settings
changes` to circus, a Claude Code main session with the notices the
control plane records when the CLI runs other settings than chosen
(`setting_changed`): the permission mode left after a model switch, a mode
refused with the CLI's error, and fast mode off or on against the choice,
with and without the CLI's reason. Its "CLI" refuses fast mode
(`extra_usage_disabled`, as for an account whose extra usage is off):
turning it on records one more notice, when the next turn starts a CLI
(the session holds no lease until then) or at once while it holds one,
which the tab that turned it on also shows on the session's action error
line, and the session's fast mode is off again. A message that switches its
model takes Claude Code out of auto mode (to `default`), recorded as the
CLI's own change, which no tab shows on its error line once the turn after
its own change has ended.

These words in a message play the cards of Claude Code's own tools
(`src/api/mock/session-words.ts`):

- `all tools`: one call of every native tool the Web has a card for
  (Glob, Grep, WebSearch, WebFetch, TodoWrite, Agent, MultiEdit, Skill,
  ExitPlanMode, TaskStop, Bash, Read, Edit, Write, NotebookEdit), one
  WebFetch failing and a Bash call the permission mode denied; then Read,
  Edit, Write, NotebookEdit, Grep and an image Read, each alone between
  texts, so its group shows the call's own label;
- `tool running`: a Bash call that runs for ten minutes (until stopped);
- `tool cut off`: the worker is lost while a Bash call runs: the turn
  ends interrupted and the call shows as cut off;
- `tool no result`: the turn's result comes while a call has none (it was
  too large for the view): the call ends with "no result";
- `think`: thinking that streams for a few seconds, then shows "Thought
  for 12 seconds" (Claude Code's `thinking_duration_ms`);
- `markdown`: a reply with every kind of Markdown: headings, lists, task
  lists, a quote, a table, a long code block, a Mermaid diagram, math, an
  image and a missing one, raw HTML, issue references, a decision link
  (shown as text) and a Library chip;
- `delete me`: a short reply, then the session is deleted three seconds
  later, as DeleteSession does, while its page is open.

And these the corners of questions and approvals:

- `question one`: a single question;
- `question unsent`: the question never reached the user: the worker told
  Claude so and the turn ended (the card says it didn't reach you);
- `question unshowable`: a question request whose questions can't be read:
  its card can only be dismissed;
- `mode denied`: a Bash approval the permission mode asks for, with no
  reason of its own.

These words in a message play what the session's storage does:

- `history full` (or `transcript full`): the reply goes over the
  session's transcript cap, so the session becomes read-only for good:
  its pending questions expire, the worker closes its CLI (running
  background tasks end with the reason `session_released`) and releases
  it, and the turn ends interrupted;
- `storage full`: the message waits, queued as when the user's storage
  (sessions, attachments and Library together) is full, until a session
  or a Library item is deleted;
- `workers full`: the message waits, queued as when every worker that may
  run the session is full, until another session's turn ends or a session
  is deleted.

A message containing "large image" reads a screenshot on the device that
is too large for a session event, so its result carries the worker's
`circus_image_omitted` block in place of the image (the card says the
image is too large to preview), then reads an attached image
(`mcp__circus__attachment_read`: the copy's note and the image, in the
generic card).

These words play links and the model's attachment tools:

- `library links`: a reply that links Library files
  (`circus://library/...`): a file, an image, an SVG, a file of a folder,
  a folder, an item deleted since and a circus link that isn't the
  Library's (shown as text);
- `attachment links`: a reply that links the attachments of
  `?mock=attachments`'s session (`circus://attachment/...`): the report's
  latest version and its first, a screenshot, a file of a folder and the
  folder, the cleared trace, and an attachment of no session (elsewhere
  they read as not found);
- `attachment upload`: the model uploads a report from the session's
  `.circus/local/` as an attachment (`mcp__circus__attachment_upload`, no
  approval) and the reply links it; `attachment update` then uploads a
  new version of it.

A message carrying attachments has them moved to the device first: the
stream says so live (`ATTACHMENT_TRANSFER`, active then done) for five
steps, or a minute when the message says `slow transfer`, before the turn
hands it to the model.

After every reply the mock reports the context as the worker does
(`KIND_CONTEXT`): live after each response and recorded at the turn's end,
growing from about 15k tokens of a 1,000,000-token window, with auto
compaction at 967,000. The composer's ring shows it; its card shows the
usage of the session's provider when that is the Claude subscription
(`Claude Max`, an OAuth token), as for sessions on `palace-builder`, which
the subscription's `cloud-runner` worker takes. These words in a message
play what only the SDK's notices tell (`KIND_SDK_NOTICE`):

- `context 85` or `context 96` (any number): the context is at that
  percent after the reply (the ring turns amber from 80, red from 95);
- `compact`: a manual compaction as the CLI does it for a typed `/compact`
  (a few seconds of "Compacting context…" before the turn starts, then the
  boundary, the summary and the CLI's answer, all in one row);
- `retry`: three API retries a second apart (529, overloaded), then the
  reply;
- `ratelimit`: the five-hour limit is reached: the rate limit card, the
  CLI's synthetic error (hidden) and a failed result;
- `ratewarn`: a warning that the five-hour window is at 90 %, then the
  reply;
- `refusal`: the safeguards stop the response; the CLI's line, its note to
  the model, then the reply;
- `fallback`: as `refusal`, then the retry is refused too: the CLI takes
  that response back and switches to `claude-opus-4-8` for the rest of the
  session (the model button gets its mark);
- `declined`: refused without a model to switch to: an error row and the
  CLI's synthetic error (hidden).

Parameters after these words play their other variants:

- `retry 429`, `retry 500`, `retry other`: two retries for a rate limit, a
  server error or another reason;
- `ratelimit` and `ratewarn` with `weekly`, `opus`, `sonnet` or `unnamed`
  (a window the Web doesn't name): that window's limit reached or near
  (a weekly one resets in three days, so its time shows with the date);
  `notime` drops the reset time of a reached limit, `nopercent` the
  percentage of a warning;
- `autocompact`: the CLI compacts by itself in the middle of a turn, its
  notice with the tokens before and after; `autocompact pre` with the
  tokens before only; `compact pre` and `compact bare`: a typed `/compact`
  whose notice has the tokens before only, or none;
- `fallback once` (the switch is for one response, the session keeps its
  model), `fallback nocategory`, `fallback unnamed` (without the models'
  names); `declined nocategory`, `declined unnamed`.

With each context report the mock also keeps the main thread's prompt
cache as the control plane does (`src/api/mock/keepalive.ts`): it expires
an hour after the report (the session's `Session.cache`, announced live
as `KIND_CACHE`), and the composer counts the minutes down right of the
ring, except while an attempt is scheduled or running. The ring's card
has the keepalive switch (`UpdateSession` with `keepalive`, refused for an
archived session; archiving clears it, announced live). With it on,
attempts follow the server's timing, retries and limits
([docs/operations.md](../../docs/operations.md#prompt-cache-keepalive)):
an attempt starts at once when enabled inside its window, runs four
seconds, is recorded as
`KIND_KEEPALIVE` (developer mode lists it with the API requests, never as
activity or unread) and starts the cache's lifetime again. After three
failed attempts for one expiry the keepalive stops as missed. On an expired
cache it waits for the next turn, and before the session's second turn
(the mock's stand-in for "resumed once": the prefix isn't stable yet) for
the first resume. A turn starts a stopped keepalive again. These words in a
message play the cache:

- `5m cache`: the session's CLI asks for the 5-minute tier from that reply
  on, so its attempt comes 3 minutes after the reply;
- `prefix changed`: the session's next attempt reads much less than its
  context, so the keepalive stops (`prefix_changed`);
- `keepalive fails`: the session's next three attempts fail, so the
  keepalive retries twice and then stops (`missed`).

`?mock=cache` adds sessions to circus whose cache and keepalive are in
each state, for that page load, each named after what it shows: the
minutes counting down (51 minutes on the 1-hour tier, 4 on the 5-minute
one, under a minute, which expires as you watch), expired, and with the
switch on: scheduled, running (it ends a few seconds after the session
opens), waiting for the first resume, waiting for the next turn, and
stopped for each reason (its limit, a changed prefix, missed, the
provider unavailable). Those kept alive have recorded attempts with each
outcome. It also adds the states the mock's own timing never reaches
(`src/api/mock/session-edges.ts`), which stay as seeded until the next
turn or a change of the switch: scheduled with no time yet, running with no
start time, stopped for a reason the Web doesn't know, and a cache whose
tier the Web doesn't know with an attempt whose outcome and tier it doesn't
know either (listed in developer mode).

`?mock=queue` also adds sessions that wait for reasons the mock's
scheduler never gives by itself, which they keep until let go:
`Update the Windows terminal profile` (toolbox, remote mode on the offline
`eric-win`: `device_offline`), `Revisit the old quota spike` (circus:
`restoring`, its history coming back from cold storage) and `Draft the
v0.3 release notes` (circus, remote mode with Fable 5.2: `quota_exhausted`,
resetting 2 hours 13 minutes after the page load, when Claude Max's Fable
5.2 window (`model_claude_fable_5_2`), used up by the same preset, resets; the mock doesn't judge usage
itself). It adds
`Lease demo: its provider was deleted` too, an idle session whose lease
names a provider no longer listed, so its model panel says so. (The server
refuses to delete a provider a lease counts toward; this stands for the
Web reading such a lease.)

A session started in a project's default location (an empty path) waits
for that folder on its device (`src/api/mock/workspaces.ts`, in this tab's
memory like the sessions): it is pending, preparing a second later, and
ready (cloned, or created without a repository URL) a couple of seconds
after that; then the session's messages get their replies. The project's
repository URL picks other outcomes: one containing `offline` first waits
for the device for a few seconds, `outdated` waits for circus to be updated
for good, `slow` clones for half a minute (in the background after a few
seconds), and `not-empty`, `mismatch`, `clone-fails` and `no-space` fail
the first attempt that way (Retry then succeeds). With `remove-fails`,
deleting the folder along with the project fails. An offline device
(`eric-win`) waits until it is online; a Windows device that is online
fails as unsupported. A device whose name contains `flaky` drops offline as
a project's deletion reaches it, so its folder is kept (the deletion's
notice says so).

### Default folders demo

`?mock=workspaces` (`src/api/mock/workspaces-demo.ts`) adds two projects
whose locations are all default folders, each on a demo device of its own
(added to the devices, which keeps them), with a session in each folder
named after what it shows. The folders are as the control plane last
recorded them and stay so (the sessions' messages wait) until a Retry,
which goes on as the scripted preparation does. `folders` holds: waiting
to start, waiting for an offline device (`sleepy-nuc`), waiting for
circus to be updated (`old-daemon`), creating (20 seconds in), cloning
(over a minute in), cloning in the background for over an hour
(`slow-link`), ready as created, cloned, an existing repository used, an
empty folder used, and ready without a recorded action (as an older
control plane records it); `gone-dark`'s folder is ready but the device
went offline since, so deleting the project says the folder stays, and
`flaky-link` keeps its folder when the deletion reaches it. Its page opens
on `cloned-here`, whose machine has a worker named `build-runner-7`
without Claude Code, so the page names that worker.
`folder-failures` has one failed folder for each reason (sixteen, the most
locations a project has): a different remote with and without its name,
an online Windows device (`win-lab`), a device removed since
(`removed-box`, its location marked removed), and each other error code
the daemon reports, with the daemon's detail where it gives one.

A message that mentions "question" makes the agent ask `AskUserQuestion`
questions. In a project whose Ledger is on, a message that mentions
"ledger" or "decision" makes the agent add a new decision to the session's
Ledger snapshot, and one that mentions "discard" discards the session's
open Ledger changes as an integrator would (`src/api/mock/backend.ts`,
`session-ledger.ts`).

Every session has a name (`Session.name`), unique in its project:
seeded sessions get one drawn from their id, so it is the same from load
to load, and new sessions a random `<adjective>-<noun>`
(`src/api/mock/names.ts`). The session header shows it.

`circus` comes with a worktree setup script (project settings), which the
mock keeps (at most 16 KiB, no NUL; saved with the form and its version
guard, like the name) but never runs.

## Projects demos

`?mock=shared` (`src/api/mock/projects-demo.ts`) adds `circus-docs`,
`circus-web` and `circus-site`, which use circus's folders: its devbox
folder is shared with two of them, its eric-mbp folder with all three, so
circus's settings name two projects on one location and "and 1 more" on
the other. `?mock=longtext` adds `Photo archive migration: thumbnails,
backups and the new gallery` (64 characters, the longest name a project
may have) with a long repository URL and folder path and sessions whose
titles are cut at their limit (one without spaces) or are 9, 40 (its tool
results cleared on the Library's Sessions tab) and 400 days old (shown as
dates); a 64-character name without spaces; and `empty-project`, with
neither sessions nor locations. Both keep the projects they add, like any.

## Agents

`?mock=team` adds `Review the worker protocol before v0.3` to circus, on
devbox, for that page load (`src/api/mock/agent-team.ts`): a main session
named `brave-otter` that ran agents through its circus MCP tools. Its
conversation has a `mcp__circus__usage` call, an `agent_create` call per
agent, `agent_send`, `agent_shutdown`, `agent_list` and `session_read`
calls, and the `agent_stopped` notes its agents' turns sent back, each
starting a turn with a short reply: completed, an error and a launch
failure. Its agents, listed behind the header's agent count (which counts
those not shut down):

| Agent | State | Lease | Fast mode |
| --- | --- | --- | --- |
| `opus-12-review` | running its second turn (its first failed on an overloaded API; its main session sent it on) | Claude Max | on |
| `docs-sweep` | idle after two turns, the second one a follow-up its main session sent | | |
| `e2e-flaky` | queued with `quota_exhausted` (Fable 5.2), resetting 2 hours 13 minutes after the page load, when Claude Max's Fable 5.2 window, used up by the same preset, resets | | |
| `bench-libvips` | queued with `model_unavailable` after a missing directory caused a `start_failed` notification | | |
| `spike-quic` | shut down after one turn (read-only, reason `shutdown`) | | off, `extra_usage_disabled` |
| `thumb-cache` | Codex: idle after one turn that holds every Codex item type (below) | (ChatGPT Pro with `?mock=codexlease`) | on |
| `codex-migrate` | Codex: read-only after one turn, its worker having lost the Codex thread (`AgentInfo.codex_thread_lost`, reason `codex_thread_lost`) | | |

Agents have no provider of their own: the list names the provider of an
agent's current lease, and nothing while it holds none.

The two created with fast mode (`fast` in their `agent_create` call,
`SessionConfig.fast`) carry the fast mode their CLI reported
(`AgentInfo.fast`), which their list rows mark beside the model; the
`agent_list` call shows it too. `spike-quic`'s turn ran without it, so its
`agent_stopped` note has the line `<fast>off (extra_usage_disabled)</fast>`.
An agent's turn stopped from its page sends a note with that line too
when the agent asked for fast mode and its last report is off or cooldown.

`keen-lark` ([Main sessions](#main-sessions)) has agents in the states
these don't show.

Their messages come from `brave-otter` (`KIND_INPUT_ACCEPTED` with
`sender` and no client message id). The mock refuses what the server
refuses for an agent: a message from the user (`failed_precondition`),
archiving it (`invalid_argument`) and its keepalive
(`failed_precondition`); `ListSessions` lists agents only with
`parent_session_id` (of a main session, `not_found` otherwise), each with
its config, unlike the other listings, and
deleting the main session deletes its agents (its delete dialog counts
them, and says a running agent is interrupted). Stopping an agent's turn
(its page's Stop) sends its main session an `agent_stopped` note with the
status `stopped`, which starts a turn there with a short reply, as an
agent's completed turn would. An agent is scheduled as a main session is (with the main sessions' queue
reasons), on a worker of its own agent kind, and holds a lease with that
worker's provider. `e2e-flaky`'s `quota_exhausted` is held, as the mock
doesn't judge usage.

### Codex agents

`thumb-cache`, `codex-migrate` and keen-lark's `thumb-resize` run Codex
(`src/api/mock/codex-team.ts`): their list rows carry Codex's mark and their model's name from the
provider's catalog, and their pages draw their events with the Codex
renderer (`src/components/session/codex-item.tsx`). Their turns are
recorded as a Codex worker records them: the main session's input
(`KIND_INPUT_ACCEPTED`), `KIND_CODEX_ITEM` events with app-server's
item/completed objects, and circus's own `KIND_RESULT` JSON (`result`,
`is_error`, `errors`, `duration_ms`, `usage`). `thumb-cache`'s turn has a
reasoning summary, commentary, a plan, a search command, a web search, an
MCP call and a failed one, a file change that updates, adds and deletes
files, a test run that fails with long output (exit code 1), an error
Codex retries (`KIND_CODEX_ERROR` with `willRetry`, a quiet row), a fix,
the passing run, a context compaction, an `imageView` item the Web has no
card for (a closed card with its JSON) and the final answer, which its
`agent_stopped` note carries. `codex-migrate`'s page says why it is
read-only. `thumb-resize`'s turn has the rarer items: a command the
approval policy declined, web searches that open a page, find in a page
and search without a query, a file change that failed to apply, one that
moves a file and one without a diff, a retry without a message, and an
error Codex doesn't retry, which fails the turn (its RESULT has
`is_error` and the error in `errors`). The mock streams no Codex deltas:
its agents run no live turns, so a command's streaming output and the
items an interruption or a too-large item ends are not shown.
In developer mode each Codex turn ends with its usage line (the session's
model, the cache hit ratio, tokens read and not cached, and the turn's
duration, from its RESULT). `brave-otter` reads `thumb-cache`'s turn with
`session_read`, whose result is the text the control plane renders for a
Codex turn (`[reasoning]`, `[tool]`, `[tool result]` lines and
`[completed]`).

## Codex main sessions

A new session's model picker lists Claude Code's models, then Codex's
(devbox's ChatGPT Pro catalog), each under its kind; the model chosen
decides the session's kind, which the mock derives from the model as the
server does (a model nobody offers runs Claude Code, and waits). A Codex
model shows Codex's three permission modes (Full access, the default;
Ask for approval; Approve for me) and the fast switch, as a Claude
model shows Claude Code's; the mock refuses another kind's mode and an
effort of the other kind. A Codex main session's composer lists only
Codex models with each model's catalog efforts, and changes its mode and
fast mode at once, as a Claude Code main session's does (see
[Sessions](#sessions)); its context card
has no compaction point and no keepalive, and turning keepalive on is
refused. Its turns are recorded as a Codex worker records them
(`src/api/mock/codex-main.ts`): no SDK messages, Codex's items, its
context report (272,000 tokens, without a compaction point) and circus's
RESULT. Words in a message:

- `danger`: a risky command, which the session's mode decides: it runs
  (Full access), comes to the user (Ask for approval) or to the reviewer
  (Approve for me, approved);
- `approval command`, `approval files`, `approval permissions`: an
  approval of that kind, whatever the mode, as the worker requests one
  for a request it declined (the declined item first for a command, the
  request first for a file change; none for permissions); approving it
  lets the retry run once;
- `review approved`, `review denied`, `review timeout`, `review aborted`,
  `review network`: an auto-review, under way for a moment as a note, then
  its verdict on the item's card (a network review targets no item, so it
  stays a note);
- `question`: Codex's two questions (one with Other, one without);
  `question text`: one without options, answered with text only;
- `async question`: Codex's async questions (request_user_input_async,
  one with suggestions, one without), asked while the turn goes on, as
  the worker registers them for the agentMessage it keeps out of the
  transcript; they replace no question and no question replaces them, so
  several can wait at once, each answered or dismissed on its own; an
  answer given while the turn runs reaches that turn (its reply says so),
  one given after it ends starts the next turn;
  `async question text`: only the one without suggestions;
- `circus tools`: calls of circus's own tools (usage, agent_create,
  agent_send, agent_list, team, session_send, issue_create and a failed
  attachment_read), drawn on the cards a Claude Code session has for them.

`?mock=codexmain` adds four Codex main sessions to circus on devbox
(`src/api/mock/codex-main-demo.ts`): `swift-kestrel` (`codex-ask`, Ask for
approval, fast on) with an approved command and permissions, a denied
file change whose item never came, a command newer requests pushed out,
each still its approval card, and one pending approval of each kind
(a command, a file change with its diff, permissions);
`amber-finch` (`codex-review`, Approve for me) with the reviewer's
verdicts on commands (approved, denied with high and critical risk, timed
out, stopped), a network review and reviews without a card (a file
change, an MCP tool, permissions, an action of an unknown type, a status
of a newer Codex) as notes;
`bold-marten` (`codex-chat`, Full access) with circus's tool cards, an
answered question and a pending one with a question without options;
and `keen-osprey` (`codex-async`, Full access) with Codex's async
questions: a pair answered while their turn ran, and two pending at once,
one from a turn that ended and one in the turn that still runs. With only
async questions pending, the session shows running (in the sidebar too);
Stop ends the turn, and the session then needs an answer, which starts
the next turn.

## Main sessions

`?mock=team` also adds `quiet-heron`, a second main session of circus on
devbox (`Make the end-to-end suite stable…`), and `old-lynx`, an archived
one (archived four days ago, one finished turn), with the user `Eric`
throughout. The two talk through their circus MCP tools, `team` (Markdown,
a `### NAME` block per main session, the caller first and marked "(you)")
and `session_send`, and each message arrives as a `peer_message` note
(`<peer-notification>` with the sender's name and user), which the view
shows as a card. Names in these cards link to the sessions, the archived
one too:

1. `quiet-heron` looks up the team, and its `session_send` to `old-lynx`
   is refused (the error `No message was sent. old-lynx is archived.`).
2. The user asks `brave-otter` to hand over the flaky specs (the user's
   message resets its peer turn count): it looks up the team with
   archived sessions (adding `old-lynx`), hands over #4 (`issue_update`
   with `issue` and `owner`) and tells `quiet-heron` with `session_send`,
   which starts that session's next turn.
3. In that turn `quiet-heron` sends `brave-otter` four messages. Each of
   the first three starts a turn there (no user message in between), with
   a short answer; the fourth is held by the peer turn limit.
4. The user's next message to `brave-otter` brings the held message
   along: the user's message and the note in the same turn. Before them
   come the held `memory_synced` and `ledger_synced` notes of the syncs
   that brought `quiet-heron`'s memory file and decision into
   `brave-otter`'s snapshots (`[circus memory]` and `[circus ledger]`
   messages, each listing what changed and which session changed it),
   which the view shows with their own labels, like a merge note.
   `quiet-heron`'s turn in step 3 starts with a `ledger_merged` note about
   its memory (`[circus memory]`), which the view labels as a memory merge.

The results are the worker's exact texts (`renderTeam`, `renderPeerSent`
and `agentErrorText` in `worker/src/agent-tools.ts`). The `session_send`
card reads its outcome from them (would join the running turn, would
start a turn, held and why, accepted, refused, or delivery unknown when
the wait ended first, the call was cut off or its turn ended without its
result) and the `team` card renders the Markdown with each heading linked;
see `src/lib/peer-sessions.ts`. Messages and team results render raw HTML
as text.

`?mock=team` also adds `keen-lark` (`Start the remaining checks…`,
`src/api/mock/team-edges.ts`), a third main session, with agents in the
states `brave-otter`'s don't show:

| Agent | State | Lease | Fast mode |
| --- | --- | --- | --- |
| `migration-review` | broken: its turn's transcript couldn't be saved | | cooldown, `rate_limit` |
| `log-scan` | read-only with a full history (reason `transcript_full`; its page says so) | | off, no reason |
| `profile-cpu` | idle after two turns | | cooldown, no reason |
| `profile-io` | running its second turn (its first was lost with its worker) | Claude Max | requested, not reported yet |
| `thumb-resize` | Codex: idle after a failed turn ([Codex agents](#codex-agents)) | | |

Their `agent_stopped` notes arrive in three notification turns, several
notes to a turn: errors with the fast lines `cooldown (rate_limit)` and
`off`, the status `interrupted`, and a status and fast states the control
plane doesn't write (`paused`, `throttled (burst_limit)`, `throttled`),
which the view reads as an unknown status and "fast mode not on". Then
it tidies up the team with the agent and session tool calls in the forms
`brave-otter`'s don't use: calls that failed (`agent_create` with a taken
name and without a name, `agent_send`, `agent_stop`, `agent_shutdown`, a
numbered `session_read`, `agent_list`, `usage`, `team`; the worker's
error texts where it writes them, made-up control plane rejections
otherwise), an interrupting `agent_send`, an `agent_stop`,
`session_read` of turn 2, an `agent_create` naming a provider deleted
since (shown by its id), and a `session_send` to `quiet-heron` for each
outcome: joins the running turn, accepted, held for earlier inputs, for
the target's state and without a reason, and delivery unknown (the
worker's "The connection closed before a reply arrived…" error). Its
last turn still runs: an `agent_create` and a `session_send` wait for
their results.

## Issues

Issues live in the tab's memory; without `?mock=team` every project has
none, so its issue list is empty. While a project's Ledger and issues are
off, reading its issues fails with `failed_precondition` ("issues are off
for this project"), as on the server; its issues are kept. `?mock=team` gives circus the team's
issues (`src/mock/issues.ts`, read by `src/api/mock/issues.ts` with the
server's filters, order, page tokens and refusals), opened by
`brave-otter` but for #7 and #8, with the team's agents as participants
(each links to its read-only session). Each has an owner, shown in its
list row and its header (linked to the session while it exists), or none;
owner changes show in the timeline as one-line entries:

| Issue | Type, priority | State | What it shows |
| --- | --- | --- | --- |
| #1 Review the worker protocol before v0.3 | task, P1 | open | The parent of #2 and #3 (one of two sub-issues closed); its body has references (`#2`, `#3`, `D3`, `D10`) and look-alikes that stay text (`#4` in code, a URL fragment, `&#6;`, `C#7`, a code block) |
| #2 A worker that lost its lease can still write events | bug, P0 | open | Depends on #4; a long Markdown comment from `opus-12-review` (a table, a code block, lists) |
| #3 Docs describe the current session states | task, P2 | closed | Its body starts with `## 总结`, as a closed issue's must |
| #4 Flaky end-to-end specs | bug, P1 | open | 60 comments from `e2e-flaky`, more than a page holds (50), from three days ago; then `brave-otter` handed it over to `quiet-heron` (on the second page) |
| #5 QUIC transport for the worker link | idea, P3 | open | `brave-otter` released it two days ago: no owner |
| #6 Benchmark the thumbnailer with libvips | task, P2 | open | `brave-otter` released it, then `quiet-heron` took over the unowned issue and commented |
| #7 Retry device jobs after a lost link | bug, P2 | open | Opened by `calm-finch`, a deleted session; `quiet-heron` took it over from `calm-finch` |
| #8 Clean up stale directories | idea, P3 | open | Opened and still owned by `calm-finch`: the owner has no session to link |

Owners: `brave-otter` has #1 to #3, `quiet-heron` #4, #6 and #7,
`calm-finch` #8, and #5 has none.

`brave-otter`'s summary of its agents names #1 to #4, so the references
in a chat message (links with a preview) show there too.

`?mock=manyissues` gives `palace` 70 issues (56 open, more than the list's
page of 50) opened by `calm-finch`, with no owner. The three updated last
show what the team's never do: #1 has no body, #2's body refers to #1 and
to `#99`, which doesn't exist, and #3's type and priority are unspecified
(values a newer server could send).

## Remote mode

In remote mode Claude Code runs on a worker and its file and shell tools
run on the user's device, as the `device` MCP server's tools
(`mcp__device__bash`, `_read`, `_write`, `_edit` and `_task_stop`) with the
native tools' inputs. The model calls them by the MCP name or by the
native name aliased to it, approvals always name the MCP tool, and their
results are MCP content blocks instead of the native tools' records.
`?mock=remote` adds `Remote demo: tidy up the screenshot importer` to
circus, on `eric-mbp`, in remote mode although that machine has a worker
(seeded sessions on such a machine are otherwise in local mode), for that
page load (`src/api/mock/sessions.ts`,
the `device` ending). Its second turn makes, by both names: a bash call
with a `cd` (its result carries Claude Code's `# Environment update`
block), a Read of a text file, a Read of an image (an image block and the
note naming where the worker saved it), an edit, a write and a bash call
that fails (a plain string result with `is_error`). Its third turn asks to
approve a `git push` of `mcp__device__bash`; approved, the retry runs as
`mcp__device__bash` too. The Web shows all of them as the native tools.

## Ledgers

Ledgers live in the tab's memory too (`src/api/mock/ledger.ts`, demo data in
`src/mock/ledger.ts`), rebuilt on every page load. `circus` has sixteen
decisions in a few directories (one nested), with history: one decision
edited many times (its history pages), one moved, one retitled, some with a
code commit. Its bodies use lists, tables, code, links (absolute, relative
and `mailto:`), raw HTML, an image, and references to existing and missing
decisions and to `palace#D1`. `palace` has two decisions and `toolbox` none.
A decision's history names each version's author and the session it came
from: the commits of `Which Vite version does web use?`, `Spike: QUIC
transport for the worker link` and `Fix flaky auth token refresh tests`
link to those sessions (their names are the authors), one by a session
deleted since keeps its name (`quiet-heron`) unlinked, and `import` and
`orchestrator` commits came from no session.
`?mock=stress` adds two decisions to `palace` for that page load: `Layout
torture` (long words, inline code, headings, links, deep lists and quotes,
footnotes) and `Large body` (about 250 KiB with some 25,000 references).
`?mock=ledgeredges` gives `toolbox` one decision (the summary's singular)
with 25 versions: the 20th newest, the last of the history's first page,
moved it and gave it a new title, so it says where it moved to and that
it was retitled until the next page brings the version before; one
version has neither an author nor a session ("not from a session").
`?mock=ledgeroff` turns `toolbox`'s Ledger and issues off, as its settings
would: its Ledger and issue entries are gone and both pages say they are off.

A session's Ledger diff sends each side whole up to 256 KiB, and cuts a
longer one one byte past it, marked truncated, as the server does.
`?mock=ledgerstates` adds sessions whose snapshot is in each state the
session page shows (`src/api/mock/ledger-states.ts`, snapshots in
`session-ledger.ts`), each titled `Ledger demo: …` after what it shows:
being prepared; applying a merge, a discard and a sync; a collection due
(in toolbox on the offline `eric-win` too, so the merge waits for the
device); a deleted decision with deleted, changed and moved files; diffs
too big to show whole (a revision cut at 256 KiB a side, one with more
lines than a diff compares, one too different to compare in time); only
revisions (the merge assigns no numbers); three merges that lose a race
(just before them a collection opened another changeset, the main line
moved, or an integrator discarded the changes, so the merge is refused
with `CHANGESET_CHANGED`, `NOT_FAST_FORWARD` or `NO_CHANGES` once); and a
failed snapshot for each error but `permission_denied` (which `Fix flaky
auth token refresh tests` has).

## Memory

Project memory lives in the tab's memory too (`src/api/mock/memory.ts`,
demo data in `src/mock/memory.ts`), rebuilt on every page load; only an
import from a device writes it. `circus` has eight files and
thirty commits, so the history pages: a `MEMORY.md` index of about 240
lines (past the 200 lines sessions load), files with front matter of each
type (`user`, `feedback`, `project` in Chinese, `reference`), one without
front matter, one whose front matter can't be read, and
`untrusted-html.md`, whose raw HTML, image and links must not run, load or
link (but its link to `user_role.md` opens that file, as the index's links
to memory files do). Each commit has an author and a summary, as the
server writes them: the demo sessions (their names are the authors), a
session deleted since (its commits keep its name, `brisk-birch`, as the
author; the page doesn't link it), and one change a worker made
(`cloud-runner`, the worker that opened the changeset); `old_notes.md` was
added and later removed. `palace` has two files, imported from
`palace-builder` by Eric (the first commit, no session) and changed by a
session since. `toolbox` has none.

`circus` also has four memory changesets waiting for an integrator, which
the memory page lists: one whose base is the head (it fast-forwards) with
two problems, two behind the main line (one from the deleted session) and
one a worker opened (no session, never collected). The other projects
have none, so the page hides the list.

`?mock=memoryedges` gives `toolbox` only a `MEMORY.md`, which isn't
empty, so an import is refused (and the button checks it first). Its
current version has fewer than 200 lines but more than 25,000 characters
(the character limit); its first, a single line longer than that (the
partial line), was written on the main line by hand: no session, no
author and no summary. Two changesets wait: one from a session, not
collected yet, and one a worker opened.

### Importing from a device

The memory page's "Import from a device" is enabled while memory is empty
(as in `toolbox`, or a new project). Each location gets an id from its
project, device and path (`mockLocationId` in `src/api/mock/state.ts`), so
editing a location's device or path gives it another. The preview and the
import read the location's device (`src/api/mock/memory-import.ts`): an
offline device (`eric-win`) fails as offline, an unknown location id as
not in the project, and otherwise the native memory directory is
`<home>/.claude/projects/<key>/memory`, the key being the location's path
with every character but letters and digits replaced by `-` (the home is
`/home/eric`, `/Users/eric` on macOS). What the device finds there depends
on the first of these words in the location's path:

| Path contains | Outcome |
| --- | --- |
| `not-git` | not a Git repository (no native directory) |
| `no-memory` | the native directory doesn't exist |
| `unreadable` | the directory can't be read |
| `busy` | the daemon is busy with another scan |
| `io-error` | reading failed |
| `bad-request` | the daemon refuses the request (invalid request) |
| `too-many` | over the limit: 240 entries, 96 kB |
| `too-large` | over the limit: 150 entries, 2.4 MB |
| `timeout` | no answer: times out after three seconds |
| `nothing` | only files that are left out, so nothing to import |
| `no-index` | the demo files without `MEMORY.md` (a project's index is kept) |
| `changing` | the demo files, changed once after the first scan, so the first import after a preview is refused as changed |
| `slow` | the demo files, after two seconds |
| `racing` | the demo files, but a session merges a memory file while the first scan runs, so the preview says memory isn't empty |
| `rebound` | the location's binding changes during the scan (not in the project) |
| `single` | one file to import and one left out for a reason this Web doesn't know (the singular forms) |
| `mystery` | a failure code this Web doesn't know |

Any other path finds the demo native memory: `MEMORY.md` and four files
to import, and seven left out, one for each reason a file is skipped
(a name that isn't allowed, two names that differ only in case, a file
too large, one that isn't UTF-8, a link). A native name that differs from
a kept `MEMORY.md` only in case is left out too. The import is one commit
by the user (`Import native memory from <device>:<directory>`, no
session), with exactly the files the preview listed, and refuses as the
server does: `changed` when the head or the files differ from the
preview's, then `memory_not_empty`, then `nothing_to_import`. The page
offers the import only when the preview says memory is empty and lists
files, so the last two only answer an import it doesn't send (the
preview shows the same messages); `src/api/mock/memory.test.ts` covers
them. To try a word, add a location with it to `toolbox` in the project's
settings (on `devbox`), then import from it. Only the project's owner may
preview or import: anyone else is refused with `permission_denied`, and an
unknown project is `not_found`.

## Library

The Library (`/library`) lives in the tab's memory too
(`src/api/mock/library.ts`), rebuilt on every page load, and only in this
tab. The demo owner starts with ten files and two folders:
`project-archive` holds 301 files in nested directories (`docs/design/diagrams`,
`src/components/ui`, 150 icons under `assets/icons`, one page of entries), and
`design-mockups` six. `thumbnail.py` was saved from an attachment of
`Migrate thumbnailer to libvips` and `benchmarks.csv` from a session deleted
since, which the item list says. The usage counts the items, the transcripts of the
user's sessions (a size each session stands for, plus what it records here;
the read-only one is at its 256 MiB cap), the sessions' attachments (every
version, until cleared) and the folder uploads not yet committed, against a
20 GiB quota. Uploads take fake time, about 6 MiB a
second and at least two and a half seconds each, with progress as they go;
the mock keeps sizes, not contents, so a download is a short text file.
The mock refuses what the server refuses, naming the reason as the server
does (an ErrorInfo over Connect, the `Circus-Error-Reason` header over HTTP):
past the quota, a fifth upload request or a fifth open folder upload at
once, the 10000th item, a name or path against the rules. A folder upload
not committed expires 24 hours after it is created, or an hour after its
last file upload; leaving the page (or signing out) aborts this tab's
open ones at once. Words in a file's name (or in the last segment of a
folder file's path) play a failure:

- `fail`: the upload fails once part of the way through, with the server's
  message; Retry then succeeds;
- `busy`: refused as too many uploads at once, twice, so the client's own
  retry is refused too; Retry then succeeds;
- `diskfull`: refused as the server's disk being full, every time;
- `overloaded`: refused once as the server being busy (503); Retry then
  succeeds;
- `toolarge`: refused as larger than 2 GB, as the server finds a body that
  grew past it while it was read (the browser refuses a file it already
  knows is that large);
- `expire` (a folder's file): its folder upload expires as the file is
  sent, once; Retry declares the folder again and succeeds.

Previews (the session page's right panel) are typed from the content as
the server types them (`src/api/mock/library-content.ts`): an uploaded file
keeps what was sent; a demo file's content is made up from its name.
`notes.md` is Markdown with raw HTML (a script, an image with `onerror`)
and an external image, none of which may run or load; `build.log` is over
1 MiB, so its preview is cut; `screenshot 2026-11-30.png` and the
archive's PNGs are a small picture; `logo.svg` (and the archive's
`docs/design/diagrams/overview.svg`) is an SVG with a script, an `onload`
handler, a `foreignObject` and external loads, which must show only as a
picture; `thumbnail.py`, `.ts` and `.json` files are code;
`quarterly-report.pdf`, the `.gz`, `.parquet`, `.fig` and font files have
no preview (415).

`?mock=storagehigh` fills the demo owner's storage past 80 % and
`?mock=storagefull` past the quota, each with a `vm-backups` folder of large
files, for that page load. `?mock=manyitems` adds 60 older files (more
than a page of the list), `photo-dump` with 1,200 photos in its `raw`
directory (more than a page of a folder's entries), a folder of one file,
and `bench-results`, a folder saved from an attachment of
`Migrate thumbnailer to libvips`. `?mock=itemsfull` sets the item limit to the demo owner's item
count, so the next upload is refused as too many items. Over the quota, uploads are refused and every
session's next turn waits as storage full until an item, an upload or a
session is deleted and the usage is under the quota again.

## Session attachments

A main session's attachments live in the same tab's memory as the
Library (`src/api/mock/library.ts`), apart from its items. A file the
composer uploads becomes an attachment of the session (a pending one in a
new session's composer, which the session's first message takes, or
which goes after 24 hours); a Library item (or a file of a folder) chosen
there is copied as one. SendMessage checks the ids as the server does:
the session's own or pending ones, none cleared, repeated or over ten
(`invalid_argument` on `attachment_ids`), at most 1000 a session and 100
pending (`TOO_MANY_ATTACHMENTS`). As on the server, it takes the
attachments and records the input together at the end of the call, a step
after it was asked, so a read meanwhile doesn't find a pending attachment
in the session yet. The message's INPUT_ACCEPTED and USER name them. Every version counts against the quota until the attachment is
cleared; saving one to the Library makes a new item that names the
session; deleting the session deletes its attachments.

`?mock=attachments` adds `Benchmark the thumbnails` to circus
(`src/api/mock/attachments-demo.ts`), whose messages carry
`old-trace.json` (cleared since: it keeps its name and versions, but its
content can't be read), `dashboard.png` and the folder `fixtures`, and
whose replies link `report.md`, the model's attachment, in its three
versions.

