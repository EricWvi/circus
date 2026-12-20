// What a scenario's `play` does once the app renders, located by role and
// visible text as the tests locate things (`@testing-library/dom`), never by
// hooks in the app's components. Each helper is a step: when one fails, the
// panel shows that step in red.

import { queryAllByLabelText, queryAllByRole, queryAllByText, type ByRoleMatcher } from "@testing-library/dom"

import { i18n } from "@/i18n/i18n"

import { unrecorded } from "./rendered"

export type Name = string | RegExp

export interface FindOptions {
  /** Look only inside this element. */
  within?: Element
  /** How long to wait for it, in milliseconds (default 10 s). */
  timeout?: number
  /** Which of several matches (default the first). */
  index?: number
}

export interface Play {
  /** The app's text for `key` in the current language, to name what to find. */
  t(key: string, options?: Record<string, unknown>): string
  /**
   * The app's text for `key` as a pattern: the placeholders given in
   * `values` are filled in, the others match anything. With `count`, the
   * plural form for it.
   */
  tp(key: string, values?: Record<string, unknown>, options?: { count?: number; exact?: boolean }): RegExp
  /** A pattern matching names that contain `text`. */
  part(text: string): RegExp
  /** Runs `run` as a step named `label`. */
  step<T>(label: string, run: () => Promise<T>): Promise<T>
  /** Waits for an element with this role (and accessible name). */
  find(role: ByRoleMatcher, name?: Name, options?: FindOptions): Promise<HTMLElement>
  /** Waits for an element whose own text is `text`. */
  findText(text: Name, options?: FindOptions): Promise<HTMLElement>
  /** Waits for the form field labeled `label` (password fields have no role). */
  field(label: Name, options?: FindOptions): Promise<HTMLElement>
  /** Whether such an element is there now. */
  has(role: ByRoleMatcher, name?: Name, options?: Omit<FindOptions, "timeout">): boolean
  /** Every such element there now. */
  all(role: ByRoleMatcher, name?: Name, options?: Omit<FindOptions, "timeout" | "index">): HTMLElement[]
  click(role: ByRoleMatcher, name?: Name, options?: FindOptions): Promise<HTMLElement>
  clickText(text: Name, options?: FindOptions): Promise<HTMLElement>
  /** Clicks an element found before. */
  clickOn(element: Element, label: string): Promise<void>
  /** Clicks every such element there now, in document order; returns how many. */
  clickAll(role: ByRoleMatcher, name?: Name, options?: Omit<FindOptions, "index">): Promise<number>
  /** Right-clicks it, opening its context menu. */
  rightClick(role: ByRoleMatcher, name?: Name, options?: FindOptions): Promise<HTMLElement>
  /** Moves the pointer over it (tooltips, hover cards). */
  hover(role: ByRoleMatcher, name?: Name, options?: FindOptions): Promise<HTMLElement>
  /** Moves the pointer over the element whose own text is `text` (a label's explanation). */
  hoverText(text: Name, options?: FindOptions): Promise<HTMLElement>
  /** Replaces the value of a text field. */
  type(role: ByRoleMatcher, name: Name | undefined, text: string, options?: FindOptions): Promise<HTMLElement>
  /** Replaces the value of a field found before. */
  fill(element: HTMLElement, text: string): Promise<void>
  /** Presses a key on the focused element (or `target`). */
  press(key: string, target?: Element): Promise<void>
  /** Hands `files` to a file input. */
  upload(input: HTMLInputElement, files: File[]): Promise<void>
  /** Types `message` into the session composer, sends it and waits until the turn ends. */
  send(message: string, options?: { timeout?: number }): Promise<void>
  /** Types `message` into the session composer and sends it, without waiting for the turn. */
  submit(message: string): Promise<void>
  /** Goes to `path` inside the app, as a link would. */
  navigate(path: string): Promise<void>
  /** Waits until `check` holds. */
  until(label: string, check: () => boolean, timeout?: number): Promise<void>
  wait(ms: number): Promise<void>
}

export type PlayFn = (play: Play) => Promise<void>

/**
 * The play of a sub-state that only shows its route, without its entry's
 * play: like a scenario without a play, it is done once the page has
 * loaded and shows one of its entry's keys.
 */
export const NO_PLAY: PlayFn = async () => {}

