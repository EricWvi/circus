// The states panel's floating button and drawer.

import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  LayersIcon,
  LinkIcon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"
import { cn } from "cn"
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { clientMethods, FAULT_CODES, type FaultTarget } from "@/api/mock/faults"
import type { CircusClient } from "@/api/types"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import type { LanguagePreference } from "@/i18n/language"
import { copyText } from "@/lib/clipboard"
import type { Theme } from "@/settings/appearance"

import { ENTRIES, entryById } from "./entries"
import { categoryTitle, entryTitle, subStateTitle, tt as t } from "./i18n"
import { CATEGORIES, type Entry } from "./registry"
import { playStatus, scenarioUrl, subscribePlay, switchTo } from "./runner"
import { foundIn, searchEntries, type Found } from "./search"
import { panelState, SLOW_MS, subscribe, updatePanelState, updateSwitches, type Switches } from "./switches"

/** Whether the panel is hidden from automated browsers (`?states=show` shows it). */
const hidden = () => navigator.webdriver && !panelState().forceShow

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest("input, textarea, select, [contenteditable=true]") !== null)

/** The switches that make the mock misbehave, each as a line of the button's tooltip. */
function activeFaults(s: Switches): string[] {
  const lines: string[] = []
  if (s.slow !== 0) lines.push(`${t("slow")}: ${t(s.slow === "hang" ? "slowHang" : "slowDelay")}`)
  if (s.failTargets.length > 0) {
    lines.push(`${t("fail")}: ${t("failCount", { count: s.failTargets.length })}, ${s.failCode}`)
  }
  if (s.stream !== "off") lines.push(`${t("stream")}: ${t(s.stream === "down" ? "streamDown" : "streamFlaky")}`)
  if (s.clockSkewSeconds !== 0) lines.push(`${t("clockSkew")}: ${s.clockSkewSeconds}`)
  return lines
}

/** The drawer's width, which the page gives up while it is open. */
const DRAWER_WIDTH = 360

function usePanelState() {
  return useSyncExternalStore(subscribe, panelState)
}

export function Panel({ client, activePresets }: { client: CircusClient; activePresets: ReadonlySet<string> }) {
  // Re-render on language changes: the panel's text comes from the app's i18n.
  useTranslation()
  const state = usePanelState()
  const open = state.open
  const setOpen = (next: boolean) => updatePanelState({ open: next })
  const faults = activeFaults(state.switches)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "S" || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || hidden()) return
      e.preventDefault()
      updatePanelState({ open: !panelState().open })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  if (hidden()) return null
  return (
    <>
      {!open && (
        <Button
          variant="outline"
          size="sm"
          className="fixed right-4 bottom-4 z-[60] pointer-events-auto shadow-md"
          title={[t("open"), ...(faults.length > 0 ? [t("activeFaults"), ...faults] : [])].join("\n")}
          onClick={() => setOpen(true)}
        >
          <LayersIcon />
          {t("button")}
          {faults.length > 0 && (
            <span aria-hidden className="absolute -top-1 -right-1 size-2.5 rounded-full bg-destructive ring-2 ring-background" />
          )}
        </Button>
      )}
      {open && <Drawer client={client} activePresets={activePresets} onClose={() => setOpen(false)} />}
    </>
  )
}

