// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { ComposerTargetProvider, ComposerTargetReason } from "./composer-target"
import { useComposerTarget } from "./composer-target-context"

/** What the Files tab's menu reads of the page's composer: why it can't be typed in. */
function Reason() {
  const target = useComposerTarget()
  return <p data-testid="reason">{target?.reason ?? "none"}</p>
}

/** The shell's target around the page, and the page's word on it (none while no page says one). */
function Shell({ page }: { page: { key: string; reason: string | null } | null }) {
  return (
    <ComposerTargetProvider>
      {page && <ComposerTargetReason key={page.key} reason={page.reason} />}
      <Reason />
    </ComposerTargetProvider>
  )
}

afterEach(cleanup)

describe("the page's word on its composer", () => {
  it("is taken back as the page goes, so the next page (a session still loading) isn't told it", () => {
    const { rerender } = render(<Shell page={{ key: "a", reason: "This session is read-only." }} />)
    expect(screen.getByTestId("reason").textContent).toBe("This session is read-only.")
    rerender(<Shell page={null} />)
    expect(screen.getByTestId("reason").textContent).toBe("none")
  })

  it("is the next session's once it changes", () => {
    const { rerender } = render(<Shell page={{ key: "a", reason: "This session is read-only." }} />)
    rerender(<Shell page={{ key: "b", reason: null }} />)
    expect(screen.getByTestId("reason").textContent).toBe("none")
    rerender(<Shell page={{ key: "b", reason: "This session is gone." }} />)
    expect(screen.getByTestId("reason").textContent).toBe("This session is gone.")
    rerender(<Shell page={null} />)
    expect(screen.getByTestId("reason").textContent).toBe("none")
  })
})
