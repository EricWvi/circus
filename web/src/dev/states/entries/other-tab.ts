// Plays what another tab of the same browser does to the mock's stored
// state (projects, devices and accounts persist in localStorage): it
// writes the store, and this tab hears of it through the `storage` event,
// as it would from a real second tab.

import { parsePersisted, serialize, STORAGE_KEY } from "@/api/mock/persist"
import { SEED_OWNER_ID, type MockProject, type MockState } from "@/api/mock/state"

import type { Play } from "../play"

/** Changes the stored state as another tab would, and tells this tab. */
export function inAnotherTab(p: Play, label: string, change: (state: MockState) => void) {
  return p.step(`in another tab: ${label}`, async () => {
    const before = localStorage.getItem(STORAGE_KEY)
    const state = parsePersisted(before)
    if (!state) throw new Error("the mock's state isn't stored")
    change(state)
    const after = serialize(state)
    localStorage.setItem(STORAGE_KEY, after)
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, oldValue: before, newValue: after, storageArea: localStorage }))
    await new Promise((resolve) => setTimeout(resolve, 300))
  })
}

/** The demo owner's stored project `projectId`. */
function projectOf(state: MockState, projectId: string): MockProject {
  const project = state.projects.find((x) => x.projectId === projectId && x.owner === SEED_OWNER_ID)
  if (!project) throw new Error(`no project ${projectId}`)
  return project
}

/** Another tab saves the project's settings with a new repository URL (a new version of it). */
export const editElsewhere = (p: Play, projectId: string, repoUrl: string) =>
  inAnotherTab(p, `save ${projectId}'s settings`, (state) => {
    const project = projectOf(state, projectId)
    project.repoUrl = repoUrl
    project.updatedAtUnixMs = Math.max(Date.now(), project.updatedAtUnixMs + 1)
  })

/** Another tab saves the project's settings with a new setup script (a new version of it). */
export const scriptElsewhere = (p: Play, projectId: string, setupScript: string) =>
  inAnotherTab(p, `save ${projectId}'s setup script`, (state) => {
    const project = projectOf(state, projectId)
    project.setupScript = setupScript
    project.updatedAtUnixMs = Math.max(Date.now(), project.updatedAtUnixMs + 1)
  })

/** Another tab deletes the project. */
export const deleteElsewhere = (p: Play, projectId: string) =>
  inAnotherTab(p, `delete ${projectId}`, (state) => {
    const project = projectOf(state, projectId)
    state.projects = state.projects.filter((x) => x !== project)
  })

/** Another tab creates a project named `name` with no locations. */
export const createElsewhere = (p: Play, name: string) =>
  inAnotherTab(p, `create the project ${name}`, (state) => {
    const at = Date.now()
    state.projects.push({
      owner: SEED_OWNER_ID,
      projectId: `elsewhere-${at.toString(36)}`,
      name,
      repoUrl: "",
      locations: [],
      lastUsedLocation: 0,
      ledgerAndIssues: false,
      createdAtUnixMs: at,
      updatedAtUnixMs: at,
    })
  })