function Drawer({
  client,
  activePresets,
  onClose,
}: {
  client: CircusClient
  activePresets: ReadonlySet<string>
  onClose: () => void
}) {
  const state = usePanelState()
  const [query, setQuery] = useState("")
  const current = state.current
  const currentEntry = current ? entryById(current.entry) : undefined
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(current ? [current.entry] : []))
  const currentRow = useRef<HTMLDivElement>(null)

  useEffect(() => {
    currentRow.current?.scrollIntoView({ block: "center" })
  }, [])

  // The page sits beside the drawer, unless that would leave it too narrow.
  // Beside it, the body is what the app's own layers (sheets, dialogs,
  // floating notices: `position: fixed`) are placed in, so they stay inside
  // the page's area rather than under the drawer. The panel itself is
  // mounted outside the body (see mountPanel), so it stays on the window.
  useEffect(() => {
    const root = document.documentElement
    const { body } = document
    const reserve = () => {
      const on = window.innerWidth >= DRAWER_WIDTH * 2
      root.style.paddingRight = on ? `${DRAWER_WIDTH}px` : ""
      body.style.contain = on ? "layout" : ""
      body.style.minHeight = on ? "100dvh" : ""
    }
    reserve()
    window.addEventListener("resize", reserve)
    return () => {
      window.removeEventListener("resize", reserve)
      root.style.paddingRight = ""
      body.style.contain = ""
      body.style.minHeight = ""
    }
  }, [])

  const matches = useMemo(() => searchEntries(ENTRIES, query), [query])
  const searching = query.trim() !== ""

  return (
    <aside
      style={{ width: DRAWER_WIDTH }}
      role="complementary"
      aria-label={t("title")}
      className="fixed inset-y-0 right-0 z-[60] flex max-w-full flex-col border-l bg-background text-foreground shadow-xl pointer-events-auto"
    >
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <LayersIcon className="size-4 text-muted-foreground" />
        <h2 className="flex-1 text-sm font-medium">{t("title")}</h2>
        <Button variant="ghost" size="icon-sm" aria-label={t("close")} onClick={onClose}>
          <XIcon />
        </Button>
      </div>
      <div className="relative border-b px-3 py-2">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          placeholder={t("search")}
          aria-label={t("search")}
          className="pl-7"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!searching && <SwitchesSection client={client} />}
        {CATEGORIES.map((category) => {
          const entries = ENTRIES.filter((e) => e.category === category.id && (!searching || matches.has(e.id)))
          if (entries.length === 0) return null
          return (
            <section key={category.id} className="border-b py-2 pr-2 pl-1">
              <h3 className="flex items-baseline justify-between px-2 pb-1 text-xs font-medium text-muted-foreground">
                <span>{categoryTitle(category.id)}</span>
                <span className="tabular-nums">{t("entries", { count: entries.length })}</span>
              </h3>
              {entries.map((entry) => {
                const isCurrent = current?.entry === entry.id
                return (
                  <EntryRow
                    key={entry.id}
                    ref={isCurrent ? currentRow : undefined}
                    entry={entry}
                    current={isCurrent ? current.variant : undefined}
                    expanded={expanded.has(entry.id) || (searching && matches.get(entry.id) !== "title")}
                    only={searching ? foundIn(matches.get(entry.id)) : undefined}
                    onExpand={(on) =>
                      setExpanded((prev) => {
                        const next = new Set(prev)
                        if (on) next.add(entry.id)
                        else next.delete(entry.id)
                        return next
                      })
                    }
                    onSwitch={(subState) => switchTo(entry, subState, activePresets)}
                  />
                )
              })}
            </section>
          )
        })}
        {searching && matches.size === 0 && <p className="px-4 py-6 text-sm text-muted-foreground">{t("noResults")}</p>}
      </div>
      <Footer entry={currentEntry} subState={current?.variant ?? null} activePresets={activePresets} />
    </aside>
  )
}

