// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { CircusClient, LibraryService } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import type { LibraryRef } from "@/lib/library-refs"
import { advance, renderWithBackend } from "@/test/render"

import { LibraryRefChip } from "./library-chip"
import { LibraryPanelLayout, PANEL_WIDTH_KEY } from "./library-panel"

const REFS: LibraryRef[] = [
  { itemId: "lib_notes", name: "notes.md" },
  { itemId: "lib_thumbnail", name: "thumbnail.py" },
  { itemId: "lib_buildlog", name: "build.log" },
  { itemId: "lib_screenshot", name: "screenshot 2026-11-30.png" },
  { itemId: "lib_logo", name: "logo.svg" },
  { itemId: "lib_report", name: "quarterly-report.pdf" },
  { itemId: "lib_archive", name: "project-archive" },
  { itemId: "lib_archive", path: "src/api/auth.ts", name: "auth.ts" },
  { itemId: "lib_archive", path: "src/api/hooks.ts", name: "hooks.ts" },
]

function Page() {
  return (
    <LibraryPanelLayout>
      <div data-testid="conversation">
        {REFS.map((ref) => (
          <LibraryRefChip key={`${ref.itemId}/${ref.path ?? ""}`} libraryRef={ref} />
        ))}
        <textarea aria-label="Message" />
      </div>
    </LibraryPanelLayout>
  )
}

async function renderPanel({ wrapClient }: { wrapClient?: (client: CircusClient) => CircusClient } = {}) {
  const router = createMemoryRouter(
    [
      { path: "/p/circus/s/web-vite", element: <Page /> },
      { path: "/library", element: <p data-testid="library" /> },
      { path: "/library/items/:itemId", element: <p data-testid="folder" /> },
    ],
    { initialEntries: ["/p/circus/s/web-vite"] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { wrapClient })
  await advance(50)
  return { ...result, router }
}

const chip = (name: string) => screen.getByRole("button", { name: `Open ${name}` })
const panel = () => document.querySelector<HTMLElement>("[data-library-panel]")
const heading = () => panel()?.querySelector("h2")?.textContent
async function openRef(name: string) {
  fireEvent.click(chip(name))
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
})
afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  await i18n.changeLanguage("en")
})

describe("the session page's right panel", () => {
  it("opens a chip's item beside the conversation, and another replaces it", async () => {
    await renderPanel()
    expect(panel()).toBeNull()
    await openRef("notes.md")
    expect(panel()!.tagName).toBe("ASIDE")
    expect(heading()).toBe("notes.md")
    expect(document.activeElement).toBe(panel())
    expect(chip("notes.md").getAttribute("aria-current")).toBe("true")
    await openRef("thumbnail.py")
    expect(document.querySelectorAll("[data-library-panel]")).toHaveLength(1)
    expect(heading()).toBe("thumbnail.py")
    expect(chip("notes.md").getAttribute("aria-current")).toBeNull()
  })

  it("closes with its button, giving focus back to the chip", async () => {
    await renderPanel()
    await openRef("notes.md")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close" }))
    await advance(0)
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(chip("notes.md"))
  })

  it("closes with Escape, but not while a text field outside it has the key", async () => {
    await renderPanel()
    await openRef("notes.md")
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Escape" })
    expect(panel()).not.toBeNull()
    fireEvent.keyDown(panel()!, { key: "Escape" })
    await advance(0)
    expect(panel()).toBeNull()
  })

  it("is about 40 % of the page at first, resizes by its left edge and keeps the width in this browser", async () => {
    await renderPanel()
    await openRef("notes.md")
    const edge = () => screen.getByRole("separator", { name: "Resize the panel" })
    expect(edge().getAttribute("aria-valuenow")).toBe("40")
    expect(panel()!.style.getPropertyValue("--panel-share")).toBe("40.0%")
    const container = panel()!.parentElement!
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue({ left: 0, right: 1000, width: 1000, top: 0, bottom: 800, height: 800, x: 0, y: 0, toJSON: () => ({}) })
    fireEvent.pointerDown(edge(), { button: 0, clientX: 600 })
    fireEvent.pointerMove(window, { clientX: 450 })
    fireEvent.pointerUp(window, { clientX: 450 })
    await advance(0)
    expect(edge().getAttribute("aria-valuenow")).toBe("55")
    expect(panel()!.style.getPropertyValue("--panel-share")).toBe("55.0%")
    expect(localStorage.getItem(PANEL_WIDTH_KEY)).toBe("0.55")
    fireEvent.keyDown(edge(), { key: "ArrowLeft" })
    expect(edge().getAttribute("aria-valuenow")).toBe("60")

    // Another page load keeps the width.
    cleanup()
    await renderPanel()
    await openRef("notes.md")
    expect(screen.getByRole("separator", { name: "Resize the panel" }).getAttribute("aria-valuenow")).toBe("60")
  })

  it("is a full-screen sheet on a phone", async () => {
    window.innerWidth = 390
    await renderPanel()
    await openRef("notes.md")
    const sheet = screen.getByRole("dialog")
    expect(sheet.dataset.libraryPanel).toBe("true")
    expect(sheet.className).toContain("data-[side=right]:w-full")
    expect(document.querySelector("aside[data-library-panel]")).toBeNull()
    expect(within(sheet).getByRole("heading", { name: "notes.md" })).toBeTruthy()
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }))
    await advance(500)
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("shows a file of a folder with the folder's path, its size, Download and Show in Library", async () => {
    const { client, router } = await renderPanel()
    await openRef("auth.ts")
    expect(heading()).toBe("auth.ts")
    expect(panel()!.querySelector("[data-panel-folder]")!.textContent).toBe("project-archive/src/api")
    expect(panel()!.querySelector("[data-panel-size]")!.textContent).toMatch(/KB$/)
    const download = within(panel()!).getByRole("link", { name: "Download auth.ts" })
    expect(download.getAttribute("href")).toBe(client.library.downloadUrl({ itemId: "lib_archive", path: "src/api/auth.ts" }))
    fireEvent.click(within(panel()!).getByRole("link", { name: "Show in Library" }))
    await advance(0)
    expect(router.state.location.pathname).toBe("/library/items/lib_archive")
    expect(router.state.location.search).toBe("?dir=src%2Fapi")
  })

  it("shows a file in the Library's item list", async () => {
    const { router } = await renderPanel()
    await openRef("notes.md")
    fireEvent.click(within(panel()!).getByRole("link", { name: "Show in Library" }))
    await advance(0)
    expect(`${router.state.location.pathname}${router.state.location.search}`).toBe("/library?item=lib_notes")
  })
})

