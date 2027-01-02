// Every entry of the states panel, by category (see ../registry.ts).

import type { Entry } from "../registry"

import { authEntries } from "./auth"
import { changesEntries } from "./changes"
import { chatEntries } from "./chat"
import { devicesEntries } from "./devices"
import { issuesEntries } from "./issues"
import { ledgerEntries } from "./ledger"
import { libraryEntries } from "./library"
import { memoryEntries } from "./memory"
import { projectsEntries } from "./projects"
import { providersEntries } from "./providers"
import { sessionEntries } from "./session"
import { shellEntries } from "./shell"
import { tabsEntries } from "./tabs"
import { teamEntries } from "./team"

export const ENTRIES: readonly Entry[] = [
  ...authEntries,
  ...shellEntries,
  ...projectsEntries,
  ...sessionEntries,
  ...chatEntries,
  ...tabsEntries,
  ...changesEntries,
  ...teamEntries,
  ...devicesEntries,
  ...providersEntries,
  ...ledgerEntries,
  ...memoryEntries,
  ...issuesEntries,
  ...libraryEntries,
]

const byId = new Map(ENTRIES.map((e) => [e.id, e]))

export const entryById = (id: string): Entry | undefined => byId.get(id)
