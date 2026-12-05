import { describe, expect, it } from "vitest"

import { toolResultContent, workingDirectoryChange } from "./tool-result"

const image = (mediaType: string, data = "iVBORw0KGgo=") => ({ type: "image", source: { type: "base64", media_type: mediaType, data } })

describe("toolResultContent", () => {
  it("takes a string result (a native tool's, any error) as it is", () => {
    expect(toolResultContent("a\nb\n")).toEqual({ text: "a\nb\n", images: [], environmentUpdate: "" })
  })

  it("joins the text blocks of an MCP result as the output", () => {
    const content = [{ type: "text", text: "     1\tpackage main" }, { type: "text", text: "     2\t" }]
    expect(toolResultContent(content)).toEqual({ text: "     1\tpackage main\n     2\t", images: [], environmentUpdate: "" })
  })

  it("keeps the environment update after a cd out of the output", () => {
    const content = [
      { type: "text", text: "README.md\nimport.go" },
      { type: "text", text: "# Environment update\n - Primary working directory: /Users/e/src/x/tools (was /Users/e/src/x)" },
    ]
    expect(toolResultContent(content)).toEqual({
      text: "README.md\nimport.go",
      images: [],
      environmentUpdate: "- Primary working directory: /Users/e/src/x/tools (was /Users/e/src/x)",
    })
  })

  it("takes the images, and leaves out the note naming where the worker saved one", () => {
    const content = [
      image("image/png", "AAAA"),
      { type: "text", text: "[Image: source: /home/circus/.claude/projects/p/s/tool-results/mcp-device-blob-1.png, original 4000x3000, displayed at 2000x1500. Multiply coordinates by 2.00 to map to original image.]" },
    ]
    expect(toolResultContent(content)).toEqual({ text: "", images: [{ mediaType: "image/png", data: "AAAA" }], environmentUpdate: "" })
  })

  it("draws only the raster types the API sends, never an SVG or a URL source", () => {
    const content = [
      image("image/jpeg"),
      image("image/gif"),
      image("image/webp"),
      image("image/svg+xml"),
      image("image/png", ""),
      { type: "image", source: { type: "url", url: "https://example.com/x.png" } },
    ]
    expect(toolResultContent(content).images.map((i) => i.mediaType)).toEqual(["image/jpeg", "image/gif", "image/webp"])
  })

  it("keeps the worker's note of an image too large for the event in the image's place", () => {
    const content = [
      image("image/png", "AAAA"),
      { type: "circus_image_omitted", media_type: "image/jpeg", bytes: 511533 },
      { type: "circus_image_omitted", media_type: "image/png", bytes: "many" },
    ]
    expect(toolResultContent(content).images).toEqual([
      { mediaType: "image/png", data: "AAAA" },
      { mediaType: "image/jpeg", omittedBytes: 511533 },
      { mediaType: "image/png", omittedBytes: 0 },
    ])
  })

  it("reads nothing from content that isn't a string or blocks", () => {
    expect(toolResultContent(undefined)).toEqual({ text: "", images: [], environmentUpdate: "" })
    expect(toolResultContent([null, 3, { type: "tool_reference" }])).toEqual({ text: "", images: [], environmentUpdate: "" })
  })
})

describe("workingDirectoryChange", () => {
  it("reads the new and the previous working directory", () => {
    expect(workingDirectoryChange("- Primary working directory: /a/b c (was /a)")).toEqual({ path: "/a/b c", previous: "/a" })
  })

  it("is null for an update that names no working directory", () => {
    expect(workingDirectoryChange("- Shell: zsh")).toBeNull()
  })
})
