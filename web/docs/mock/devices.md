# Workers and agents

English | [中文](devices.zh.md)

Part of [The Web UI's API mock](../mock.md).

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
Astra and mini, with their efforts and speeds, and five older models
known only by their ids, enough to wrap on the row) and Codex's five-hour
and weekly windows; and "OpenAI API", an API key whose catalog holds two of
those models. A new session lists Codex's models after Claude Code's, and
one of them makes a Codex main session ([Codex main sessions](agent-sessions.md#codex-main-sessions)).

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

The API failure switch ([Global switches](states-panel.md#global-switches)) shows the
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

