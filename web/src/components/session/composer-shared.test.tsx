// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react"
import { useEffect } from "react"
import { afterEach, describe, expect, it } from "vitest"

import { TabPanelContext, type TabPanelControl } from "@/components/library/tab-panel-context"
import { TooltipProvider } from "@/components/ui/tooltip"

import { ComposerTargetProvider } from "./composer-target"
import { useComposerTarget } from "./composer-target-context"
import { SharedComposer } from "./composer-shared"
import { SessionPrompt } from "./session-prompt"

afterEach(cleanup)

/** The panel as the page's composer reads it: only whether the page is on screen. */
const panel = (pageShown: boolean) => ({ pageShown }) as TabPanelControl

const seen: { target: ReturnType<typeof useComposerTarget> } = { target: null }
function Probe() {
  const target = useComposerTarget()
  useEffect(() => {
    seen.target = target
  })
  return null
}

function Page({ pageShown }: { pageShown: boolean }) {
  return (
    <TooltipProvider>
      <ComposerTargetProvider reason={null}>
        <SharedComposer draftKey={null} attachTo={null} insertable>
          <TabPanelContext.Provider value={panel(pageShown)}>
            <SessionPrompt placeholder="Message" onSend={() => {}} />
          </TabPanelContext.Provider>
          <Probe />
        </SharedComposer>
      </ComposerTargetProvider>
    </TooltipProvider>
  )
}

describe("putting text in the message", () => {
  it("has nowhere to go while the only composer is under the full view's other tabs", async () => {
    const { rerender } = render(<Page pageShown={false} />)
    await act(async () => {})
    expect(seen.target).toEqual({ insert: null, reason: null })
    rerender(<Page pageShown />)
    await act(async () => {})
    expect(seen.target?.insert).toBeTypeOf("function")
    rerender(<Page pageShown={false} />)
    await act(async () => {})
    expect(seen.target?.insert).toBeNull()
  })
})
