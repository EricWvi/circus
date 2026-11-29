// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"

import { Conversation, ConversationContent, ConversationScrollButton } from "./conversation"

function View({ defaultOpen = false }: { defaultOpen?: boolean }) {
  return (
    <Conversation>
      <ConversationContent>
        <Collapsible defaultOpen={defaultOpen}>
          <CollapsibleTrigger>card</CollapsibleTrigger>
          <CollapsibleContent>details</CollapsibleContent>
        </Collapsible>
      </ConversationContent>
      <ConversationScrollButton aria-label="bottom" />
    </Conversation>
  )
}

describe("Conversation", () => {
  afterEach(cleanup)

  it("stops following the end when a card opens, so it pushes what follows down", () => {
    render(<View />)
    expect(screen.queryByRole("button", { name: "bottom" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "card" }))
    expect(screen.getByText("details")).toBeTruthy()
    // No longer at the bottom: the jump-to-end button shows.
    expect(screen.getByRole("button", { name: "bottom" })).toBeTruthy()
  })

  it("keeps following when a card closes", () => {
    render(<View defaultOpen />)
    fireEvent.click(screen.getByRole("button", { name: "card" }))
    expect(screen.queryByRole("button", { name: "bottom" })).toBeNull()
  })
})
