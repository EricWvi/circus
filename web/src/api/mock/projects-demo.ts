// Projects demos for the states panel: locations several projects share
// (`?mock=shared`), and long names and old sessions (`?mock=longtext`).
// Projects are saved like any (each is added only once); their sessions
// live in this tab's memory and are added on each load.

import type { SeedSession } from "@/mock/data"

import { SEED_OWNER_ID, seedSessions, type MockLocation, type MockState } from "./state"

const DAY = 24 * 60 * 60_000

/** The demo projects that share circus's folders (`addSharedDemo`). */
export const SHARED_PROJECTS = ["circus-docs", "circus-web", "circus-site"] as const

/** The demo project with the longest name a project may have, with spaces (`addLongTextDemo`). */
export const LONG_PROJECT_NAME = "Photo archive migration: thumbnails, backups and the new gallery"
/** And one without spaces to break at. */
export const LONG_WORD_PROJECT_NAME = "PhotoArchiveMigrationThumbnailsBackupsAndTheNewGalleryForPalace2"

const at = (device: string, path: string): MockLocation => ({ device, path, deviceId: `device-${device}` })

function addProject(
  state: MockState,
  projectId: string,
  name: string,
  locations: MockLocation[],
  now: number,
  fields: { repoUrl?: string; ageDays?: number } = {},
) {
  if (state.projects.some((p) => p.projectId === projectId)) return
  const created = now - (fields.ageDays ?? 20) * DAY
  state.projects.push({
    owner: SEED_OWNER_ID,
    projectId,
    name,
    repoUrl: fields.repoUrl ?? "",
    locations,
    lastUsedLocation: 0,
    ledgerAndIssues: false,
    createdAtUnixMs: created,
    updatedAtUnixMs: created,
  })
}

/**
 * Adds three projects that use circus's folders: circus's devbox folder is
 * also used by two of them, its eric-mbp folder by all three, so circus's
 * settings name two projects on one row and "and 1 more" on the other.
 */
export function addSharedDemo(state: MockState, now: number = Date.now()) {
  const devbox = at("devbox", "/home/eric/src/circus")
  const mbp = at("eric-mbp", "/Users/eric/src/circus")
  addProject(state, "circus-docs", "circus-docs", [devbox, mbp], now)
  addProject(state, "circus-web", "circus-web", [devbox, mbp], now)
  addProject(state, "circus-site", "circus-site", [mbp], now)
}

/** The long names demo's sessions: titles cut at their limit, and some older than a week. */
const LONG_SESSIONS: SeedSession[] = [
  {
    id: "long-title",
    projectId: "long-project",
    title:
      "Find out why the thumbnails of the photos imported from the old archive come out rotated, stretched or blank, and fix the importer so it never happens again",
    minutesAgo: 25,
    device: "devbox",
    ending: "idle",
  },
  {
    id: "long-word",
    projectId: "long-project",
    title: "Investigate_the_extraordinarily_long_identifier_thumbnailer_import_pipeline_retry_budget",
    minutesAgo: 60 * 30,
    device: "devbox",
    ending: "idle",
  },
  { id: "nine-days", projectId: "long-project", title: "Plan the gallery's first release", minutesAgo: 60 * 24 * 9, device: "devbox", ending: "idle" },
  // Idle for over 30 days: its tool results are cleared (the Library's Sessions tab).
  { id: "forty-days", projectId: "long-project", title: "Count the photos without dates", minutesAgo: 60 * 24 * 40, device: "devbox", ending: "idle" },
  { id: "last-year", projectId: "long-project", title: "Write the first archive script", minutesAgo: 60 * 24 * 400, device: "devbox", ending: "idle" },
]

/**
 * Adds the long names demo: a project named with the 64 characters a name
 * may have, with a long repository URL and folder path, sessions with
 * titles cut at their limit and sessions from 9, 40 and 400 days ago
 * (dates instead of relative times); a second project with a 64-character
 * name without spaces; and an empty project, with no sessions or
 * locations.
 */
export function addLongTextDemo(state: MockState, now: number = Date.now()) {
  addProject(
    state,
    "long-project",
    LONG_PROJECT_NAME,
    [
      at("devbox", "/home/eric/src/an-extraordinarily-long-folder-name-for-the-photo-archive-migration/and/a/nested/checkout"),
      at("eric-mbp", "/Users/eric/src/photo-archive"),
    ],
    now,
    { repoUrl: "https://github.com/eric/an-extraordinarily-long-repository-name-for-the-photo-archive-migration.git", ageDays: 420 },
  )
  addProject(state, "long-word", LONG_WORD_PROJECT_NAME, [at("devbox", "/home/eric/src/gallery")], now)
  addProject(state, "empty-project", "empty-project", [], now, { ageDays: 1 })
  const added = seedSessions(state, now, LONG_SESSIONS.filter((s) => !state.sessions.some((x) => x.sessionId === s.id)))
  state.sessions.push(...added)
}

/** Turns toolbox's Ledger off, as its settings would (`?mock=ledgeroff`). */
export function turnLedgerOff(state: MockState) {
  const toolbox = state.projects.find((p) => p.projectId === "toolbox" && p.owner === SEED_OWNER_ID)
  if (toolbox) toolbox.ledgerAndIssues = false
}
