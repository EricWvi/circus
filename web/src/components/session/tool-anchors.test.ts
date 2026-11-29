// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"

import { restingPlace, rowsInView } from "./tool-anchors"

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ""
})

/** Lays each element out at the top and height its `data-at` gives ("top,height"); the view is 0–300. */
function layOut() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [top, height] = (this.getAttribute("data-at") ?? "0,0").split(",").map(Number)
    return { top, height, bottom: top + height } as DOMRect
  })
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList
  })
}

describe("rowsInView and restingPlace", () => {
  it("keep a view showing only thinking by the group it folds into", () => {
    layOut()
    document.body.innerHTML = `
      <div id="scroll" data-at="0,300"><div id="content">
        <p data-at="-200,100">text</p>
        <div data-thinking="r1" data-at="-80,500">thinking</div>
      </div></div>`
    const scroll = document.getElementById("scroll")!
    const content = document.getElementById("content")!
    const seen = rowsInView(scroll, content)
    expect(seen.map((row) => row.item)).toEqual(["r1"])
    // The turn ended: the thinking folded into a closed group with the call after it.
    content.innerHTML = `<p data-at="-200,100">text</p><div data-tool-group-items="r1 tool:1" data-at="-80,40"></div>`
    const place = restingPlace(seen, content)
    expect(place?.element).toBe(content.querySelector("[data-tool-group-items]"))
    expect(place?.top).toBe(0)
  })
})
