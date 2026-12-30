// The page's terminal manager (`terminals.ts`) as React reads it: one per
// API client, for the user signed in (a change of user ends it, its
// channel and instances with it), and the hooks the session page and its
// tabs use.

import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { useSyncExternalStore } from "react"

import { useClient } from "@/api/context"
import { ApiError } from "@/api/errors"
import { onUserReset } from "@/api/query-client"
import type { TerminalInfo } from "@/api/terminals"
import { reportIfUnauthenticated } from "@/api/unauthenticated"
import type { CircusClient } from "@/api/types"
import { i18n } from "@/i18n/i18n"

import { TerminalManager, type CreateTerminalView, type TerminalsSnapshot } from "./terminals"

/** Loads xterm (its own chunk) the first time a terminal needs an instance. */
const createView: CreateTerminalView = (info, hooks, style) =>
  import("@/lib/terminal-xterm").then(({ createXtermView }) =>
    createXtermView(info, hooks, style, {
      linkHint: (mac) => i18n.t(mac ? "terminal.linkHintMac" : "terminal.linkHint"),
      pathHint: (mac) => i18n.t(mac ? "files.pathHintMac" : "files.pathHint"),
    }),
  )

const managers = new WeakMap<CircusClient, TerminalManager>()
const resets = new WeakMap<QueryClient, Set<CircusClient>>()

/** The manager of `client`, made on first use; a change of user ends it. */
export function terminalManagerFor(client: CircusClient, queryClient: QueryClient): TerminalManager {
  let manager = managers.get(client)
  if (manager) return manager
  manager = new TerminalManager({
    service: client.terminals,
    createView,
    win: window,
    doc: document,
    online: navigator.onLine,
    // A refused channel: the browser session may have ended. Signed out,
    // the app's own handling (to the sign-in page) takes over.
    checkSignedIn: async () => {
      const auth = await client.auth.whoAmI()
      if (auth.kind === "signed_in") return true
      reportIfUnauthenticated(new ApiError("unauthenticated", "The browser session ended."))
      return false
    },
  })
  managers.set(client, manager)
  let clients = resets.get(queryClient)
  if (!clients) {
    const own = new Set<CircusClient>()
    resets.set(queryClient, own)
    onUserReset(queryClient, () => {
      for (const c of own) {
        managers.get(c)?.dispose()
        managers.delete(c)
      }
      own.clear()
    })
    clients = own
  }
  clients.add(client)
  return manager
}

export function useTerminalManager(): TerminalManager {
  return terminalManagerFor(useClient(), useQueryClient())
}

export function useTerminals(): TerminalsSnapshot {
  const manager = useTerminalManager()
  return useSyncExternalStore(manager.subscribe, manager.getSnapshot)
}

const NONE: readonly TerminalInfo[] = []

/** A session's terminals in creation order (none for null). */
export function useSessionTerminals(sessionId: string | null): readonly TerminalInfo[] {
  const snapshot = useTerminals()
  return sessionId === null ? NONE : (snapshot.bySession.get(sessionId) ?? NONE)
}
