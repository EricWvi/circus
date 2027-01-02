// A diff's two sides scrolling sideways together, without CodeMirror or
// React (so it can be tested with stand-ins for the boxes). The bar held
// at the bottom of what is in view reaches as far as the wider side
// scrolls; moving it moves both editors, each as far as its own text goes;
// an editor that scrolls by itself (the cursor, a match, a selection
// dragged past its edge, a finger) takes the bar along, and so the other;
// a wheel or a trackpad sideways over either side moves the bar.

/** A box that scrolls sideways. */
export interface SideScrollable {
  scrollLeft: number
  readonly scrollWidth: number
  readonly clientWidth: number
}

/** How far a box scrolls sideways at most. */
export const reachOf = (box: SideScrollable) => Math.max(0, box.scrollWidth - box.clientWidth)

export class SideScroll {
  constructor(
    private editors: () => readonly SideScrollable[] = () => [],
    private bar: () => SideScrollable | null = () => null,
  ) {}

  /** The boxes it moves: the editors, and the bar (once they are there). */
  attach(editors: () => readonly SideScrollable[], bar: () => SideScrollable | null) {
    this.editors = editors
    this.bar = bar
  }

  /** How far the widest side scrolls: the bar's reach. */
  reach() {
    return Math.max(0, ...this.editors().map(reachOf))
  }

  /** The bar moved: each editor goes where it is, as far as its text goes. */
  fromBar() {
    const bar = this.bar()
    if (bar) this.follow(bar.scrollLeft)
  }

  /**
   * An editor moved by itself: unless it is where the bar put it (an editor
   * whose text is shorter stops at its end), the bar and the other editor
   * go where it is.
   */
  fromEditor(editor: SideScrollable) {
    const bar = this.bar()
    if (!bar) return
    if (Math.abs(editor.scrollLeft - Math.min(bar.scrollLeft, reachOf(editor))) < 1) return
    bar.scrollLeft = editor.scrollLeft
    this.follow(editor.scrollLeft, editor)
  }

  /** A wheel or a trackpad sideways by `dx` pixels over either side. */
  wheel(dx: number) {
    const bar = this.bar()
    if (!bar || dx === 0) return
    bar.scrollLeft = Math.max(0, Math.min(reachOf(bar), bar.scrollLeft + dx))
    this.follow(bar.scrollLeft)
  }

  private follow(left: number, except?: SideScrollable) {
    for (const editor of this.editors()) {
      if (editor === except) continue
      const to = Math.min(left, reachOf(editor))
      if (Math.abs(editor.scrollLeft - to) >= 1) editor.scrollLeft = to
    }
  }
}
