import { ChevronDownIcon, PencilIcon } from "lucide-react"
import { memo, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { useCurrentUser, useUpdateSettings } from "@/api/hooks"
import { errorMessage } from "@/api/errors"
import { AUTO_ARCHIVE_DAYS } from "@/api/types"
import { checkDisplayName } from "@/api/validation"
import { CodeBlock } from "@/components/ai-elements/code-block"
import { isTheme, themeChoices } from "@/components/theme/theme-choices"
import { useTheme } from "@/components/theme/theme-context"
import { Button } from "@/components/ui/button"
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { FieldDescription } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { isPreference, languageNames, languagePreferences } from "@/i18n/language"
import { setLanguagePreference, useLanguagePreference } from "@/i18n/preference"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import {
  DEFAULT_CODE_FONT_STACK,
  MAX_CODE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  normalizeFamily,
  resetCodeFont,
  setCodeFontFamily,
  setCodeFontSize,
  useCodeFont,
} from "@/settings/code-font"
import {
  canListLocalFonts,
  canvasMeasure,
  cssFamily,
  isFontAvailable,
  isGenericFamily,
  listLocalFonts,
  type LocalFamily,
  type LocalFontsResult,
} from "@/settings/local-fonts"

/** Code for the preview; the Chinese comment shows how CJK falls through. */
export const PREVIEW_CODE = `// fetchToken retries three times. 令牌过期时重新获取。
func fetchToken(ctx context.Context) (Token, error) {
	for attempt := 1; attempt <= 3; attempt++ {
		if tok, err := refresh(ctx); err == nil {
			return tok, nil // 成功
		}
	}
	return Token{}, ErrExpired // 0O 1lI {} [] => !=
}`

/**
 * The user's settings: developer mode, kept on the server for the account,
 * then how the app looks, kept in this browser, then how sessions are kept
 * (auto-archive), on the server.
 */
export function SettingsPage() {
  const { t } = useTranslation()
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* No header bar: the page's title heads its content. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-10 px-4 py-8">
          <div className="flex items-center gap-2">
            {/* On a phone, the drawer's toggle stands before the title. */}
            <SidebarTrigger className="-ml-2 md:hidden" />
            <h1 className="min-w-0 truncate text-2xl font-semibold">{t("settings.title")}</h1>
          </div>
          <section aria-labelledby="settings-account" className="flex flex-col gap-6 pl-1">
            <h2 id="settings-account" className="text-lg font-semibold">
              {t("settings.account")}
            </h2>
            {/* Rows, each setting's control on the right, a line between them. */}
            <div className="flex flex-col divide-y">
              <DisplayNameField />
              <DeveloperModeField />
            </div>
          </section>
          <section aria-labelledby="settings-appearance" className="flex flex-col gap-6 pl-1">
            <h2 id="settings-appearance" className="text-lg font-semibold">
              {t("settings.appearance")}
            </h2>
            <div className="flex flex-col divide-y">
              <ThemeField />
              <LanguageField />
              <CodeFontField />
              <CodeFontSizeField />
            </div>
            <CodePreview />
          </section>
          <section aria-labelledby="settings-sessions" className="flex flex-col gap-6 pl-1">
            <h2 id="settings-sessions" className="text-lg font-semibold">
              {t("settings.sessions")}
            </h2>
            <div className="flex flex-col divide-y">
              <AutoArchiveField />
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}

/**
 * A setting chosen from a list, as a row: its name and description on the
 * left, the select on the right, its focus leaving no ring after pointer
 * use. `busy`: a change is being saved (a spinner by the name, the trigger
 * marked busy); `problem` goes under the row.
 */
function SettingSelect({
  id,
  label,
  description,
  value,
  onChange,
  busy = false,
  problem,
  children,
}: {
  id: string
  label: string
  description: ReactNode
  value: string
  onChange: (value: string) => void
  busy?: boolean
  problem?: ReactNode
  children: ReactNode
}) {
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const descriptionId = `${id}-description`
  return (
    <SettingRow
      title={<label htmlFor={id}>{label}</label>}
      description={description}
      descriptionId={descriptionId}
      busy={busy}
      problem={problem}
      control={
        <Select value={value} onValueChange={onChange} onOpenChange={onOpenChange}>
          <SelectTrigger
            id={id}
            ref={triggerRef}
            className="min-w-36 aria-busy:cursor-progress"
            aria-busy={busy || undefined}
            aria-describedby={descriptionId}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="end" onCloseAutoFocus={onCloseAutoFocus}>
            {children}
          </SelectContent>
        </Select>
      }
    />
  )
}

function ThemeField() {
  const { t } = useTranslation()
  const { theme, setTheme } = useTheme()
  return (
    <SettingSelect
      id="settings-theme"
      label={t("settings.theme")}
      description={t("settings.themeDescription")}
      value={theme}
      onChange={(value) => isTheme(value) && setTheme(value)}
    >
      {themeChoices.map(({ value, icon: Icon }) => (
        <SelectItem key={value} value={value}>
          <Icon />
          {t(`userMenu.themes.${value}`)}
        </SelectItem>
      ))}
    </SettingSelect>
  )
}

function LanguageField() {
  const { t } = useTranslation()
  const language = useLanguagePreference()
  return (
    <SettingSelect
      id="settings-language"
      label={t("settings.language")}
      description={t("settings.languageDescription")}
      value={language}
      onChange={(value) => isPreference(value) && setLanguagePreference(value)}
    >
      {languagePreferences.map((choice) => (
        // Language names are shown in their own language.
        <SelectItem key={choice} value={choice} lang={choice === "system" ? undefined : choice}>
          {choice === "system" ? t("userMenu.systemLanguage") : languageNames[choice]}
        </SelectItem>
      ))}
    </SettingSelect>
  )
}

/**
 * A setting as a row: its name and description on the left, its control
 * (and what it is set to) on the right; under it, a failure.
 */
function SettingRow({
  title,
  description,
  descriptionId,
  busy = false,
  control,
  problem,
}: {
  title: ReactNode
  description: ReactNode
  descriptionId: string
  busy?: boolean
  control: ReactNode
  problem?: ReactNode
}) {
  const { t } = useTranslation()
  return (
    // The first row sits under its heading like any other field.
    <div className="flex flex-col gap-2 py-4 first:pt-0">
      {/* Where the control has no room beside the text (a field being edited on a phone), it goes under it. */}
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2 sm:gap-x-16">
        <div className="flex max-w-xl min-w-48 flex-1 flex-col gap-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            {title}
            {busy && <Spinner className="size-3 text-muted-foreground" aria-label={t("common.saving")} />}
          </div>
          <p id={descriptionId} className="text-sm text-muted-foreground">
            {description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 max-sm:shrink">{control}</div>
      </div>
      {problem}
    </div>
  )
}

/**
 * The user's display name, shown on the right of its row with a pencil
 * that turns it into a field: Enter or Save keeps the trimmed name, Esc or
 * Cancel leaves it as it was.
 */
function DisplayNameField() {
  const { t } = useTranslation()
  const { user } = useCurrentUser()
  const change = useUpdateSettings()
  const saved = user?.displayName ?? ""
  // The draft while the user edits; null while the name is only shown.
  const [draft, setDraft] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const edit = useRef<HTMLButtonElement>(null)
  const editing = draft !== null
  const checked = checkDisplayName(draft ?? saved)
  const dirty = editing && (!checked.ok || checked.value !== saved)
  const stop = () => {
    setDraft(null)
    setProblem(null)
    // Back to the pencil once it is there again.
    queueMicrotask(() => edit.current?.focus({ preventScroll: true }))
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (change.isPending) return
    if (!dirty) return stop()
    if (!checked.ok) return setProblem(checked.problem)
    setProblem(null)
    change.mutate(
      { displayName: checked.value },
      {
        onSuccess: stop,
        onError: (error) => setProblem(errorMessage(error)),
      },
    )
  }
  const control = editing ? (
    <form onSubmit={submit} noValidate className="flex items-center gap-2 max-sm:w-full">
      <Input
        id="settings-display-name"
        name="name"
        autoComplete="name"
        autoFocus
        className="w-56 max-sm:w-auto max-sm:min-w-0 max-sm:flex-1"
        value={draft}
        aria-label={t("settings.displayName")}
        aria-invalid={problem !== null || undefined}
        aria-describedby="settings-display-name-description"
        onChange={(e) => {
          setDraft(e.target.value)
          setProblem(null)
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !change.isPending) {
            e.preventDefault()
            stop()
          }
        }}
      />
      <Button type="submit" variant="outline" disabled={change.isPending}>
        {t("common.save")}
      </Button>
      <Button type="button" variant="ghost" disabled={change.isPending} onClick={stop}>
        {t("common.cancel")}
      </Button>
    </form>
  ) : (
    <>
      <span className="max-w-60 truncate text-sm text-muted-foreground select-text" data-display-name>
        {saved}
      </span>
      <Button
        ref={edit}
        type="button"
        variant="ghost"
        size="icon-sm"
        className="text-muted-foreground"
        aria-label={t("settings.editDisplayName")}
        title={t("settings.editDisplayName")}
        onClick={() => setDraft(saved)}
      >
        <PencilIcon />
      </Button>
    </>
  )
  return (
    <SettingRow
      title={t("settings.displayName")}
      description={t("settings.displayNameDescription")}
      descriptionId="settings-display-name-description"
      busy={change.isPending}
      control={control}
      problem={
        problem !== null && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )
      }
    />
  )
}

