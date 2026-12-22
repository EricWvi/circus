// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import type { Device } from "@/api/types"

import { changedFieldIds, useLocationsForm } from "./use-project-form"

afterEach(cleanup)

const row = (key: string, device: string, path: string) => ({ key, device, path })

describe("changedFieldIds", () => {
  const sent = { name: "web", repoUrl: "", rows: [row("a", "box", "/a"), row("b", "box", "/b")] }

  it("is empty when nothing changed", () => {
    expect(changedFieldIds(sent, { ...sent, rows: [...sent.rows] })).toEqual([])
  })

  it("names the edited fields and the form-wide error", () => {
    expect(changedFieldIds(sent, { ...sent, name: "web2" })).toEqual(["name", "form"])
    expect(changedFieldIds(sent, { ...sent, repoUrl: "git@h:x" })).toEqual(["repoUrl", "form"])
    expect(
      changedFieldIds(sent, { ...sent, rows: [row("a", "mac", "/a"), row("b", "box", "/c")] }),
    ).toEqual(["a.device", "b.path", "form"])
  })

  it("drops every row error when a row was added or removed", () => {
    expect(changedFieldIds(sent, { ...sent, rows: [sent.rows[0]] })).toEqual(["rows", "form"])
    expect(changedFieldIds(sent, { ...sent, rows: [sent.rows[0], row("c", "box", "/b")] })).toEqual([
      "rows",
      "form",
    ])
  })
})

describe("useLocationsForm", () => {
  const box: Device = {
    deviceId: "device-box",
    name: "box",
    os: "linux",
    online: true,
    arch: "amd64",
    version: "0.1.0",
    updateVersion: "",
    lastSeenUnixMs: 0,
    hostname: "",
    osUser: "",
    machineKey: "machine-box",
    machineDuplicate: false,
  }

  it("says that a saved location's device was removed only once the locations change", () => {
    const rows = [row("a", "gone", "/a"), row("b", "box", "/b")]
    const saved = [
      { device: "gone", path: "/a" },
      { device: "box", path: "/b" },
    ]
    const { result } = renderHook(() => useLocationsForm({ initial: () => rows, devices: [box], saved }))
    // Opening the row's device list and closing it again touches the field.
    act(() => result.current.touch("a.device"))
    expect(result.current.errors.rows).toEqual({})
    act(() => result.current.setRows([rows[0], row("b", "box", "/c")]))
    expect(result.current.errors.rows).toEqual({ a: { device: expect.stringMatching(/was removed/) } })
    // As saved again, there is nothing to say.
    act(() => result.current.setRows(rows))
    expect(result.current.errors.rows).toEqual({})
  })
})
