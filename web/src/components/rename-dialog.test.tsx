// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { RenameDialog } from "./rename-dialog"

afterEach(cleanup)

/** The dialog, opened on `current`; `setCurrent` changes the name as another tab would. */
function setup(current: string, save = vi.fn((_name: string): Promise<unknown> => Promise.resolve())) {
  let setCurrent!: (name: string) => void
  let setOpen!: (open: boolean) => void
  function Harness() {
    const [name, setName] = useState(current)
    const [open, change] = useState(true)
    setCurrent = setName
    setOpen = change
    return (
      <RenameDialog
        open={open}
        onOpenChange={change}
        current={name}
        save={save}
        check={(raw) => (raw.trim() === "" ? { ok: false, problem: "empty" } : { ok: true, value: raw.trim() })}
        failure={() => "failed"}
        title="Rename"
        description="d"
        label="Name"
      />
    )
  }
  render(<Harness />)
  return { save, rename: (name: string) => act(() => setCurrent(name)), open: () => act(() => setOpen(true)) }
}

const input = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Name" })
const type = (value: string) => fireEvent.change(input(), { target: { value } })
const submit = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Save" })))
const isOpen = () => screen.queryByRole("dialog") !== null

describe("RenameDialog", () => {
  it("sends nothing when the name is as the dialog opened with it, though it was changed elsewhere since", async () => {
    const { save, rename, open } = setup("old")
    rename("theirs")
    expect(input().value).toBe("old")
    await submit()
    expect(isOpen()).toBe(false)
    expect(save).not.toHaveBeenCalled()
    // The next opening starts from the new name, and that one is unchanged then.
    open()
    expect(input().value).toBe("theirs")
    type("other")
    type(" theirs ")
    await submit()
    expect(isOpen()).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })

  it("sends an edited name, whatever the name is by then", async () => {
    const { save, rename } = setup("old")
    type(" mine ")
    rename("theirs")
    await submit()
    expect(save.mock.calls).toEqual([["mine"]])
    expect(isOpen()).toBe(false)
  })

  it("opens and closes on an empty name, and on one with spaces around it, without sending", async () => {
    for (const name of ["", " spaced "]) {
      const { save } = setup(name)
      await submit()
      expect(isOpen()).toBe(false)
      expect(save).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it("can put the old name back after a save whose answer was lost", async () => {
    const save = vi.fn((_name: string): Promise<unknown> => Promise.resolve())
    save.mockRejectedValueOnce(new Error("no answer"))
    const { rename } = setup("old", save)
    type("new")
    await submit()
    expect(screen.getByRole("alert").textContent).toBe("failed")
    // It had reached the server.
    rename("new")
    type("old")
    await submit()
    expect(save.mock.calls).toEqual([["new"], ["old"]])
  })

  it("closes without sending when the name is put back after a refusal", async () => {
    const save = vi.fn((_name: string): Promise<unknown> => Promise.reject(new Error("taken")))
    setup("old", save)
    type("new")
    await submit()
    type("old")
    await submit()
    expect(save).toHaveBeenCalledTimes(1)
    expect(isOpen()).toBe(false)
  })
})
