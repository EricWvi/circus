// The full view's floating composer: over any tab but the conversation's,
// the user talks to the agent without leaving the tab (see
// docs/design/full-view.md). Three forms, the session's and not a tab's:
//
// - one line at the bottom centre: the editor and send (Stop while a
//   turn runs). Pointed at, or with keyboard focus on its controls, a row
//   grows above it: the session's title and "–", which puts it away;
// - the card, while its editor has focus: that row on top, the whole
//   conversation in the middle, the line at the bottom where it was.
//   Escape, or a press or focus outside, folds it back to one line;
// - put away, a round button in the page's corner, with the session's mark;
//   pressing it opens the card with the caret in the editor.
//
// Whether it is put away is kept with the panel (`composerAway`); the card
// is only the editor having focus, so it is never kept. The text, the
// draft and the attachments are the page composer's (`SharedComposer`).

import * as DismissableLayer from "@radix-ui/react-dismissable-layer"
import { MessageSquareIcon, MinusIcon } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import type { AgentKind, MessageAttachment } from "@/api/types"
import { PromptInput, PromptInputSubmit } from "@/components/ai-elements/prompt-input"
import { DisabledReason } from "@/components/disabled-reason"
import { CodePathsProvider } from "@/components/files/code-paths"
import { useTabPanel } from "@/components/library/tab-panel-context"
import { AttentionMark } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { InputGroupAddon } from "@/components/ui/input-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { agentName } from "@/lib/agent-name"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import type { SessionAttention } from "@/lib/session-state"
import { cn } from "@/lib/utils"

import { AttachmentList, DropHint } from "./composer-attachments"
import { composerSubmit, useComposerField, useSharedComposer } from "./composer-context"
import { ComposerTextarea } from "./composer-shared"
import { TextPathLinks } from "./text-path-links"

/**
 * Another layer over the page (a dialog, a menu, a popover, a tooltip, the
 * enlarged code): presses and focus there don't fold the card, which may
 * have opened it.
 */
const LAYER = "[data-radix-popper-content-wrapper], [role=dialog], [role=alertdialog], [role=menu], [role=tooltip]"
const inLayer = (target: EventTarget | null) => target instanceof Element && target.closest(LAYER) !== null
const layerOpen = () => document.querySelector(LAYER) !== null

/** Where focus goes back to when the card folds: what had it before, or the selected tab's content. */
function focusBack(card: HTMLElement | null, before: HTMLElement | null) {
  if (before?.isConnected && !card?.contains(before)) {
    before.focus({ preventScroll: true })
    return
  }
  const content = card?.closest("[data-tab-panel]")?.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")
  content?.focus({ preventScroll: true })
}