/**
 * The user's developer mode, as the server keeps it. While a change is in
 * flight the switch shows the requested state and ignores further presses
 * (it stays enabled, only marked busy, so focus stays on it); then it
 * shows the user the server returned. A failure is shown until the next try.
 */
function DeveloperModeField() {
  const { t } = useTranslation()
  const { user } = useCurrentUser()
  const change = useUpdateSettings()
  const pending = change.isPending
  const checked = pending ? change.variables.developerMode === true : (user?.developerMode ?? false)
  return (
    <SettingRow
      title={<label htmlFor="settings-developer-mode">{t("settings.developerMode")}</label>}
      description={t("settings.developerModeDescription")}
      descriptionId="settings-developer-mode-description"
      busy={pending}
      control={
        <Switch
          id="settings-developer-mode"
          checked={checked}
          aria-busy={pending || undefined}
          aria-describedby="settings-developer-mode-description"
          className="aria-busy:cursor-progress aria-busy:opacity-70"
          onCheckedChange={(on) => {
            if (!pending) change.mutate({ developerMode: on })
          }}
        />
      }
      problem={
        change.isError && (
          <p role="alert" className="text-sm text-destructive">
            {t("settings.developerModeFailed")}
          </p>
        )
      }
    />
  )
}

/**
 * After how many days without activity the control plane archives a
 * session, as the server keeps it; saved as soon as it is chosen, like
 * developer mode: the choice shows while it is saved (another waits), then
 * the user the server returned, and a failure is shown until the next try.
 */
