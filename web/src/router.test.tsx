import { matchRoutes } from "react-router"
import { describe, expect, it } from "vitest"

import { SessionFrameRoute } from "@/components/session/session-frame"
import { NewSessionPage } from "@/routes/new-session-page"
import { SessionPage } from "@/routes/session-page"

import { appRoutes } from "./router"

/** What the app's own route table matches at `path`: each route's element type, outermost first. */
function matched(path: string) {
  const matches = matchRoutes(appRoutes, path) ?? []
  return matches.map((m) => ({ route: m.route, type: (m.route.element as { type?: unknown } | undefined)?.type }))
}

describe("the app's routes", () => {
  it("put a project's new session page and a session's page under one panel shell, so the first message keeps its tabs", () => {
    const fresh = matched("/p/circus/new")
    const session = matched("/p/circus/s/web-vite")
    expect(fresh.at(-1)?.type).toBe(NewSessionPage)
    expect(session.at(-1)?.type).toBe(SessionPage)
    const shell = fresh.at(-2)
    expect(shell?.type).toBe(SessionFrameRoute)
    // The same route object: going from one page to the other keeps its element.
    expect(session.at(-2)?.route).toBe(shell?.route)
  })
})
