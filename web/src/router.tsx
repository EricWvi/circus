import { createBrowserRouter, Navigate, type RouteObject } from "react-router"

import { AppShell } from "@/routes/app-shell"
import { AuthGate } from "@/routes/auth-gate"
import { DevicesPage } from "@/routes/devices-page"
import { HomePage } from "@/routes/home-page"
import { IssuesPage } from "@/routes/issues-page"
import { LedgerPage } from "@/routes/ledger-page"
import { LibraryFolderPage, LibraryPage } from "@/routes/library-page"
import { LoginPage } from "@/routes/login-page"
import { MemoryPage } from "@/routes/memory-page"
import { NewSessionPage, ProjectRedirect } from "@/routes/new-session-page"
import { ProjectSessionsPage } from "@/routes/project-sessions-page"
import { ProjectSettingsPage } from "@/routes/project-settings-page"
import { RouteError } from "@/routes/route-error"
import { SessionFrameRoute } from "@/components/session/session-frame"
import { SessionPage } from "@/routes/session-page"
import { SettingsPage } from "@/routes/settings-page"
import { SetupPage } from "@/routes/setup-page"

/** The app's routes, as `createAppRouter` serves them. */
export const appRoutes: RouteObject[] = [
  {
    element: <AuthGate />,
    errorElement: <RouteError />,
    children: [
      { path: "/login", element: <LoginPage /> },
      { path: "/setup", element: <SetupPage /> },
      {
        element: <AppShell />,
        children: [
          { path: "/", element: <HomePage /> },
          { path: "/p/:projectId", element: <ProjectRedirect /> },
          // One panel shell over both: sending the new session page's first message keeps its tabs as they are.
          {
            element: <SessionFrameRoute />,
            children: [
              { path: "/p/:projectId/new", element: <NewSessionPage /> },
              { path: "/p/:projectId/s/:sessionId", element: <SessionPage /> },
            ],
          },
          { path: "/p/:projectId/sessions", element: <ProjectSessionsPage /> },
          { path: "/p/:projectId/settings", element: <ProjectSettingsPage /> },
          { path: "/p/:projectId/ledger", element: <LedgerPage /> },
          { path: "/p/:projectId/ledger/:decision", element: <LedgerPage /> },
          { path: "/p/:projectId/memory", element: <MemoryPage /> },
          { path: "/p/:projectId/memory/:file", element: <MemoryPage /> },
          { path: "/p/:projectId/issues", element: <IssuesPage /> },
          { path: "/p/:projectId/issues/:issue", element: <IssuesPage /> },
          { path: "/devices", element: <DevicesPage /> },
          { path: "/library", element: <LibraryPage tab="files" /> },
          { path: "/library/sessions", element: <LibraryPage tab="sessions" /> },
          { path: "/library/items/:itemId", element: <LibraryFolderPage /> },
          { path: "/settings", element: <SettingsPage /> },
        ],
      },
      { path: "*", element: <Navigate to="/" replace /> },
    ],
  },
]

export function createAppRouter() {
  return createBrowserRouter(appRoutes)
}
