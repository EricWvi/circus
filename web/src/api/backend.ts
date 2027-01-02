// Assembles the client the app talks to. This is the only place that knows
// which backend serves what; pages only see `CircusClient` through context.
//
// VITE_CIRCUS_BACKEND selects it at build time (vite.config.ts checks it):
//   mock   (default) everything is served by the in-browser mock.
//   server everything goes to the real control plane over Connect (same
//          origin; in development the Vite server proxies it).
// The comparison below is a constant after the build, so a server build
// drops the mock branch, and with it the mock's chunk, as dead code.

import { createConnectAuth } from "./connect/auth"
import { createConnectIssues } from "./connect/issues"
import { createConnectLedger } from "./connect/ledger"
import { createConnectLibrary } from "./connect/library"
import { createConnectMemory } from "./connect/memory"
import { createConnectMachines } from "./connect/machines"
import { createConnectModelProviders } from "./connect/model-providers"
import { createConnectNotifications } from "./connect/notifications"
import { createConnectProjects } from "./connect/projects"
import { createConnectSessionFiles } from "./connect/session-files"
import { createConnectSessionGit } from "./connect/session-git"
import { createConnectSessions } from "./connect/sessions"
import { createConnectTerminals } from "./connect/terminals"
import { createServerTransport } from "./connect/transport"
import { browserOidcFlow } from "./oidc"
import type { CircusClient } from "./types"

export interface Backend {
  client: CircusClient
  /**
   * Called when something outside this tab changed the data, the way a
   * server would push updates; the app refetches. Only the mock, whose
   * projects and devices live in localStorage, calls it.
   */
  onExternalChange(listener: () => void): () => void
}

/**
 * Starts the backend selected by VITE_CIRCUS_BACKEND. The mock is loaded on
 * demand and handles its URL switches before this resolves.
 */
export function startBackend(): Promise<Backend> {
  return import.meta.env.VITE_CIRCUS_BACKEND === "server"
    ? Promise.resolve(startServerBackend())
    : import("./mock").then((mock) => mock.startMockBackend())
}

function startServerBackend(): Backend {
  const transport = createServerTransport(window.location.origin)
  return {
    client: {
      auth: createConnectAuth(transport),
      oidc: browserOidcFlow,
      projects: createConnectProjects(transport),
      machines: createConnectMachines(transport),
      sessions: createConnectSessions(transport),
      ledger: createConnectLedger(transport),
      memory: createConnectMemory(transport),
      issues: createConnectIssues(transport),
      modelProviders: createConnectModelProviders(transport),
      library: createConnectLibrary(transport),
      notifications: createConnectNotifications(transport),
      terminals: createConnectTerminals(transport, window.location),
      sessionFiles: createConnectSessionFiles(transport),
      sessionGit: createConnectSessionGit(transport),
    },
    onExternalChange: () => () => {},
  }
}
