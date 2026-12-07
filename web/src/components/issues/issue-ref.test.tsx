// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { focusManager } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { CircusClient } from "@/api/types"
import { MessageResponse } from "@/components/ai-elements/message"
import { LedgerProjectContext } from "@/components/ledger/ledger-context"
import { LedgerMarkdown } from "@/components/ledger/ledger-markdown"
import { i18n } from "@/i18n/i18n"
import { teamIssues } from "@/mock/issues"
import { advance, renderWithBackend } from "@/test/render"

import { IssueProjectContext } from "./issue-context"
import { IssuePreview } from "./issue-preview"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

/**
 * Renders `ui` on an issue's page of circus, which has the team's issues;
 * the issues looked up are in `lookups`.
 */
async function renderAt(ui: ReactNode, { failLookups = false }: { failLookups?: boolean } = {}) {
  const router = createMemoryRouter([{ path: "*", element: <div data-testid="body">{ui}</div> }], {
    initialEntries: ["/p/circus/issues/6"],
  })
  const lookups: number[] = []
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    issues: {
      ...client.issues,
      getIssue: (req) => {
        lookups.push(req.number)
        return failLookups ? Promise.reject(new ApiError("internal", "boom")) : client.issues.getIssue(req)
      },
    },
  })
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    options: { issues: teamIssues(Date.now()) },
    wrapClient,
  })
  await advance(50)
  return { ...result, router, lookups, body: screen.getByTestId("body") }
}

/**
 * References whose text the raw Markdown doesn't show as such: inside
 * emphasis, strike-through, after an escape or inline HTML; none of
 * these issues exists. And "#7" after an emphasized "C" and "#96" before
 * an emphasized "x", which render as "C#7" and "#96x", so aren't ones.
 */
const FORMATTED = "**#99** _#98_ ~~#97~~ \\#93 <b>x</b> #92 *C*#7 and #96*x*"

/** The links in the body, as [text, href]. */
const links = (body: HTMLElement) => [...body.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])

const EXCLUDED = [
  "In code: `#1`.",
  "```\n#2 in a block\n```",
  "    #3 indented code",
  "A [link #4](https://example.com/x) and https://example.com/issues/5#6 and <https://example.com/#1>.",
  "Entities: &amp;#2; &#38;#3; and C#4, x#1, /#2.",
].join("\n\n")

describe("issue references in a decision or issue body", () => {
  const renderBody = (body: string) =>
    renderAt(
      <LedgerProjectContext.Provider value="circus">
        <LedgerMarkdown>{body}</LedgerMarkdown>
      </LedgerProjectContext.Provider>,
    )

  it("link to the project's issues, and mute the ones that don't exist", async () => {
    const { body } = await renderBody("See #1, (#3) and 见#2的说明; #99 is gone.")
    expect(links(body)).toEqual([
      ["#1", "/p/circus/issues/1"],
      ["#3", "/p/circus/issues/3"],
      ["#2", "/p/circus/issues/2"],
    ])
    expect(within(body).getByText("#99").getAttribute("title")).toBe("#99 doesn't exist")
  })

  it("stay text in code, links, URLs and entities, and those are never looked up", async () => {
    const { body, lookups } = await renderBody(EXCLUDED)
    expect(links(body).filter(([, href]) => href?.startsWith("/"))).toEqual([])
    expect(body.textContent).toContain("&#2;")
    expect(lookups).toEqual([])
  })

  it("are looked up as rendered: in emphasis, strike-through, after an escape or HTML", async () => {
    const { body, lookups } = await renderBody(FORMATTED)
    expect(links(body)).toEqual([])
    for (const n of [99, 98, 97, 93]) {
      expect(within(body).getByText(`#${n}`).getAttribute("title")).toBe(`#${n} doesn't exist`)
    }
    // Raw HTML is text in a body: "</b> #92" is a reference too.
    expect(within(body).getByText("#92").getAttribute("title")).toBe("#92 doesn't exist")
    expect(body.textContent).toContain("C#7")
    expect(body.textContent).toContain("#96x")
    expect(new Set(lookups)).toEqual(new Set([99, 98, 97, 93, 92]))
  })

  it("read the text around them across emphasis", async () => {
    const { body } = await renderBody("*C*#1, **x**#2, #3*y*, (*#4*) and *#5*")
    expect(links(body)).toEqual([
      ["#4", "/p/circus/issues/4"],
      ["#5", "/p/circus/issues/5"],
    ])
  })

  it("live beside decision references", async () => {
    const { body } = await renderBody("D4 and #1")
    expect(links(body)).toEqual([
      ["D4", "/p/circus/ledger/D4"],
      ["#1", "/p/circus/issues/1"],
    ])
  })

  it("open the issue in the app and preview it on hover", async () => {
    const { body, router } = await renderBody("See #2.")
    const ref = within(body).getByRole("link", { name: "#2" })
    fireEvent.pointerOver(ref, { pointerType: "mouse" })
    await advance(400)
    await advance(50)
    const card = document.querySelector<HTMLElement>("[data-slot=issue-preview]")!
    expect(card.textContent).toContain("A worker that lost its lease can still write events")
    expect(within(card).getByText("Open")).toBeTruthy()
    expect(within(card).getByText("Bug")).toBeTruthy()
    expect(within(card).getByText("P0")).toBeTruthy()
    fireEvent.click(ref)
    await advance(10)
    expect(router.state.location.pathname).toBe("/p/circus/issues/2")
  })

  it("preview a closed issue in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const { body } = await renderBody("见#3。")
    fireEvent.pointerOver(within(body).getByRole("link", { name: "#3" }), { pointerType: "mouse" })
    await advance(400)
    await advance(50)
    const card = document.querySelector<HTMLElement>("[data-slot=issue-preview]")!
    expect(card.textContent).toContain("Docs describe the current session states")
    expect(within(card).getByText("已关闭")).toBeTruthy()
    expect(within(card).getByText("任务")).toBeTruthy()
  })
})

