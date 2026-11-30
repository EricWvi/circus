// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "./input-group"

afterEach(cleanup)

/**
 * Whether the group's own classes dim it in its DOM as it is: each of its
 * `has-…:opacity-50` classes as the selector Tailwind makes of it.
 */
function dimmed(group: HTMLElement): boolean {
  return [...group.classList].some((name) => {
    const variant = /^has-(.+):opacity-50$/.exec(name)?.[1]
    if (variant === undefined) return false
    const inner = /^\[(.+)\]$/.exec(variant)?.[1]?.replaceAll("_", " ") ?? `:${variant}`
    return group.matches(`:has(${inner})`)
  })
}

function Group({ textarea = false, button = false }: { textarea?: boolean; button?: boolean }) {
  return (
    <InputGroup data-testid="group">
      <InputGroupTextarea disabled={textarea} />
      <InputGroupAddon align="block-end">
        <InputGroupButton disabled={button}>Submit</InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
}

describe("InputGroup", () => {
  it("stays as it is when only one of its buttons is disabled", () => {
    render(<Group button />)
    expect(dimmed(screen.getByTestId("group"))).toBe(false)
  })

  it("dims when its text field is disabled", () => {
    render(<Group textarea />)
    expect(dimmed(screen.getByTestId("group"))).toBe(true)
  })

  it("doesn't dim when nothing is disabled", () => {
    render(<Group />)
    expect(dimmed(screen.getByTestId("group"))).toBe(false)
  })
})