function AutoArchiveField() {
  const { t } = useTranslation()
  const { user } = useCurrentUser()
  const change = useUpdateSettings()
  const pending = change.isPending
  const days = pending ? change.variables.autoArchiveDays : user?.autoArchiveDays
  return (
    <SettingSelect
      id="settings-auto-archive"
      label={t("settings.autoArchive")}
      value={days === undefined ? "" : String(days)}
      busy={pending}
      description={t("settings.autoArchiveDescription")}
      onChange={(value) => {
        if (!pending) change.mutate({ autoArchiveDays: Number(value) })
      }}
      problem={
        change.isError && (
          <p role="alert" className="text-sm text-destructive">
            {t("settings.autoArchiveFailed")}
          </p>
        )
      }
    >
      {AUTO_ARCHIVE_DAYS.map((n) => (
        <SelectItem key={n} value={String(n)}>
          {n === 0 ? t("settings.autoArchiveOff") : t("settings.autoArchiveDays", { count: n })}
        </SelectItem>
      ))}
    </SettingSelect>
  )
}

type FontsState = { state: "idle" } | { state: "loading" } | LocalFontsResult

const DEFAULT_ITEM = "\u0000default"
const TYPED_ITEM = "\u0000typed"
const NO_FAMILIES: LocalFamily[] = []

