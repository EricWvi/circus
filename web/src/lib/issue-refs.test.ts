import { describe, expect, it } from "vitest"

import { issueRefSpans, tokenizeIssueRefs, withIssueRefs } from "./issue-refs"
import { tokenizeDecisionRefs } from "./ledger-refs"

/** The references found, as "#12". */
const refs = (text: string) => issueRefSpans(text).map((s) => `#${s.number}`)

describe("issue references", () => {
  it("splits text around references and keeps every character", () => {
    const tokens = tokenizeIssueRefs("See #12 and #3.")
    expect(tokens).toEqual([
      { kind: "text", text: "See " },
      { kind: "issue", text: "#12", number: 12 },
      { kind: "text", text: " and " },
      { kind: "issue", text: "#3", number: 3 },
      { kind: "text", text: "." },
    ])
    expect(tokens.map((t) => t.text).join("")).toBe("See #12 and #3.")
  })

  it("finds references after a space, an opening mark or the start", () => {
    expect(refs("#1 (#2) [#3], #4; #5: #6! #7? '#8' \"#9\" {#10} <#11>")).toEqual(
      ["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#8", "#9", "#10", "#11"],
    )
  })

  it("treats Chinese, Japanese and Korean characters as boundaries", () => {
    expect(refs("见#12的说明")).toEqual(["#12"])
    expect(refs("参见 #12，以及#13。")).toEqual(["#12", "#13"])
    expect(refs("（#4）、「#5」")).toEqual(["#4", "#5"])
  })

  it("leaves entities, words, paths and URL fragments alone", () => {
    expect(refs("&#12; &#x41; a&#6;b")).toEqual([])
    expect(refs("C#7 x#1 issue#2 palace#3 ##2 /#3 example.com/#4 a.b#5 -#6 _#7")).toEqual([])
    expect(refs("https://github.com/o/r/issues/5#issuecomment-12 https://x.example/#12")).toEqual([])
    expect(refs("#12a #12_ #12é #1.5")).toEqual(["#1"])
  })

  it("accepts only canonical numbers from 1", () => {
    expect(refs("#0 #012 #00 #1 #10000")).toEqual(["#1", "#10000"])
    expect(refs("#9007199254740991 #9007199254740992 #12345678901234567")).toEqual(["#9007199254740991"])
    expect(refs("# 12 #-1 #D12 #")).toEqual([])
  })

  it("lets decision references keep what they claim", () => {
    const text = "team #2#D5 and #3, D4#1"
    const names = ["team #2"]
    const tokens = withIssueRefs(text, tokenizeDecisionRefs(text, names))
    expect(tokens.map((t) => t.text).join("")).toBe(text)
    expect(tokens.filter((t) => t.kind !== "text").map((t) => t.text)).toEqual(["team #2#D5", "#3", "D4"])
  })

  it("reads the rendered characters around the text", () => {
    // "*C*#7" renders "C" before "#7"; "#7*x*" renders "x" after it.
    expect(issueRefSpans("#7", { before: "C" })).toEqual([])
    expect(issueRefSpans("#7", { after: "x" })).toEqual([])
    expect(issueRefSpans("#7 and #8", { before: "C", after: "x" })).toEqual([])
    expect(refs("#7")).toEqual(["#7"])
    expect(issueRefSpans("#7", { before: "(", after: ")" }).map((s) => s.number)).toEqual([7])
    expect(issueRefSpans("#7", { before: "见", after: "的" }).map((s) => s.number)).toEqual([7])
    expect(tokenizeIssueRefs("#7 and #8", { before: "C" }).filter((t) => t.kind === "issue").map((t) => t.text)).toEqual(["#8"])
  })
})
