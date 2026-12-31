// The math plugin of the Markdown renderers, with the stylesheet its output
// needs: KaTeX writes each formula twice, as MathML and as HTML laid out by
// this stylesheet, which also hides the MathML from sight. Without it both
// show, the HTML one as a run of plain characters.
import "katex/dist/katex.min.css"

export { math } from "@streamdown/math"