/** The step that failed and why. */
export class PlayError extends Error {
  constructor(
    readonly step: string,
    readonly cause: unknown,
  ) {
    super(`${step}: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
}

const DEFAULT_TIMEOUT = 10_000
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const describe = (name: Name | undefined) => (name === undefined ? "" : typeof name === "string" ? ` "${name}"` : ` ${name}`)

/** The play helpers, ignoring everything inside `exclude` (the panel itself). */
export function createPlay(exclude: () => Element | null, onStep: (label: string) => void): Play {
  const outside = (el: Element) => !exclude()?.contains(el)

  async function poll<T>(label: string, timeout: number, probe: () => T | null): Promise<T> {
    const deadline = Date.now() + timeout
    for (;;) {
      const found = probe()
      if (found !== null) return found
      if (Date.now() > deadline) throw new Error(`${label} not found within ${timeout / 1000} s`)
      await sleep(100)
    }
  }

  const byRole = (role: ByRoleMatcher, name: Name | undefined, o: FindOptions = {}) =>
    queryAllByRole((o.within ?? document.body) as HTMLElement, role, name === undefined ? {} : { name }).filter(outside)

  const byLabel = (label: Name, o: FindOptions = {}) =>
    queryAllByLabelText((o.within ?? document.body) as HTMLElement, label).filter(outside)

  const byText = (text: Name, o: FindOptions = {}) =>
    queryAllByText((o.within ?? document.body) as HTMLElement, text).filter(outside)

  async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
    onStep(label)
    try {
      return await run()
    } catch (error) {
      if (error instanceof PlayError) throw error
      throw new PlayError(label, error)
    }
  }

  const find = (role: ByRoleMatcher, name?: Name, o: FindOptions = {}) =>
    poll(`${String(role)}${describe(name)}`, o.timeout ?? DEFAULT_TIMEOUT, () => byRole(role, name, o)[o.index ?? 0] ?? null)

  const findText = (text: Name, o: FindOptions = {}) =>
    poll(`text${describe(text)}`, o.timeout ?? DEFAULT_TIMEOUT, () => byText(text, o)[o.index ?? 0] ?? null)

  function pointer(el: Element, type: string) {
    const init = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: type.endsWith("down") ? 1 : 0 }
    el.dispatchEvent(
      type.startsWith("pointer")
        ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true })
        : new MouseEvent(type, init),
    )
  }

  async function clickElement(el: HTMLElement) {
    el.scrollIntoView({ block: "nearest" })
    for (const type of ["pointerover", "pointerenter", "mouseover", "pointerdown", "mousedown"]) pointer(el, type)
    el.focus({ preventScroll: true })
    for (const type of ["pointerup", "mouseup", "click"]) pointer(el, type)
    await sleep(150)
  }

  /** A right-click near the element's left, where a context menu opens. */
  async function rightClickElement(el: HTMLElement) {
    el.scrollIntoView({ block: "nearest" })
    const box = el.getBoundingClientRect()
    const at = { clientX: box.left + Math.min(box.width / 2, 160), clientY: box.top + box.height / 2 }
    const init = { bubbles: true, cancelable: true, composed: true, button: 2, ...at }
    el.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 2, pointerId: 1, pointerType: "mouse", isPrimary: true }))
    el.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 2 }))
    el.dispatchEvent(new MouseEvent("contextmenu", { ...init, buttons: 2 }))
    el.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }))
    el.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }))
    await sleep(200)
  }

  async function hoverElement(target: HTMLElement) {
    // A disabled control takes no pointer events; its reason's tooltip sits
    // on a wrapper, which gets the pointer instead.
    let el = target
    while ((el as HTMLButtonElement).disabled || getComputedStyle(el).pointerEvents === "none") {
      if (!el.parentElement) break
      el = el.parentElement
    }
    el.scrollIntoView({ block: "nearest" })
    // Leaving first: a tooltip opens once per entry of the pointer.
    for (const type of ["pointerout", "pointerleave", "mouseout", "mouseleave"]) pointer(el, type)
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) pointer(el, type)
    await sleep(800)
  }

  function setValue(el: HTMLElement, text: string) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
      el.focus()
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, text)
      el.dispatchEvent(new Event("input", { bubbles: true }))
      el.dispatchEvent(new Event("change", { bubbles: true }))
      return
    }
    if (el.isContentEditable) {
      el.focus()
      document.execCommand("selectAll")
      document.execCommand("insertText", false, text)
      return
    }
    throw new Error("not a text field")
  }

  async function press(key: string, target?: Element) {
    const el = target ?? document.activeElement ?? document.body
    const init = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true }
    el.dispatchEvent(new KeyboardEvent("keydown", init))
    el.dispatchEvent(new KeyboardEvent("keyup", init))
    await sleep(150)
  }

  async function until(label: string, check: () => boolean, timeout = DEFAULT_TIMEOUT) {
    await poll(label, timeout, () => (check() ? true : null))
  }

  // Looking text up to find things is not rendering it: the coverage scan skips these keys.
  const t = (key: string, options?: Record<string, unknown>) =>
    unrecorded(() => i18n.t(key as never, options as never) as unknown as string)

  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

  function tp(key: string, values: Record<string, unknown> = {}, o: { count?: number; exact?: boolean } = {}): RegExp {
    const lng = i18n.language
    const plural = o.count === undefined ? "" : `_${new Intl.PluralRules(lng).select(o.count)}`
    const raw = [lng, "en"]
      .flatMap((l) => [`${key}${plural}`, `${key}_other`, key].map((k) => i18n.getResource(l, "translation", k) as unknown))
      .find((v): v is string => typeof v === "string")
    if (raw === undefined) throw new Error(`no text for ${key}`)
    const vars = { ...(o.count === undefined ? {} : { count: o.count }), ...values }
    const source = raw
      .split(/(\{\{\s*[\w.]+\s*\}\})/)
      .map((part) => {
        const m = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(part)
        if (!m) return escape(part.replace(/<\/?\w+>/g, ""))
        const v = vars[m[1]! as keyof typeof vars]
        return v === undefined ? ".*?" : escape(String(v))
      })
      .join("")
    return new RegExp(o.exact ? `^${source}$` : source)
  }

  const short = (text: string) => (text.length > 40 ? `${text.slice(0, 40)}…` : text)

  /** Fills the session composer (the form of the Send button) and sends. */
  async function submit(message: string) {
    const send = await find("button", t("session.send"))
    const box = send.closest("form")?.querySelector("textarea")
    if (!box) throw new Error("the composer has no text field")
    setValue(box, message)
    await sleep(100)
    await clickElement(send)
  }

  /** Whether a turn runs: the composer offers Stop instead of Send. */
  const running = () => byRole("button", t("session.stop")).length > 0

  return {
    t,
    tp,
    part: (text) => new RegExp(escape(text)),
    step,
    find: (role, name, o) => step(`find ${String(role)}${describe(name)}`, () => find(role, name, o)),
    findText: (text, o) => step(`find text${describe(text)}`, () => findText(text, o)),
    field: (label, o) =>
      step(`find field${describe(label)}`, () =>
        poll(`field${describe(label)}`, o?.timeout ?? DEFAULT_TIMEOUT, () => byLabel(label, o)[o?.index ?? 0] ?? null),
      ),
    has: (role, name, o) => byRole(role, name, o).length > (o?.index ?? 0),
    all: (role, name, o) => byRole(role, name, o),
    click: (role, name, o) =>
      step(`click ${String(role)}${describe(name)}`, async () => {
        const el = await find(role, name, o)
        await clickElement(el)
        return el
      }),
    clickText: (text, o) =>
      step(`click text${describe(text)}`, async () => {
        const el = await findText(text, o)
        await clickElement(el)
        return el
      }),
    clickOn: (el, label) => step(`click ${label}`, () => clickElement(el as HTMLElement)),
    clickAll: (role, name, o) =>
      step(`click every ${String(role)}${describe(name)}`, async () => {
        await find(role, name, o)
        const els = byRole(role, name, o)
        for (const el of els) await clickElement(el)
        return els.length
      }),
    rightClick: (role, name, o) =>
      step(`right-click ${String(role)}${describe(name)}`, async () => {
        const el = await find(role, name, o)
        await rightClickElement(el)
        return el
      }),
    hover: (role, name, o) =>
      step(`hover ${String(role)}${describe(name)}`, async () => {
        const el = await find(role, name, o)
        await hoverElement(el)
        return el
      }),
    hoverText: (text, o) =>
      step(`hover text${describe(text)}`, async () => {
        const el = await findText(text, o)
        await hoverElement(el)
        return el
      }),
    type: (role, name, text, o) =>
      step(`type "${text.length > 40 ? `${text.slice(0, 40)}…` : text}" into ${String(role)}${describe(name)}`, async () => {
        const el = await find(role, name, o)
        setValue(el, text)
        await sleep(100)
        return el
      }),
    fill: (el, text) =>
      step(`type "${text.length > 40 ? `${text.slice(0, 40)}…` : text}"`, async () => {
        setValue(el, text)
        await sleep(100)
      }),
    press: (key, target) => step(`press ${key}`, () => press(key, target)),
    upload: (input, files) =>
      step(`upload ${files.map((f) => f.name).join(", ")}`, async () => {
        const list = new DataTransfer()
        for (const file of files) list.items.add(file)
        input.files = list.files
        input.dispatchEvent(new Event("change", { bubbles: true }))
        await sleep(200)
      }),
    send: (message, o) =>
      step(`send "${short(message)}"`, async () => {
        await submit(message)
        // The turn starts, then ends: Stop shows and goes again.
        await until("the turn to start", running, 5_000).catch(() => {})
        await until("the turn to end", () => !running(), o?.timeout ?? 60_000)
      }),
    submit: (message) => step(`submit "${short(message)}"`, () => submit(message)),
    navigate: (path) =>
      step(`go to ${path}`, async () => {
        window.history.pushState(null, "", path)
        window.dispatchEvent(new PopStateEvent("popstate", { state: null }))
        await sleep(200)
      }),
    until: (label, check, timeout) => step(`wait for ${label}`, () => until(label, check, timeout)),
    wait: (ms) => step(`wait ${ms / 1000} s`, () => sleep(ms)),
  }
}