/** A family name set in its own font, falling back to the UI font. */
const previewStyle = (family: string) => ({ fontFamily: `${cssFamily(family)}, var(--font-sans)` })

/**
 * One font in the list, set in its own font. Memoized: the page re-renders
 * whenever the highlight moves, and the list can hold hundreds of fonts.
 */
const FontItem = memo(function FontItem({
  family,
  checked,
  hint,
}: {
  family: string
  checked: boolean
  hint?: string
}) {
  return (
    <CommandItem value={family} data-checked={checked} onSelect={() => setCodeFontFamily(family)}>
      <span className="min-w-0 truncate" style={previewStyle(family)}>
        {family}
      </span>
      {hint && <Hint>{hint}</Hint>}
    </CommandItem>
  )
})

const FontGroup = memo(function FontGroup({
  heading,
  families,
  chosen,
}: {
  heading: string
  families: LocalFamily[]
  chosen: string | null
}) {
  if (families.length === 0) return null
  return (
    <CommandGroup heading={heading}>
      {families.map((f) => (
        <FontItem key={f.family} family={f.family} checked={f.family === chosen} />
      ))}
    </CommandGroup>
  )
})

function CodeFontField() {
  const { t } = useTranslation()
  const { family: chosen } = useCodeFont()
  const [query, setQuery] = useState("")
  const [fonts, setFonts] = useState<FontsState>({ state: "idle" })
  const measure = useMemo(() => canvasMeasure(), [])
  const supported = useMemo(() => canListLocalFonts(), [])
  const input = useRef<HTMLInputElement>(null)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()

  const families = fonts.state === "ok" ? fonts.families : NO_FAMILIES
  const needle = query.trim().toLowerCase()
  const monospace = useMemo(
    () => families.filter((f) => f.monospace && f.family.toLowerCase().includes(needle)),
    [families, needle],
  )
  const others = useMemo(
    () => families.filter((f) => !f.monospace && f.family.toLowerCase().includes(needle)),
    [families, needle],
  )

  // The typed name, unless a listed family starts with it (pick that one).
  const typed = normalizeFamily(query)
  const showTyped =
    typed !== null && !families.some((f) => f.family.toLowerCase().startsWith(typed.toLowerCase()))
  const typedHint = useMemo(() => {
    if (typed === null) return null
    if (isGenericFamily(typed)) return "generic"
    if (!measure) return null
    return isFontAvailable(measure, typed) ? "installed" : "missing"
  }, [typed, measure])
  const chosenListed = chosen !== null && families.some((f) => f.family === chosen)

  // The row that shows the chosen font, as the list is rendered now.
  const chosenRow =
    chosen === null
      ? DEFAULT_ITEM
      : chosenListed || !needle
        ? chosen
        : showTyped && typed === chosen
          ? TYPED_ITEM
          : null

  // The highlight (cmdk's active row) starts on the chosen font and moves
  // to it whenever the choice changes (a typed name picked, a reset). It
  // shows only while the list has focus (see the Command's className); the
  // check mark marks the choice itself.
  const [highlighted, setHighlighted] = useState(chosenRow ?? DEFAULT_ITEM)
  const [shownChoice, setShownChoice] = useState(chosen)
  if (shownChoice !== chosen) {
    setShownChoice(chosen)
    if (chosenRow !== null) setHighlighted(chosenRow)
  }

  const load = async () => {
    if (fonts.state === "loading") return
    // Read before awaiting: the keyboard or a pointer pressed the button.
    const keyboard = lastInputWasKeyboard()
    setFonts({ state: "loading" })
    const result = await listLocalFonts()
    setFonts(result)
    // A keyboard user carries on in the filter box (a name can always be
    // typed). After a click, focus stays put: a focused text input always
    // shows its ring, which would be left behind by pointer use.
    if (keyboard) input.current?.focus()
  }

  const defaultItem = (
    <CommandItem
      value={DEFAULT_ITEM}
      data-checked={chosen === null}
      onSelect={() => setCodeFontFamily(null)}
    >
      <span className="min-w-0 truncate" style={{ fontFamily: DEFAULT_CODE_FONT_STACK }}>
        {t("settings.defaultFont")}
      </span>
    </CommandItem>
  )
  const typedItem = showTyped && (
    <CommandItem
      value={TYPED_ITEM}
      disabled={typedHint === "generic"}
      data-checked={chosen === typed}
      onSelect={() => setCodeFontFamily(typed)}
    >
      <span className="min-w-0 truncate" style={previewStyle(typed)}>
        {t("settings.useFont", { name: typed })}
      </span>
      {typedHint === "generic" && <Hint>{t("settings.notFontName")}</Hint>}
      {typedHint === "installed" && <Hint>{t("settings.fontInstalled")}</Hint>}
      {typedHint === "missing" && <Hint>{t("settings.fontMissing")}</Hint>}
    </CommandItem>
  )

  const fontList = (
    <Command
      shouldFilter={false}
      loop
      value={highlighted}
      onValueChange={setHighlighted}
      label={t("settings.codeFont")}
      // Unfocused, the list shows no highlight, only a lighter hover tint;
      // focused, cmdk's highlight (which follows the pointer) is the only
      // grey row.
      className="h-auto bg-transparent [&:not(:focus-within)_[data-slot=command-item]:hover]:bg-muted/50 [&:not(:focus-within)_[data-slot=command-item][data-selected=true]:not(:hover)]:bg-transparent"
      onKeyDown={(event) => {
        // A generic family name can't be chosen; Enter must not fall
        // through to Default, which cmdk highlights in its place.
        if (event.key === "Enter" && showTyped && typedHint === "generic" && highlighted === DEFAULT_ITEM) {
          event.preventDefault()
        }
      }}
    >
      <CommandInput
        ref={input}
        value={query}
        onValueChange={setQuery}
        placeholder={t("settings.filterFonts")}
        autoComplete="off"
        spellCheck={false}
      />
      <CommandList className="max-h-72">
        {/* While filtering, matches come first: cmdk highlights the first
            item after each keystroke, so Enter takes the best match. */}
        {!needle && (
          <CommandGroup>
            {defaultItem}
            {chosen !== null && !chosenListed && (
              <FontItem family={chosen} checked hint={t("settings.current")} />
            )}
          </CommandGroup>
        )}
        <FontGroup heading={t("settings.monospaceFonts")} families={monospace} chosen={chosen} />
        <FontGroup heading={t("settings.otherFonts")} families={others} chosen={chosen} />
        {needle && (
          <CommandGroup>
            {typedItem}
            {defaultItem}
          </CommandGroup>
        )}
        {fonts.state === "ok" && monospace.length + others.length === 0 && (
          <p className="px-3 py-2 text-sm text-muted-foreground">{t("settings.noMatchingFonts")}</p>
        )}
      </CommandList>
    </Command>
  )

  return (
    <SettingRow
      title={t("settings.codeFont")}
      description={t("settings.codeFontDescription")}
      descriptionId="settings-code-font-description"
      control={
        <Popover onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>
            <Button
              ref={triggerRef}
              type="button"
              variant="outline"
              className="max-w-56 min-w-36 justify-between font-normal"
              aria-describedby="settings-code-font-description"
              data-code-font-trigger
            >
              {/* The chosen font, set in itself. */}
              <span
                className="min-w-0 truncate"
                style={chosen === null ? { fontFamily: DEFAULT_CODE_FONT_STACK } : previewStyle(chosen)}
              >
                {chosen ?? t("settings.defaultFont")}
              </span>
              <span className="sr-only">{t("settings.codeFont")}</span>
              <ChevronDownIcon className="text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="flex w-80 flex-col p-0"
            onCloseAutoFocus={onCloseAutoFocus}
          >
            {fontList}
            <FontSourceNote supported={supported} fonts={fonts} onLoad={() => void load()} />
          </PopoverContent>
        </Popover>
      }
    />
  )
}

