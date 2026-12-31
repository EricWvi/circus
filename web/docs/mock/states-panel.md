# The states panel

English | [中文](states-panel.zh.md)

Part of [The Web UI's API mock](../mock.md).

## The states panel

With the mock backend, a "States" button sits at the bottom right of every
page; it and <kbd>Shift</kbd>+<kbd>S</kbd> (ignored while typing in a field)
open a drawer on the right. The page gives up the drawer's width and stays
usable beside it (on a window narrower than 720 px the drawer covers the
page). Beside the drawer, the app's own layers (sheets, dialogs, floating
notices) keep to the page's area too: a sheet on the right stops at the
drawer's left edge and a dialog is centered in the page's area, so the
drawer covers none of them. While a switch makes the mock misbehave (slow network, API failure,
session stream or clock skew), the button carries a red dot and its tooltip
lists those switches. Automated browsers (`navigator.webdriver`, such as
Playwright) don't show the panel unless the URL has `?states=show`, which
the tab remembers (`?states=hide` hides it again).

### Entries and sub-states

An entry is one showcase: a view that shows as many states of one kind of
thing at once as it can, such as a project's sessions page with a session
in each state, or the devices page with every machine and agent state.
Mutually exclusive variants of one place (the steps of a dialog, the errors of the
sign-in page) are the entry's sub-states. Loading and failure states have no
entries: the global switches layer them over any entry.

The drawer lists the entries by category, the current one highlighted and
scrolled into view. Each row shows the entry's name and its id; expanding it
shows what it is, a chip for each sub-state ("Base" is the entry alone;
pointing at a chip shows its id, `entry/sub-state`) and
the i18n keys it shows. The search box filters by name (in either
language), id, sub-state and i18n key, so searching a key finds where its
text shows. The query's words (split at spaces) must all be found, in any
case. An entry found by its own name or id shows whole; one found by
sub-states (the id, also written `entry/sub-state`, or the title) or by
i18n keys opens showing only those sub-states' chips and those keys, so
`pathClick` lists just that sub-state in each entry that has one, and a
key lists just itself under each entry that shows it.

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
| API failure | The chosen calls fail with the chosen error code: any client method (`service.method`), a whole service (`service.*`), all queries (`get…`, `list…`, `watch…`, `preview…`, `search…`, `whoAmI`) or all mutations (everything else); a target with a leading `-` spares the calls it names; a stream fails before its first event | `mockFail=<targets>:<code>`, targets comma-separated: `mockFail=queries:unavailable`, `mockFail=sessions.getSession,ledger.getLedger:not_found`, `mockFail=queries,-auth.*:internal` |
| Session stream | Session event streams (WatchSession) stay up; drop four seconds after they open, fail the next three reconnects and then stay up ("Drops once"); or drop and never come back ("Stays down"), for the connection notice and the "disconnected" reasons of disabled buttons; the terminal channel drops the same way. Applies on replay; the presets `streamdrop` and `streamdown` do the same for a scenario | `mockStream=flaky`, `mockStream=down` |
| Developer mode | The signed-in user's developer mode on each load; "As is" leaves it as stored | `mockDev=1`, `mockDev=0` |
| Clock skew | The mock server's clock that far ahead of the browser's, in seconds (negative: behind) | `mockClockSkew=<seconds>` |
| Keyboard navigation | The page behaves as if the user navigated with the keyboard, and pointer input doesn't end it: focus rings show in any scenario. Off, plays (which act by script) show none (see [Focus rings](../design/focus.md)) | `mockKeyboard=1` |
| Keep data when switching | See above | |

Slow network and API failure apply to the calls that follow at once
(`src/api/mock/faults.ts` wraps the mock's client); replay the scenario to
load the whole page with them. Keyboard navigation applies at once too. The session stream switch, developer mode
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
failure no play does, data the mock doesn't hold yet, or texts a scenario
lays out for a person to open one by one, such as the Ledger panel's
snapshot errors, each a session of its own that no play opens). The scan fails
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

