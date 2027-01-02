import { afterEach, beforeEach } from "vitest"

import { initI18n } from "@/i18n/i18n"
import { resetServerClock } from "@/lib/server-clock"
import { dropAllSearches } from "@/components/files/search-kept"
import { resetPanelSidebar } from "@/components/library/panel-sidebar"
import { DRAFT_HINTS_KEY } from "@/lib/draft-hint"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { DRAFTS_STORAGE_KEY } from "@/state/composer-drafts"
import { sessionWatches } from "@/state/session-watch-cache"

import { advanceEnded, followTest } from "./advance-guard"
import { installFakeLocks } from "./locks"

// Background slots come from a lock manager of this test file's own, not
// the runtime's (shared by every test file in the process).
installFakeLocks()

// Tests read UI text in English.
initI18n("en")

// The tab's kept session watches (working ones stream on after their page
// leaves) don't outlive a test. Runs after the test's own cleanup.
afterEach(() => sessionWatches.clear())

// A test's server clock samples don't move the next test's clock.
afterEach(resetServerClock)

// Composer drafts and session panels kept in a test don't come back in the next one.
afterEach(() => {
  if (typeof localStorage === "undefined") return
  localStorage.removeItem(DRAFTS_STORAGE_KEY)
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  localStorage.removeItem(DRAFT_HINTS_KEY)
  resetPanelSidebar()
  // Nor do a Files tab's search results, kept in the page's memory while the tab isn't shown.
  dropAllSearches()
  // Nor does the sidebar a test collapsed: the shell reads the setting when it loads.
  if (typeof document !== "undefined") document.cookie = "sidebar_state=; path=/; max-age=0"
})

// A test that times out in the middle of `advance` stops its fake clock,
// and the next test starts once that advance has ended (advance-guard.ts).
// Registered last, so it runs first of these, right after the test's own
// cleanup.
beforeEach(({ signal }) => followTest(signal))
afterEach(advanceEnded)