function EntryRow({
  ref,
  entry,
  current,
  expanded,
  only,
  onExpand,
  onSwitch,
}: {
  ref?: React.Ref<HTMLDivElement>
  entry: Entry
  /** The current sub-state (null for the entry itself) when this entry is current. */
  current: string | null | undefined
  expanded: boolean
  /** What a search found inside it: only these sub-states (not the base) and these keys show. */
  only?: Found
  onExpand: (on: boolean) => void
  onSwitch: (subState: string | null) => void
}) {
  const title = entryTitle(entry)
  const isCurrent = current !== undefined
  return (
    <div ref={ref} className={cn("rounded-md", isCurrent && "bg-accent/60")}>
      <div className="group/play relative flex items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t(expanded ? "collapse" : "expand", { name: title })}
          aria-expanded={expanded}
          onClick={() => onExpand(!expanded)}
        >
          <ChevronRightIcon className={cn("transition-transform", expanded && "rotate-90")} />
        </Button>
        <button
          type="button"
          aria-current={isCurrent ? "true" : undefined}
          onClick={() => onSwitch(null)}
          className={cn(
            "flex min-w-0 flex-1 items-baseline gap-2 rounded-md px-1.5 py-1 text-left text-sm group-hover/play:bg-muted",
            isCurrent && "font-medium",
          )}
        >
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{entry.id}</span>
        </button>
        {/* Left of the id, over the end of the title's room: the id stays readable. Its width is its length in its own font. */}
        <CopyId
          id={entry.id}
          className="top-1/2 -translate-y-1/2 bg-muted font-mono text-[11px] text-muted-foreground hover:text-foreground"
          style={{ right: `calc(${entry.id.length}ch + 0.875rem)` }}
        />
      </div>
      {expanded && (
        <div className="flex flex-col gap-1.5 pr-2 pb-2 pl-7 text-xs">
          {entry.subStates && entry.subStates.length > 0 && (!only || only.subStates.size > 0) && (
            <div className="flex flex-wrap gap-1" role="group" aria-label={t("subStates")}>
              {!only && (
                <Chip id={entry.id} active={current === null} onClick={() => onSwitch(null)}>
                  {t("base")}
                </Chip>
              )}
              {entry.subStates
                .filter((s) => !only || only.subStates.has(s.id))
                .map((s) => (
                  <Chip key={s.id} id={`${entry.id}/${s.id}`} active={current === s.id} onClick={() => onSwitch(s.id)}>
                    {subStateTitle(entry, s.id)}
                  </Chip>
                ))}
            </div>
          )}
          {only && only.keys.length > 0 && (
            <ul className="flex flex-col gap-0.5 font-mono text-[11px] break-all text-muted-foreground" aria-label={t("keys")}>
              {only.keys.map((k) => (
                <li key={k}>{k}</li>
              ))}
            </ul>
          )}
          {!only && entry.keys.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground">
                {t("keys")} ({entry.keys.length})
              </summary>
              <ul className="mt-1 flex flex-col gap-0.5 font-mono text-[11px] break-all text-muted-foreground">
                {entry.keys.map((k) => (
                  <li key={k}>{k}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </div>
  )
}

/** A sub-state's chip; pointed at, it shows `id` (`entry/sub-state`, which the search box takes too) and the button that copies it. */
function Chip({ id, active, onClick, children }: { id: string; active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    // The wrapper is the chip's own box: the copy button lies over its end.
    <span className="group/play relative inline-flex max-w-full">
      <button
        type="button"
        title={id}
        aria-pressed={active}
        onClick={onClick}
        className={cn(
          // A long title wraps into lines of about the same length.
          "rounded-full border px-2 py-0.5 text-[11px] leading-4 text-balance transition-colors",
          active ? "border-primary bg-primary text-primary-foreground" : "border-border group-hover/play:bg-muted",
        )}
      >
        {children}
      </button>
      {/* On the chip's corner, where it covers none of the title, in the chip's own colour and outline: a part of the chip. */}
      <CopyId
        id={id}
        className={cn(
          "-top-1.5 -right-1.5 z-10 size-4.5 rounded-full border",
          active
            ? "border-primary bg-primary text-primary-foreground/70 hover:text-primary-foreground"
            : "border-border bg-muted text-muted-foreground hover:text-foreground",
        )}
      />
    </span>
  )
}

/**
 * Copies a play's full id (`entry`, or `entry/sub-state`). It shows only
 * while its play is pointed at (or it has the keyboard's focus), laid over
 * the play so that it takes no room of its own, on the colour the play has
 * while pointed at (given by the caller): no box of its own.
 */
function CopyId({ id, className, style }: { id: string; className?: string; style?: React.CSSProperties }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <button
      type="button"
      aria-label={t(copied ? "copiedId" : "copyId", { id })}
      title={t(copied ? "copiedId" : "copyId", { id })}
      onClick={() => void copyText(id).then((done) => setCopied(done))}
      style={style}
      className={cn(
        "absolute flex size-4 items-center justify-center rounded [&_svg]:size-3",
        "opacity-0 focus-visible:opacity-100 can-hover:group-hover/play:opacity-100",
        copied && "opacity-100",
        className,
      )}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  )
}

/** A row of mutually exclusive choices. */
function Choice<T extends string | number | boolean | null>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div role="radiogroup" aria-label={label} className="flex rounded-md border p-0.5">
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={o.value === value}
            onClick={() => onChange(o.value)}
            className={cn(
              "rounded px-1.5 py-0.5 text-[11px] leading-4 transition-colors",
              o.value === value ? "bg-secondary font-medium text-secondary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/** Switches that only apply when the page loads replay the current scenario (or reload). */
function replayAfter(change: Partial<Switches>) {
  updateSwitches(change)
  const current = panelState().current
  const entry = current ? entryById(current.entry) : undefined
  if (entry) window.location.assign(scenarioUrl(entry, current!.variant, { keep: panelState().switches.keep }))
  else window.location.reload()
}

function SwitchesSection({ client }: { client: CircusClient }) {
  const { switches } = usePanelState()
  const [skew, setSkew] = useState(String(switches.clockSkewSeconds))

  return (
    <section className="flex flex-col gap-2 border-b px-3 py-3">
      <h3 className="text-xs font-medium text-muted-foreground">{t("switches")}</h3>
      {/* For this tab only, over the signed-in user's settings (see index.tsx). */}
      <Choice<Theme | null>
        label={t("theme")}
        value={switches.theme}
        options={[
          { value: null, label: t("themeUser") },
          { value: "light", label: t("themeLight") },
          { value: "dark", label: t("themeDark") },
          { value: "system", label: t("themeSystem") },
        ]}
        onChange={(theme) => updateSwitches({ theme })}
      />
      <Choice<LanguagePreference | null>
        label={t("language")}
        value={switches.language}
        options={[
          { value: null, label: t("languageUser") },
          { value: "en", label: t("languageEn") },
          { value: "zh-CN", label: t("languageZh") },
          { value: "system", label: t("languageSystem") },
        ]}
        onChange={(language) => updateSwitches({ language })}
      />
      <Choice<Switches["slow"]>
        label={t("slow")}
        value={switches.slow}
        options={[
          { value: 0, label: t("slowOff") },
          { value: SLOW_MS, label: t("slowDelay") },
          { value: "hang", label: t("slowHang") },
        ]}
        onChange={(slow) => updateSwitches({ slow })}
      />
      <FailPicker client={client} switches={switches} />
      <Choice<Switches["stream"]>
        label={t("stream")}
        value={switches.stream}
        options={[
          { value: "off", label: t("streamOff") },
          { value: "flaky", label: t("streamFlaky") },
          { value: "down", label: t("streamDown") },
        ]}
        onChange={(stream) => replayAfter({ stream })}
      />
      <Choice<boolean | null>
        label={t("developerMode")}
        value={switches.developerMode}
        options={[
          { value: null, label: t("developerAsStored") },
          { value: true, label: t("developerOn") },
          { value: false, label: t("developerOff") },
        ]}
        onChange={(developerMode) => replayAfter({ developerMode })}
      />
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="circus-states-skew" className="text-xs text-muted-foreground" title={t("clockSkewHint")}>
          {t("clockSkew")}
        </label>
        <Input
          id="circus-states-skew"
          type="number"
          value={skew}
          title={t("clockSkewHint")}
          onChange={(e) => setSkew(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur()
          }}
          onBlur={() => {
            const seconds = Math.round(Number(skew))
            if (!Number.isFinite(seconds)) return setSkew(String(switches.clockSkewSeconds))
            if (seconds !== switches.clockSkewSeconds) replayAfter({ clockSkewSeconds: seconds })
          }}
          className="h-6 w-24 text-right text-xs md:text-xs"
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor="circus-states-keyboard"
          className="text-xs text-muted-foreground"
          title={t("keyboardNavigationHint")}
        >
          {t("keyboardNavigation")}
        </label>
        <Switch
          id="circus-states-keyboard"
          size="sm"
          checked={switches.keyboardNavigation}
          onCheckedChange={(keyboardNavigation) => updateSwitches({ keyboardNavigation })}
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="circus-states-keep" className="text-xs text-muted-foreground" title={t("keepHint")}>
          {t("keep")}
        </label>
        <Switch
          id="circus-states-keep"
          size="sm"
          checked={switches.keep}
          onCheckedChange={(keep) => updateSwitches({ keep })}
        />
      </div>
    </section>
  )
}

const ALL_QUERIES: FaultTarget = "queries"
const ALL_MUTATIONS: FaultTarget = "mutations"

function FailPicker({ client, switches }: { client: CircusClient; switches: Switches }) {
  const methods = useMemo(() => clientMethods(client).sort(), [client])
  const [filter, setFilter] = useState("")
  const targets = new Set<string>(switches.failTargets)
  const toggle = (target: FaultTarget, on: boolean) => {
    const next = new Set(targets)
    if (on) next.add(target)
    else next.delete(target)
    updateSwitches({ failTargets: [...next] as FaultTarget[] })
  }
  const shown = methods.filter((m) => m.toLowerCase().includes(filter.trim().toLowerCase()))
  const option = (target: FaultTarget, label: string, mono = false) => (
    <label key={target} className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-muted">
      <Checkbox checked={targets.has(target)} onCheckedChange={(on) => toggle(target, on === true)} />
      <span className={cn("min-w-0 truncate", mono && "font-mono text-[11px]")}>{label}</span>
    </label>
  )
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">{t("fail")}</span>
      <div className="flex items-center gap-1">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="xs" className={cn(targets.size > 0 && "border-destructive text-destructive")}>
              {targets.size > 0 ? t("failCount", { count: targets.size }) : t("failNone")}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="z-[70] w-80 gap-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="circus-states-code" className="text-muted-foreground">
                {t("failCode")}
              </label>
              <select
                id="circus-states-code"
                value={switches.failCode}
                onChange={(e) => updateSwitches({ failCode: e.currentTarget.value as Switches["failCode"] })}
                className="h-6 rounded-md border bg-background px-1 font-mono text-[11px]"
              >
                {FAULT_CODES.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </div>
            {option(ALL_QUERIES, t("failQueries"))}
            {option(ALL_MUTATIONS, t("failMutations"))}
            <Input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.currentTarget.value)}
              placeholder={t("failFilter")}
              aria-label={t("failFilter")}
              className="h-7 text-xs md:text-xs"
            />
            <div className="flex max-h-64 flex-col overflow-y-auto">
              {shown.map((m) => option(m as FaultTarget, m, true))}
            </div>
          </PopoverContent>
        </Popover>
        {targets.size > 0 && (
          <Button variant="ghost" size="xs" onClick={() => updateSwitches({ failTargets: [] })}>
            {t("failClear")}
          </Button>
        )}
      </div>
    </div>
  )
}

function Footer({
  entry,
  subState,
  activePresets,
}: {
  entry: Entry | undefined
  subState: string | null
  activePresets: ReadonlySet<string>
}) {
  const status = useSyncExternalStore(subscribePlay, playStatus)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2_000)
    return () => clearTimeout(timer)
  }, [copied])

  return (
    <div className="flex flex-col gap-1.5 border-t px-3 py-2 text-xs">
      <div className="flex items-baseline gap-2">
        <span className="text-muted-foreground">{t("current")}</span>
        <span className="min-w-0 flex-1 truncate font-medium">
          {entry ? entryTitle(entry) : t("noCurrent")}
          {entry && subState && ` / ${subStateTitle(entry, subState)}`}
        </span>
      </div>
      {status.status === "running" && (
        <p className="truncate text-muted-foreground">{t("playRunning", { step: status.step })}</p>
      )}
      {status.status === "failed" && (
        <p role="alert" className="break-words text-destructive">
          {t("playFailed", { step: status.step })}
          <span className="block font-mono text-[11px]">{status.error}</span>
        </p>
      )}
      {status.status === "done" && status.entry !== null && (
        <p className="text-muted-foreground">{t("playDone")}</p>
      )}
      <div className="flex gap-1.5">
        <Button variant="outline" size="xs" disabled={!entry} onClick={() => entry && switchTo(entry, subState, activePresets)}>
          <RotateCcwIcon />
          {t("replay")}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={!entry}
          onClick={() => {
            if (!entry) return
            void navigator.clipboard.writeText(scenarioUrl(entry, subState).href).then(() => setCopied(true))
          }}
        >
          {copied ? <CheckIcon /> : <LinkIcon />}
          {t(copied ? "copied" : "copyLink")}
        </Button>
      </div>
    </div>
  )
}
