import { describe, expect, it } from "vitest"

import { attachmentPanelRef, messageAttachmentsOf, parseAttachmentRef } from "./attachment-refs"

describe("attachment reference URLs", () => {
  it("name an attachment, a file of a folder (each segment percent-decoded) and a version", () => {
    expect(parseAttachmentRef("circus://attachment/att_a")).toEqual({ attachmentId: "att_a" })
    expect(parseAttachmentRef("circus://attachment/att_a?v=2")).toEqual({ attachmentId: "att_a", version: 2 })
    expect(parseAttachmentRef("circus://attachment/att_a/dir/a%20b%28x%29.txt")).toEqual({
      attachmentId: "att_a",
      path: "dir/a b(x).txt",
    })
    expect(parseAttachmentRef("circus://attachment/att_a/%E5%9B%BE/x.txt?v=12")).toEqual({
      attachmentId: "att_a",
      path: "图/x.txt",
      version: 12,
    })
    expect(parseAttachmentRef("CIRCUS://Attachment/att_a")).toEqual({ attachmentId: "att_a" })
  })

  it("refuse what isn't one", () => {
    for (const href of [
      "circus://attachment/",
      "circus://attachment/?v=1",
      "circus://attachment/att_a//b",
      "circus://attachment/att_a/../b",
      "circus://attachment/att_a/./b",
      "circus://attachment/att_a/%E0%A4%A",
      "circus://attachment/att_a/a%2Fb",
      "circus://attachment/att_a?v=0",
      "circus://attachment/att_a?v=-1",
      "circus://attachment/att_a?v=1.5",
      "circus://attachment/att_a?v=1&x=2",
      "circus://attachment/att_a?x=1",
      "circus://attachment/att_a?v=1?v=2",
      "circus://attachment/att_a#top",
      "circus://library/lib_a",
      "https://example.com/circus://attachment/att_a",
      null,
    ]) {
      expect({ href, parsed: parseAttachmentRef(href) }).toEqual({ href, parsed: null })
    }
  })

  it("open in the panel as a reference of the session, with its version", () => {
    expect(attachmentPanelRef("s1", { attachmentId: "att_a", path: "x.md", version: 3 }, "x.md")).toEqual({
      itemId: "att_a",
      name: "x.md",
      sessionId: "s1",
      path: "x.md",
      version: 3,
    })
    expect(attachmentPanelRef("s1", { attachmentId: "att_a" }, "a")).toEqual({ itemId: "att_a", name: "a", sessionId: "s1" })
  })
})

describe("a message's attachments", () => {
  it("read from its event's JSON, skipping what isn't one", () => {
    expect(
      messageAttachmentsOf([
        { id: "att_a", name: "photo.png", kind: "file", source: "user", version: 1, size_bytes: 10240, file_count: 1 },
        { id: "att_b", name: "fixtures", kind: "folder", source: "model", version: 3, size_bytes: 99, file_count: 4 },
        { name: "no id" },
        "att_c",
      ]),
    ).toEqual([
      { attachmentId: "att_a", name: "photo.png", kind: "file", source: "user", version: 1, sizeBytes: 10240, fileCount: 1 },
      { attachmentId: "att_b", name: "fixtures", kind: "folder", source: "model", version: 3, sizeBytes: 99, fileCount: 4 },
    ])
    expect(messageAttachmentsOf(undefined)).toEqual([])
  })
})