export function FloatingComposer({
  agent,
  title,
  attention,
  busy,
  sendDisabledReason,
  attachDisabledReason,
  onSend,
  onStop,
  error,
  conversation,
  expands = true,
  placeholder,
}: {
  agent: AgentKind
  /** The session's title, in the row over the line. */
  title: string
  /** What the corner button marks. */
  attention: SessionAttention | null
  /** A turn runs: the send button stops it. */
  busy: boolean
  /** Why nothing can be sent or stopped now (disconnected); typing still works. */
  sendDisabledReason: string | null
  /** Why no file can be attached now. */
  attachDisabledReason: string | null
  onSend: (text: string, attachments: MessageAttachment[]) => void
  onStop: () => void
  /** The last action's failure (a Stop, an approval, an answer), over the line; nothing when none. */
  error: ReactNode
  /** The session's conversation, as the page renders it: the card's middle. */
  conversation?: ReactNode
  /**
   * Focus in the editor opens the card. Not on the new session page, which
   * has no conversation yet: its composer stays one line until the first
   * message is sent (the session's page then opens the card, see `requestCard`).
   */
  expands?: boolean
  /** What the empty editor says; the session page's composer's words by default. */
  placeholder?: string
}) {
  const { t } = useTranslation()
  const panel = useTabPanel()
  const shared = useSharedComposer()
  // Open at first when the page asked for it (see `requestCard`).
  const [expanded, setExpanded] = useState(() => expands && (panel?.cardRequested() ?? false))
  // The card has been open once: its conversation stays mounted from then on, unseen while the
  // card is folded or put away, so opening it again shows it as it was instead of rendering it anew.
  const [opened, setOpened] = useState(false)
  if (expanded && !opened) setOpened(true)
  // The conversation's box as it last was in the open card: kept while unseen, so its scroller
  // keeps its size and so its place.
  const [keptHeight, setKeptHeight] = useState(0)
  const conversationArea = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const area = conversationArea.current
    if (!expanded || !area) return
    const note = () => {
      const height = area.getBoundingClientRect().height
      if (height > 0) setKeptHeight(height)
    }
    note()
    const observer = new ResizeObserver(note)
    observer.observe(area)
    return () => observer.disconnect()
  }, [expanded])
  const [pointed, setPointed] = useState(false)
  const card = useRef<HTMLElement>(null)
  const corner = useRef<HTMLButtonElement>(null)
  const conversationBox = useRef<HTMLDivElement>(null)
  // What had focus before the editor took it (a terminal keeps the keyboard until then).
  const before = useRef<HTMLElement | null>(null)
  // Set by the corner button: what had focus before it was pressed.
  const beforeCorner = useRef<HTMLElement | null>(null)
  // After a change of form, where focus goes once it is there.
  const focusNext = useRef<"field" | "corner" | null>(null)
  const away = panel?.composerAway === true
  const setAway = panel?.setComposerAway
  // The panel knows the card is open: its conversation is on screen (read marking).
  const setCardOpen = panel?.setCardOpen
  const cardOpen = expanded && !away
  useEffect(() => {
    setCardOpen?.(cardOpen)
    return () => setCardOpen?.(false)
  }, [setCardOpen, cardOpen])
  // What last had focus in the card, for focus to come back to when a layer
  // opened from it closes and leaves focus nowhere.
  const lastInside = useRef<HTMLElement | null>(null)
  const [layered, setLayered] = useState(false)
  useEffect(() => {
    if (!layered || !cardOpen) return
    const timer = window.setInterval(() => {
      const active = document.activeElement
      if (active && active !== document.body) {
        // Back in the card, or gone elsewhere (that folds it as focus outside does).
        if (card.current?.contains(active)) setLayered(false)
        else if (!inLayer(active)) {
          setLayered(false)
          setExpanded(false)
        }
        return
      }
      if (layerOpen()) return
      setLayered(false)
      const back = lastInside.current?.isConnected ? lastInside.current : card.current?.querySelector("textarea")
      back?.focus({ preventScroll: true })
    }, 100)
    return () => window.clearInterval(timer)
  }, [layered, cardOpen])
  const field = () => card.current?.querySelector("textarea") ?? null
  // The new session page's first message was sent from a floating composer: this
  // one, the session's, opens as the card with the caret in its editor, before
  // the first frame is drawn (the line the message was sent from grows into it).
  const openedAtMount = useRef(expanded)
  const clearCardRequest = panel?.clearCardRequest
  useLayoutEffect(() => {
    if (!openedAtMount.current) return
    openedAtMount.current = false
    clearCardRequest?.()
    card.current?.querySelector("textarea")?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
  }, [clearCardRequest])

  // Text put in the message from elsewhere goes here while it is shown,
  // and brings it back out of its corner first.
  const box = useRef<HTMLDivElement>(null)
  useComposerField(shared, box, () => {
    if (!away) return
    beforeCorner.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setAway?.(false)
    // The field isn't there yet for the insert's own focus: it takes focus once it is.
    focusNext.current = "field"
  })

  useEffect(() => {
    const next = focusNext.current
    if (next === "field") {
      const at = field()
      if (!at) return
      focusNext.current = null
      at.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
      // The caret after the text (a path put in goes at its end while put away).
      at.setSelectionRange(at.value.length, at.value.length)
    } else if (next === "corner" && corner.current) {
      focusNext.current = null
      corner.current.focus({ preventScroll: true })
    }
  })

  if (!panel || !shared || !setAway) return null
  const { files } = shared
  const attachBlocked = files?.sendBlocked ?? null
  const blocked = sendDisabledReason ?? (busy ? null : attachBlocked)
  const status = busy ? "streaming" : "ready"
  const handleSubmit = composerSubmit(shared, { pending: false, blocked, onSend })

  const fold = (giveBack: boolean) => {
    setExpanded(false)
    setPointed(false)
    setLayered(false)
    if (giveBack) focusBack(card.current, before.current)
    before.current = null
  }
  // A press or focus outside folds the card, but not one in a layer it opened.
  const outside = (event: Event) => {
    if (inLayer(event.target)) {
      setLayered(true)
      return
    }
    fold(false)
  }
  const putAway = () => {
    const inside = !!card.current?.contains(document.activeElement)
    setExpanded(false)
    // The section goes without a pointerleave: not pointed at when it comes back.
    setPointed(false)
    setLayered(false)
    before.current = null
    setAway(true)
    // Focus doesn't fall out of the page with the card: the button in its place takes it.
    if (inside) focusNext.current = "corner"
  }
  const takeOut = () => {
    const active = document.activeElement
    beforeCorner.current = active instanceof HTMLElement && active !== corner.current ? active : beforeCorner.current
    setAway(false)
    focusNext.current = "field"
  }

  const putAwayLabel = t("tabPanel.floating.putAway")
  return (
    <div className="pointer-events-none absolute inset-0 z-10" data-floating-composer={away ? "away" : expanded ? "card" : "line"}>
      {away && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              ref={corner}
              variant="outline"
              size="icon"
              aria-label={t("tabPanel.floating.open", { agent: agentName(agent) })}
              className="pointer-events-auto absolute right-4 bottom-4 size-11 rounded-full bg-background shadow-lg dark:bg-background"
              // A press keeps focus where it was (a terminal), to give it back there.
              onPointerDown={(e) => {
                if (e.pointerType === "mouse") e.preventDefault()
              }}
              onFocus={(e) => {
                if (e.relatedTarget instanceof HTMLElement) beforeCorner.current = e.relatedTarget
              }}
              onClick={takeOut}
              data-floating-corner
            >
              <MessageSquareIcon className="size-5" aria-hidden />
              {/* Over the button's corner, taking no room: nothing moves as it changes. Only while there
                  is something to mark: its patch would cut the button's border otherwise. */}
              {attention !== null && (
                <span className="absolute -top-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full bg-background" data-floating-mark>
                  <AttentionMark attention={attention} />
                </span>
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">{t("tabPanel.floating.open", { agent: agentName(agent) })}</TooltipContent>
        </Tooltip>
      )}
      {/* Put away, the box stays mounted, unseen and out of reach: its conversation is kept. */}
      <div className={cn("mx-auto flex h-full w-full max-w-3xl flex-col justify-end px-4 pb-4", away && "invisible")} inert={away}>
          <DismissableLayer.Root
            asChild
            // Only the card folds; the line lets every key and press go where it goes.
            onEscapeKeyDown={expanded ? () => fold(true) : undefined}
            onPointerDownOutside={expanded ? outside : undefined}
            onFocusOutside={expanded ? outside : undefined}
          >
            <section
              ref={card}
              aria-label={t("tabPanel.floating.label", { agent: agentName(agent) })}
              data-pointed={pointed || undefined}
              data-floating-card={away ? undefined : expanded ? "card" : "line"}
              className={cn(
                // The page's composer's box (its input group's border, corners, fill and focus ring), opaque
                // since it lies over a tab's content: in the dark theme the group's tint over the page's background.
                "group/floating pointer-events-auto flex min-h-0 flex-col overflow-hidden rounded-lg border border-input bg-background shadow-lg transition-colors",
                "dark:bg-[color-mix(in_oklab,var(--input)_30%,var(--background))]",
                "has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:focus-visible]:ring-3 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/50",
                // One size whatever the conversation holds; it grows upward, the line staying where it was.
                expanded && "h-[60%]",
              )}
              onPointerEnter={() => setPointed(true)}
              onPointerLeave={() => setPointed(false)}
              onFocus={(e) => {
                if (card.current?.contains(e.target)) lastInside.current = e.target
              }}
            >
              {/* The row over the line: pointed at, with keyboard focus on a control, and the card's top. */}
              <div
                className={cn(
                  "h-9 shrink-0 items-center gap-2 pr-1.5 pl-4 text-sm text-muted-foreground",
                  expanded ? "flex" : "hidden group-has-focus-visible/floating:flex group-data-pointed/floating:flex",
                )}
                data-floating-row
              >
                <span className="min-w-0 flex-1 truncate">{title}</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="text-muted-foreground hover:text-foreground"
                      aria-label={putAwayLabel}
                      onClick={putAway}
                      data-floating-put-away
                    >
                      <MinusIcon className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{putAwayLabel}</TooltipContent>
                </Tooltip>
              </div>
              {opened && (
                // The whole conversation, scrolled to its end and following it.
                // On the page's own fill, so the conversation's colours are the ones they are on the page;
                // the row above and the line below keep the composer's fill (the two differ in the dark theme only).
                // Folded or put away it takes no room and isn't drawn, at the size it had.
                <div
                  className={cn(expanded ? "flex min-h-0 flex-1 flex-col border-t bg-background" : "invisible h-0 overflow-hidden")}
                  inert={!expanded}
                  data-floating-conversation={expanded ? "" : "kept"}
                >
                  <div
                    ref={conversationArea}
                    className="relative flex min-h-0 flex-1 flex-col"
                    style={expanded || keptHeight === 0 ? undefined : { height: keptHeight }}
                  >
                    <TextPathLinks target={conversationBox} />
                    <CodePathsProvider>
                      <div ref={conversationBox} className="contents">
                        {conversation}
                      </div>
                    </CodePathsProvider>
                  </div>
                </div>
              )}
              {/* Over the line, inside the box: the line and its controls stay where they are. */}
              {error && (
                <div className={cn("shrink-0 px-3 py-1.5", expanded && "border-t")} data-floating-error>
                  {error}
                </div>
              )}
              <div
                ref={box}
                className={cn("relative shrink-0", expanded && !error && "border-t")}
                {...(files && attachDisabledReason === null ? files.dropTarget : {})}
                data-floating-line
              >
                {files && <AttachmentList files={files} />}
                <PromptInput
                  onSubmit={handleSubmit}
                  // The card draws the box; the group is only the line.
                  groupClassName="items-end rounded-none border-0 bg-transparent dark:bg-transparent has-[[data-slot=input-group-control]:focus-visible]:ring-0"
                >
                  <ComposerTextarea
                    shared={shared}
                    placeholder={placeholder ?? t("session.promptPlaceholder", { agent: agentName(agent) })}
                    disabledReason={null}
                    noFilesReason={attachDisabledReason}
                    className="max-h-40 min-h-0 py-2.5 pr-1 pl-4"
                    onFocus={(e) => {
                      if (expanded || !expands) return
                      const from = beforeCorner.current ?? (e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null)
                      beforeCorner.current = null
                      before.current = from && !card.current?.contains(from) ? from : null
                      setExpanded(true)
                    }}
                  />
                  <InputGroupAddon align="inline-end" className="pr-1.5 pb-2">
                    <DisabledReason reason={blocked}>
                      {/* Quieter and smaller than the page's: a filled block at the line's end pulled the box's weight down. */}
                      <PromptInputSubmit
                        variant="ghost"
                        size="icon-xs"
                        className={cn("hover:text-foreground", busy ? "text-foreground" : "text-muted-foreground")}
                        status={status}
                        onStop={onStop}
                        disabled={blocked !== null}
                      />
                    </DisabledReason>
                  </InputGroupAddon>
                </PromptInput>
                {files?.dragging && <DropHint />}
              </div>
            </section>
          </DismissableLayer.Root>
      </div>
    </div>
  )
}
