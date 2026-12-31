# circus Web UI

The browser client of the control plane: projects and sessions, devices
and workers, model providers, the Library and the Ledger. React and Vite.
It runs against an in-browser mock of the API (the default) or against a
control plane. Run commands from the repository root after `npm ci`.

```sh
task web:dev     # dev server on http://localhost:5173
task web:check   # typecheck, lint and test
task web:build   # production build into web/dist
```

`task build:webui` embeds the built UI in `bin/circus`; see
[docs/operations.md](../docs/operations.md#serving-the-web-ui). How the UI
follows sessions and renders the Ledger is in [DESIGN.md](DESIGN.md).

## Layout

| Path | What it holds |
| --- | --- |
| `src/main.tsx`, `src/App.tsx`, `src/router.tsx` | Entry point and routes |
| `src/routes/` | One component per page: home, a project's new session and all-sessions pages, session, devices, Library, Ledger, issues, memory, settings, login and setup |
| `src/components/` | Page parts by area (`session`, `devices`, `library`, `ledger`, `memory`, `projects`, `model-providers`, ...); `ui` and `ai-elements` are vendored |
| `src/api/` | The client interface (`types.ts`), the choice of backend (`backend.ts`), the server backend over Connect (`connect/`), the mock (`mock/`), Library HTTP transfers, validation ports and their fixtures |
| `src/state/` | Session watches, the outbox, background stream slots, connection state, composer drafts, Library uploads and the terminal manager |
| `src/lib/` | View models and pure helpers, including the session event reducer (`session-events/`) |
| `src/mock/` | Demo data of the mock |
| `src/dev/states/` | The mock's states panel and its entries (never in a server build) |
| `src/i18n/` | Translation catalogs (`locales/en.ts`, `locales/zh-CN.ts`) |
| `src/settings/`, `src/hooks/` | Per-browser settings and shared hooks |
| `src/test/` | Test helpers and recorded fixtures |

## Backends

`VITE_CIRCUS_BACKEND` chooses what the UI talks to, at build time:
`vite.config.ts` makes it a constant in the bundle (and fails the build for
any other value), and `src/api/backend.ts` starts that backend; pages only
see the client interface.

| Value | Serves |
| --- | --- |
| `mock` (default) | Everything from an in-browser mock, with the states panel |
| `server` | Everything from the control plane, over Connect (the terminal list and the terminals' bytes over one WebSocket per page, `/v1/web/terminal`) |

The mock is loaded with a dynamic `import()` that a server build drops, so
the server build (`task build:webui`) ships none of the mock, its demo data or the
states panel; `src/test/production-build.test.ts` checks that.

Both implement the same client interface (`src/api/types.ts`), and the
mock's sessions emit the same raw session events as the server, so the
transcript reducer (`src/lib/session-events/`) and the pages run one code
path either way.

With the mock, the "States" button at the bottom right (or
<kbd>Shift</kbd>+<kbd>S</kbd>) opens the states panel: entries that land on
every screen and state the mock can show, and switches for the theme, the
language, a slow or failing network, developer mode and the clock. The panel,
the mock's demo data, URL parameters (`?mock=...`) and the words that make it
play specific behavior are in [docs/mock.md](docs/mock.md).

## Running against the control plane

```sh
task web:dev:server            # terminal 1: the control plane (web/dev.server.yaml)
task web:dev BACKEND=server    # terminal 2: the Web UI in server mode
```

Open the setup link the server logs and create the super user, using the
UI at `http://localhost:5173` (not `127.0.0.1`). Then enroll and run the
scripted worker and a device daemon for that email:

```sh
task web:dev:worker USER_EMAIL=<email>
task web:dev:daemon USER_EMAIL=<email>
```

The full walkthrough, the scripted worker's `/fake` commands and how the
Vite proxy fits in are in [docs/control-plane.md](docs/control-plane.md).

## Validation rules

`src/api/validation.ts` and `src/api/git-url.ts` port the control plane's
rules for project names, paths and repository URLs
(`internal/controlplane/webapi/rules.go`), so forms can refuse what the
server would. Two fixtures are generated from the Go side by
`TestWebParityFixture` (`internal/controlplane/webapi/parity_test.go`):

- `src/api/validation-parity.json`: what the Go rules return for a list of
  inputs (those of `rules_test.go` and more); `validation-parity.test.ts`
  runs them against the port.
- `src/api/case-fold.json`: Go's simple case-folding orbits, which project
  name uniqueness uses (`sameProjectName`).

The Go test fails whenever the rules (or Go's Unicode tables) no longer
match the fixtures. Regenerate them, then run the Web tests to see whether
the port still agrees:

```sh
go test ./internal/controlplane/webapi -run TestWebParityFixture -update
npm -w @circus/web run test
```

New inputs go into `webParityInputs` in `parity_test.go`.

## Translations

All UI text comes from the catalogs in `src/i18n/locales/`: English (`en.ts`,
the source and fallback) and Simplified Chinese (`zh-CN.ts`). Components use
`useTranslation()`; code outside React calls `i18n.t` from `src/i18n/i18n.ts`.

- Add a key to `en.ts` first. `t()` keys and their `{{placeholders}}` are typed
  from it, and `zh-CN.ts` must have exactly the same keys (`satisfies Catalog`
  fails otherwise). `src/i18n/catalog.test.ts` also compares placeholders.
- Plurals use `_one`/`_other` with `count`; Chinese reads only `_other`, but
  keeps `_one` too so the key sets stay equal. Links and emphasis inside a
  sentence go through `<Trans>` with named tags.
- Dates and relative times are formatted with `Intl` in the active language
  (`src/lib/time.ts`).
- The language follows the browser until the user picks one in the user
  menu or on `/settings`. It is one of the user's appearance settings, kept
  on the server (see [Appearance](#appearance)); before sign-in the browser's
  language is used.
- `npm -w @circus/web run lint` rejects literal text in JSX and in these
  props: `placeholder`, `title`, `alt`, `label`, `aria-label`,
  `aria-description`, `aria-placeholder`, `aria-roledescription`,
  `aria-valuetext`, and the app's own `description`, `heading`, `reason` and
  `tooltip` (`eslint-plugin-i18next`, run by oxlint; see `.oxlintrc.json`).
  On native DOM tags the plugin checks only `placeholder`, `title`, `alt` and
  `aria-label`, and nothing on SVG tags; the other props in the list
  (`aria-description`, `aria-placeholder`, `aria-roledescription`,
  `aria-valuetext`, `label`, …) are checked on components only, so keep them
  translated on DOM tags by hand.
  Tests (`*.test.tsx`, `src/test/`) are exempt. The vendored `components/ui`
  and `components/ai-elements` are exempt too; their
  visible strings come from the catalog through `useTranslation` or `i18n.t`,
  never from English defaults.

## Fonts

- UI text is Geist Mono; Chinese falls through to the platform's Simplified
  Chinese UI font (PingFang SC / Hiragino Sans GB, Microsoft YaHei, Noto Sans
  CJK SC / Source Han Sans SC), named in the stacks in `src/index.css`.
  Keyboard symbols (⌘ ⇧ ⌥ ⌃ …) come before both, from fonts the app ships
  (`src/fonts/`, see "Keyboard shortcuts" in [docs/design.md](docs/design.md)).
- Code (`font-mono`, `pre`, `code`) uses `--code-font-family` and
  `--code-font-size` (from `--code-font-base`, which
  `src/settings/code-font.ts` sets on the root element from the user's
  code font settings). The default is each platform's own code font; a
  chosen font not installed on a device falls back to it.
- Terminals use the user's terminal font and size, and the code font's
  while those are unset (see [docs/design/terminal.md](docs/design/terminal.md)).
  xterm.js and its add-ons load in a chunk of their own the first time a
  terminal shows, so they are not in the main bundle.

## Design rules

How each kind of interface should look, and which shared component gives
it that look, is in [docs/design.md](docs/design.md) (dialogs and page
titles, notifications, settings, code, scrollbars, the tab panel and
terminals).
Spacing and sizes live in those components; a screen doesn't set its own.

## Appearance

The theme, language, code font and size, terminal font and size, interface
size and content size are the user's settings on the server (`User` in `src/api/types.ts`,
changed with `useUpdateSettings`), so they follow the user to every
browser. Components read and change them only through `useAppearance()`
in `src/settings/appearance-store.ts`; `AppearanceEffect` (in `App`)
applies them to the page. The browser keeps a copy of the last signed-in
user's appearance in `localStorage` (`circus.appearanceCache`), only to
paint a reload in it while WhoAmI is on its way; the server's copy replaces
it once known, and it is dropped on sign-out. Signed out, the page uses
the defaults (the system's theme and language, Medium sizes, the default
code font). A change shows at once, is sent in order with the others, and
goes back if the server refuses it.

- Interface size (Small, Medium, Large: 0.875, 1, 1.125) scales the root
  font size, so every rem — text, spacing, icons — follows.
- Content size scales a conversation's content (`.content-size` in
  `src/index.css`, on `ConversationContent` and the enlarged code dialog)
  by restating Tailwind's rem-based tokens there, divided by the interface
  size so the two don't compound. Code in content follows it too.

## Generated protocol code

The UI imports the generated messages and services as
`@circus/proto/circus/v1/<file>_pb`. Vite (`vite.config.ts`) and TypeScript
(`tsconfig.app.json`) resolve those imports to the sources in `gen/ts/src`, so
`gen/ts` needs no build step before the UI builds, tests or runs.
