// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"

import { DEFAULT_SWITCHES, panelState, switchParams, takeSwitchParams } from "./switches"

describe("the keyboard navigation switch", () => {
  it("is off by default and not in a link then", () => {
    expect(DEFAULT_SWITCHES.keyboardNavigation).toBe(false)
    expect(switchParams(DEFAULT_SWITCHES).map(([k]) => k)).not.toContain("mockKeyboard")
  })

  it("is part of the scenario URL", () => {
    expect(switchParams({ ...DEFAULT_SWITCHES, keyboardNavigation: true })).toContainEqual(["mockKeyboard", "1"])
    const on = new URL("http://localhost/?mockKeyboard=1&x=y")
    takeSwitchParams(on)
    expect(panelState().switches.keyboardNavigation).toBe(true)
    expect(on.search).toBe("?x=y")
    takeSwitchParams(new URL("http://localhost/"))
    expect(panelState().switches.keyboardNavigation).toBe(true)
    takeSwitchParams(new URL("http://localhost/?mockKeyboard=0"))
    expect(panelState().switches.keyboardNavigation).toBe(false)
  })
})