describe("previews", () => {
  it("highlights text by the file's extension", async () => {
    await renderPanel()
    await openRef("thumbnail.py")
    const code = panel()!.querySelector<HTMLElement>("[data-code-preview]")!
    expect(code.dataset.language).toBe("python")
    expect(code.textContent).toContain("def thumbnail(path: str, width: int) -> bytes:")
    // The highlighter loads on the real clock.
    vi.useRealTimers()
    await waitFor(() => expect([...code.querySelectorAll(".code-keyword")].map((piece) => piece.textContent)).toContain("def"), { timeout: 10_000 })
    expect(code.textContent).toContain("def thumbnail(path: str, width: int) -> bytes:")
  })

  it("never shows one file's text for another of the same length that differs only in the middle", async () => {
    // Alike in length and at both ends, as the shared cache once keyed them.
    const pad = (word: string) => `${`// ${word} `.repeat(30)}\n`
    const text = (port: number) => `${pad("header")}export const port = ${port}\n${pad("footer")}`
    const texts: Record<string, string> = { "src/api/auth.ts": text(8080), "src/api/hooks.ts": text(9090) }
    expect(texts["src/api/auth.ts"]!.length).toBe(texts["src/api/hooks.ts"]!.length)
    const preview: LibraryService["preview"] = async ({ path }) => ({ kind: "text", text: texts[path ?? ""] ?? "", truncated: false })
    await renderPanel({ wrapClient: (c) => ({ ...c, library: { ...c.library, preview } }) })
    await openRef("auth.ts")
    // Highlighted, on the real clock, so a cache would hold it.
    vi.useRealTimers()
    const code = () => panel()!.querySelector<HTMLElement>("[data-code-preview]")!
    await waitFor(() => expect(code().querySelector(".code-keyword")).not.toBeNull(), { timeout: 10_000 })
    expect(code().textContent).toContain("port = 8080")

    fireEvent.click(chip("hooks.ts"))
    await waitFor(() => expect(heading()).toBe("hooks.ts"))
    await waitFor(() => expect(code().textContent).toContain("port = 9090"))
    await waitFor(() => expect(code().querySelector(".code-keyword")).not.toBeNull(), { timeout: 10_000 })
    expect(code().textContent).toContain("port = 9090")
    expect(code().textContent).not.toContain("8080")
  })

  it("says when text is cut, with a link to download the whole file", async () => {
    const { client } = await renderPanel()
    await openRef("build.log")
    const note = panel()!.querySelector<HTMLElement>("[data-truncated]")!
    expect(note.textContent).toBe("Only the first 1 MB is shown. Download the whole file.")
    const link = within(note).getByRole("link", { name: "Download" })
    expect(link.getAttribute("href")).toBe(client.library.downloadUrl({ itemId: "lib_buildlog" }))
    expect(link.getAttribute("download")).toBe("build.log")
    expect(panel()!.querySelector("[data-code-preview]")!.textContent).toContain("step 0: compiled package")
  })

  it("renders Markdown without its raw HTML or external images, with links in a new tab, and shows its source", async () => {
    await renderPanel()
    await openRef("notes.md")
    const md = panel()!.querySelector<HTMLElement>("[data-markdown-preview]")!
    expect(md.querySelector("h1")!.textContent).toBe("Thumbnailer migration notes")
    // Raw HTML is text: nothing of it is an element, nothing runs.
    expect(md.querySelector("script, b[onclick], iframe, object, embed")).toBeNull()
    expect(md.textContent).toContain('<b onclick="window.circusMarkdownClick = true">')
    expect((window as unknown as Record<string, unknown>).circusMarkdownScript).toBeUndefined()
    // No image is loaded: its alt text and URL show instead.
    expect(md.querySelector("img")).toBeNull()
    const image = md.querySelector<HTMLElement>("[data-preview-image]")!
    expect(image.textContent).toContain("Benchmark chart")
    expect(image.textContent).toContain("https://attacker.example/chart.png")
    const link = within(md).getByRole("link", { name: "libvips docs" })
    expect(link.getAttribute("href")).toBe("https://www.libvips.org/API/current/")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
    expect(within(md).queryByRole("link", { name: "the config" })).toBeNull()

    fireEvent.click(within(panel()!).getByRole("button", { name: "Source" }))
    expect(panel()!.querySelector("[data-markdown-preview]")).toBeNull()
    const source = panel()!.querySelector<HTMLElement>("[data-code-preview]")!
    expect(source.dataset.language).toBe("markdown")
    expect(source.textContent).toContain("# Thumbnailer migration notes")
    expect(source.textContent).toContain("<script>window.circusMarkdownScript = true</script>")
  })

  it("shows an image only through a blob: URL, revoked when it goes, fitted or at its own size", async () => {
    const created: Blob[] = []
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      created.push(blob as Blob)
      return `blob:http://localhost/${created.length}`
    })
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    await renderPanel()
    await openRef("screenshot 2026-11-30.png")
    const img = panel()!.querySelector<HTMLImageElement>("[data-image-preview] img")!
    expect(img.getAttribute("src")).toBe("blob:http://localhost/1")
    expect(created[0]!.type).toBe("image/png")
    expect(img.alt).toBe("screenshot 2026-11-30.png")
    expect(img.className).toContain("object-contain")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Actual size" }))
    expect(img.className).toContain("max-w-none")
    expect(within(panel()!).getByRole("button", { name: "Fit" }).getAttribute("aria-pressed")).toBe("true")

    fireEvent.click(within(panel()!).getByRole("button", { name: "Close" }))
    await advance(0)
    expect(revoke).toHaveBeenCalledWith("blob:http://localhost/1")
  })

  it("shows an SVG only as an image: its markup never enters the page and nothing of it runs", async () => {
    const created: Blob[] = []
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      created.push(blob as Blob)
      return `blob:http://localhost/${created.length}`
    })
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    await renderPanel()
    await openRef("logo.svg")
    const img = panel()!.querySelector<HTMLImageElement>("[data-image-preview] img")!
    expect(img.getAttribute("src")).toBe("blob:http://localhost/1")
    expect(created[0]!.type).toBe("image/svg+xml")
    await advance(100)
    // Not one element of the sample is in the page: every svg is an icon of the app's.
    expect(document.querySelector("#circus-svg-sample, foreignObject, script")).toBeNull()
    const svgs = Array.from(document.querySelectorAll("svg"))
    expect(svgs.every((svg) => (svg.getAttribute("class") ?? "").includes("lucide"))).toBe(true)
    expect(panel()!.querySelector("[data-image-preview]")!.querySelector("svg")).toBeNull()
    expect(document.querySelector("object, embed, iframe")).toBeNull()
    const flags = window as unknown as Record<string, unknown>
    expect([flags.circusSvgScript, flags.circusSvgOnload, flags.circusSvgForeign]).toEqual([undefined, undefined, undefined])
    await openRef("notes.md")
    expect(revoke).toHaveBeenCalledWith("blob:http://localhost/1")
  })

  it("shows what is known of a file without a preview, and Download", async () => {
    const { client } = await renderPanel()
    await openRef("quarterly-report.pdf")
    const none = panel()!.querySelector<HTMLElement>("[data-no-preview]")!
    expect(none.textContent).toContain("This file can't be previewed.")
    expect(none.textContent).toContain("2.4 MB")
    expect(within(none).getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
      client.library.downloadUrl({ itemId: "lib_report" }),
    )
  })

  it("lists a folder's files, each opening in the panel with a way back", async () => {
    const { client } = await renderPanel()
    await openRef("project-archive")
    expect(panel()!.querySelector("[data-folder-meta]")!.textContent).toContain("301 files")
    expect(within(panel()!).getByRole("link", { name: "Download project-archive.zip" }).getAttribute("href")).toBe(
      client.library.downloadUrl({ itemId: "lib_archive", zip: true }),
    )
    // Each step's control goes with it: focus stays in the panel.
    const docs = within(panel()!).getByRole("button", { name: /^docs/ })
    docs.focus()
    fireEvent.click(docs)
    await advance(50)
    expect(document.activeElement).toBe(panel())
    const guide = within(panel()!).getByRole("button", { name: /^guide-01\.md/ })
    guide.focus()
    fireEvent.click(guide)
    await advance(50)
    expect(document.activeElement).toBe(panel())
    expect(heading()).toBe("guide-01.md")
    expect(panel()!.querySelector("[data-panel-folder]")!.textContent).toBe("project-archive/docs")
    expect(panel()!.querySelector("[data-markdown-preview] h1")!.textContent).toBe("guide-01")
    within(panel()!).getByRole("button", { name: "Back" }).focus()
    fireEvent.click(within(panel()!).getByRole("button", { name: "Back" }))
    await advance(50)
    expect(document.activeElement).toBe(panel())
    expect(heading()).toBe("project-archive")
    expect(panel()!.querySelector("[data-panel-entry='docs/guide-01.md']")).not.toBeNull()
  })

  it("offers to try again when a folder file's directory can't be listed", async () => {
    let fail = true
    await renderPanel({
      wrapClient: (c) => ({
        ...c,
        library: {
          ...c.library,
          listFolderEntries: (req) =>
            fail && req.directory === "src/api"
              ? Promise.reject(new ApiError("unavailable", "Can't reach the server."))
              : c.library.listFolderEntries(req),
        },
      }),
    })
    await openRef("auth.ts")
    expect(panel()!.querySelector("[aria-busy]")).toBeNull()
    expect(panel()!.querySelector("[data-panel-message]")!.textContent).toContain("Couldn't load the preview")
    fail = false
    fireEvent.click(within(panel()!).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(panel()!.querySelector("[data-code-preview]")!.textContent).toContain("export function auth")
  })

  it("shows Markdown too long to render as its source, and says so", async () => {
    const long = `# Big\n\n${"Some **bold** text and a [link](https://example.com).\n".repeat(6000)}`
    expect(long.length).toBeGreaterThan(256 * 1024)
    const preview: LibraryService["preview"] = async () => ({ kind: "text", text: long, truncated: false })
    await renderPanel({ wrapClient: (c) => ({ ...c, library: { ...c.library, preview } }) })
    await openRef("notes.md")
    expect(panel()!.querySelector("[data-markdown-too-long]")!.textContent).toBe(
      "This Markdown is too long to render here, so its source is shown.",
    )
    expect(panel()!.querySelector("[data-markdown-preview]")).toBeNull()
    expect(within(panel()!).queryByRole("button", { name: "Preview" })).toBeNull()
    expect(panel()!.querySelector("[data-code-preview]")!.textContent).toContain("# Big")
  })

  it("says when a file is gone", async () => {
    await renderWithBackend(
      <RouterProvider
        router={createMemoryRouter([
          {
            path: "/",
            element: (
              <LibraryPanelLayout>
                <LibraryRefChip libraryRef={{ itemId: "lib_archive", path: "nope/gone.md", name: "gone.md" }} />
              </LibraryPanelLayout>
            ),
          },
        ])}
      />,
    )
    await advance(50)
    await act(async () => fireEvent.click(chip("gone.md")))
    await advance(50)
    expect(panel()!.querySelector("[data-panel-message]")!.textContent).toBe("This file or folder is no longer in the Library.")
    expect(within(panel()!).queryByRole("link", { name: /^Download/ })).toBeNull()
  })
})