describe("issue references in chat messages", () => {
  it("link within the session's project", async () => {
    const { body } = await renderAt(
      <IssueProjectContext.Provider value="circus">
        <MessageResponse>{"Opened #1 with #2 under it; `#3` is code, #42 doesn't exist."}</MessageResponse>
      </IssueProjectContext.Provider>,
    )
    expect(links(body)).toEqual([
      ["#1", "/p/circus/issues/1"],
      ["#2", "/p/circus/issues/2"],
    ])
    expect(within(body).getByText("#42").getAttribute("title")).toBe("#42 doesn't exist")
  })

  it("stay text in code, links, URLs and entities", async () => {
    const { body } = await renderAt(
      <IssueProjectContext.Provider value="circus">
        <MessageResponse>{EXCLUDED}</MessageResponse>
      </IssueProjectContext.Provider>,
    )
    expect(links(body).filter(([, href]) => href?.startsWith("/"))).toEqual([])
  })

  it("are looked up as rendered: in emphasis, strike-through, after an escape or HTML", async () => {
    const { body, lookups } = await renderAt(
      <IssueProjectContext.Provider value="circus">
        <MessageResponse>{FORMATTED}</MessageResponse>
      </IssueProjectContext.Provider>,
    )
    expect(links(body)).toEqual([])
    for (const n of [99, 98, 97, 93]) {
      expect(within(body).getByText(`#${n}`).getAttribute("title")).toBe(`#${n} doesn't exist`)
    }
    // Inline HTML renders in a message; a space stands before "#92".
    expect(within(body).getByText("#92").getAttribute("title")).toBe("#92 doesn't exist")
    expect(body.textContent).toContain("C#7")
    expect(body.textContent).toContain("#96x")
    expect(new Set(lookups)).toEqual(new Set([99, 98, 97, 93, 92]))
  })

  it("read the text around them across inline HTML", async () => {
    const { body, lookups } = await renderAt(
      <IssueProjectContext.Provider value="circus">
        <MessageResponse>{"<b>x</b>#2 and <i>(</i>#3, `#4` and #1"}</MessageResponse>
      </IssueProjectContext.Provider>,
    )
    expect(links(body)).toEqual([
      ["#3", "/p/circus/issues/3"],
      ["#1", "/p/circus/issues/1"],
    ])
    expect(lookups.sort()).toEqual([1, 3])
  })

  it("aren't read again for a while, nor when the window regains focus", async () => {
    const { lookups } = await renderAt(
      <IssueProjectContext.Provider value="circus">
        <MessageResponse>{"See #1."}</MessageResponse>
      </IssueProjectContext.Provider>,
    )
    expect(lookups).toEqual([1])
    await advance(4 * 60_000)
    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await advance(50)
    expect(lookups).toEqual([1])
    focusManager.setFocused(undefined)
  })

  it("stay text outside a project", async () => {
    const { body } = await renderAt(<MessageResponse>{"See #1."}</MessageResponse>)
    expect(links(body)).toEqual([])
    expect(body.textContent).toContain("See #1.")
  })
})

describe("the preview of an issue", () => {
  it("says an issue that doesn't exist doesn't, rather than that it failed", async () => {
    const { body } = await renderAt(<IssuePreview projectId="circus" number={99} />)
    expect(body.textContent).toBe("#99 doesn't exist")
  })

  it("says when it couldn't be read", async () => {
    const { body } = await renderAt(<IssuePreview projectId="circus" number={1} />, { failLookups: true })
    expect(body.textContent).toBe("Couldn't load #1.")
  })
})