const Hint = ({ children }: { children: ReactNode }) => (
  <span className="ml-auto shrink-0 pl-2 font-sans text-xs text-muted-foreground">{children}</span>
)

/** Where the list's fonts come from: the button that asks, or why it can't. */
function FontSourceNote({
  supported,
  fonts,
  onLoad,
}: {
  supported: boolean
  fonts: FontsState
  onLoad: () => void
}) {
  const { t } = useTranslation()
  if (!supported || fonts.state === "unsupported") {
    return <FieldDescription className="border-t p-3">{t("settings.fontsUnsupported")}</FieldDescription>
  }
  if (fonts.state === "ok") return null
  const loading = fonts.state === "loading"
  const denied = fonts.state === "denied"
  return (
    <div className="flex flex-col items-start gap-2 border-t p-2">
      {denied && <FieldDescription>{t("settings.fontsDenied")}</FieldDescription>}
      {/* aria-disabled while loading, so a keyboard user keeps focus here. */}
      <Button
        type="button"
        variant="outline"
        aria-disabled={loading || undefined}
        className="aria-disabled:opacity-50"
        onClick={onLoad}
      >
        {loading && <Spinner aria-label={t("settings.loadingFonts")} />}
        {denied ? t("settings.tryAgain") : t("settings.showInstalledFonts")}
      </Button>
    </div>
  )
}

const isSize = (text: string) => {
  const n = Number(text)
  return text.trim() !== "" && Number.isInteger(n) && n >= MIN_CODE_FONT_SIZE && n <= MAX_CODE_FONT_SIZE
}

/**
 * The code font size, typed (or stepped with the arrow keys) in a box
 * beside "px"; a number out of range shows as invalid and is kept only
 * once it is in range again.
 */
function CodeFontSizeField() {
  const { t } = useTranslation()
  const { size } = useCodeFont()
  // What the box shows while someone types; null shows the setting.
  const [draft, setDraft] = useState<string | null>(null)

  const onType = (text: string) => {
    setDraft(text)
    if (isSize(text)) setCodeFontSize(Number(text))
  }

  return (
    <SettingRow
      title={<label htmlFor="settings-code-font-size">{t("settings.codeFontSize")}</label>}
      description={t("settings.codeFontSizeDescription", { min: MIN_CODE_FONT_SIZE, max: MAX_CODE_FONT_SIZE })}
      descriptionId="settings-code-font-size-description"
      control={
        <>
          <Input
            id="settings-code-font-size"
            type="number"
            inputMode="numeric"
            min={MIN_CODE_FONT_SIZE}
            max={MAX_CODE_FONT_SIZE}
            step={1}
            value={draft ?? String(size)}
            aria-invalid={(draft !== null && !isSize(draft)) || undefined}
            aria-describedby="settings-code-font-size-description"
            onChange={(e) => onType(e.target.value)}
            onBlur={() => setDraft(null)}
            className="w-16 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <span className="text-sm text-muted-foreground">px</span>
        </>
      }
    />
  )
}

function CodePreview() {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("settings.preview")}</h3>
        <Button type="button" variant="outline" size="sm" onClick={resetCodeFont}>
          {t("settings.reset")}
        </Button>
      </div>
      <CodeBlock code={PREVIEW_CODE} language="go" />
    </div>
  )
}
