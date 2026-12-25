import { ChevronDownIcon } from "lucide-react"
import { cn } from "cn"
import { memo, useCallback, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { useCurrentUser, useUpdateSettings } from "@/api/hooks"
import { errorMessage } from "@/api/errors"
import { AUTO_ARCHIVE_DAYS } from "@/api/types"
import { checkDisplayName } from "@/api/validation"
import { CodeBlock } from "@/components/ai-elements/code-block"
import { PageTitle } from "@/components/page-title"
import {
  SettingEditButton,
  SettingProblem,
  SettingRow,
  SettingRows,
  SettingSection,
  SettingValue,
} from "@/components/setting-row"
import { themeChoices } from "@/components/theme/theme-choices"
import { Button } from "@/components/ui/button"
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { FieldDescription } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { isPreference, languageNames, languagePreferences } from "@/i18n/language"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import { DEFAULT_APPEARANCE, isTextSize, isTheme, TEXT_SIZES, type TextSize } from "@/settings/appearance"
import { useAppearance } from "@/settings/appearance-store"
import {
  codeFontStack,
  DEFAULT_CODE_FONT_STACK,
  MAX_CODE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  normalizeFamily,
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
 * The user's settings: the account (name, developer mode), how the app looks
 * (settings/appearance-store.ts), then how sessions are kept (auto-archive).
 */
export function SettingsPage() {
  const { t } = useTranslation()
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* No header bar: the page's title heads its content. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-190 flex-col gap-10 px-4 py-8">
          <PageTitle title={t("settings.title")} />
          <SettingSection id="settings-account" title={t("settings.account")}>
            <SettingRows>
              <DisplayNameField />
              <DeveloperModeField />
            </SettingRows>
          </SettingSection>
          <SettingSection id="settings-appearance" title={t("settings.appearance")}>
            <SettingRows>
              <ThemeField />
              <LanguageField />
              <SizeField id="settings-interface-size" setting="interfaceSize" />
              <SizeField id="settings-content-size" setting="contentSize" />
              <CodeFontField />
              <CodeFontSizeField />
              <CodeFontField terminal />
              <CodeFontSizeField terminal />
            </SettingRows>
          </SettingSection>
          <SettingSection id="settings-sessions" title={t("settings.sessions")}>
            <SettingRows>
              <AutoArchiveField />
            </SettingRows>
          </SettingSection>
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

/**
 * Under an appearance setting whose change the server didn't take: the
 * setting shows as saved again, and the message stays until the next try.
 */
function SaveFailed() {
  const { t } = useTranslation()
  return <SettingProblem>{t("settings.appearanceFailed")}</SettingProblem>
}

// The appearance settings are saved on the server as soon as they are
// chosen, like developer mode: the choice shows while it is saved, then the
// user the server returned; a failure shows under the row until the next try.

function ThemeField() {
  const { t } = useTranslation()
  const {
    appearance: { theme },
    update,
    saving,
    failed,
  } = useAppearance()
  return (
    <SettingSelect
      id="settings-theme"
      label={t("settings.theme")}
      description={t("settings.themeDescription")}
      busy={saving}
      problem={failed && <SaveFailed />}
      value={theme}
      onChange={(value) => isTheme(value) && update({ theme: value })}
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
  const {
    appearance: { language },
    update,
    saving,
    failed,
  } = useAppearance()
  return (
    <SettingSelect
      id="settings-language"
      label={t("settings.language")}
      description={t("settings.languageDescription")}
      busy={saving}
      problem={failed && <SaveFailed />}
      value={language}
      onChange={(value) => isPreference(value) && update({ language: value })}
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
 * The interface or the content size: Small, Medium or Large, each scaling
 * everything in its part of the app in proportion (index.css).
 */
function SizeField({ id, setting }: { id: string; setting: "interfaceSize" | "contentSize" }) {
  const { t } = useTranslation()
  const { appearance, update, saving, failed } = useAppearance()
  return (
    <SettingSelect
      id={id}
      label={t(`settings.${setting}`)}
      description={t(`settings.${setting}Description`)}
      busy={saving}
      problem={failed && <SaveFailed />}
      value={appearance[setting]}
      onChange={(value) => isTextSize(value) && update({ [setting]: value })}
    >
      {TEXT_SIZES.map((size: TextSize) => (
        <SelectItem key={size} value={size}>
          {t(`settings.sizes.${size}`)}
        </SelectItem>
      ))}
    </SettingSelect>
  )
}

/**
 * The user's display name, shown on the right of its row with a pencil
 * that opens a dialog to change it: Save (or Enter) keeps the trimmed
 * name, Cancel (or Esc) leaves it as it was. A refusal stays in the dialog
 * until the next edit.
 */
function DisplayNameField() {
  const { t } = useTranslation()
  const { user } = useCurrentUser()
  const change = useUpdateSettings()
  const saved = user?.displayName ?? ""
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState("")
  const [problem, setProblem] = useState<string | null>(null)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const pending = change.isPending
  const checked = checkDisplayName(draft)

  const openChange = (next: boolean) => {
    // Not while the name is being saved: the dialog waits for the answer.
    if (!next && pending) return
    onOpenChange(next)
    if (next) {
      setDraft(saved)
      setProblem(null)
    }
    setOpen(next)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (pending) return
    if (!checked.ok) return setProblem(checked.problem)
    if (checked.value === saved) return openChange(false)
    setProblem(null)
    change.mutate(
      { displayName: checked.value },
      {
        onSuccess: () => setOpen(false),
        onError: (error) => setProblem(errorMessage(error)),
      },
    )
  }

  return (
    <SettingRow
      title={t("settings.displayName")}
      description={t("settings.displayNameDescription")}
      descriptionId="settings-display-name-description"
      control={
        <>
          <SettingValue data-display-name>{saved}</SettingValue>
          <Dialog open={open} onOpenChange={openChange}>
            <DialogTrigger asChild>
              <SettingEditButton ref={triggerRef} label={t("settings.editDisplayName")} />
            </DialogTrigger>
            <DialogContent showCloseButton={false} onCloseAutoFocus={onCloseAutoFocus} className="sm:max-w-md">
              <DialogForm onSubmit={submit} noValidate>
                <DialogHeader>
                  <DialogTitle>{t("settings.editDisplayName")}</DialogTitle>
                  <DialogDescription>{t("settings.displayNameDescription")}</DialogDescription>
                </DialogHeader>
                <DialogBody>
                  <Input
                    id="settings-display-name"
                    name="name"
                    autoComplete="name"
                    value={draft}
                    aria-label={t("settings.displayName")}
                    aria-invalid={problem !== null || undefined}
                    onChange={(e) => {
                      setDraft(e.target.value)
                      setProblem(null)
                    }}
                  />
                  {problem !== null && (
                    <p role="alert" className="text-sm text-destructive">
                      {problem}
                    </p>
                  )}
                </DialogBody>
                <DialogFooter>
                  <DialogClose asChild>
                    <Button type="button" variant="outline" disabled={pending}>
                      {t("common.cancel")}
                    </Button>
                  </DialogClose>
                  <Button type="submit" disabled={pending}>
                    {pending && <Spinner aria-label={t("common.saving")} />}
                    {t("common.save")}
                  </Button>
                </DialogFooter>
              </DialogForm>
            </DialogContent>
          </Dialog>
        </>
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
      problem={change.isError && <SettingProblem>{t("settings.developerModeFailed")}</SettingProblem>}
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
      problem={change.isError && <SettingProblem>{t("settings.autoArchiveFailed")}</SettingProblem>}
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
  onChoose,
}: {
  family: string
  checked: boolean
  hint?: string
  onChoose: (family: string | null) => void
}) {
  return (
    <CommandItem value={family} data-checked={checked} onSelect={() => onChoose(family)}>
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
  onChoose,
}: {
  heading: string
  families: LocalFamily[]
  chosen: string | null
  onChoose: (family: string | null) => void
}) {
  if (families.length === 0) return null
  return (
    <CommandGroup heading={heading}>
      {families.map((f) => (
        <FontItem key={f.family} family={f.family} checked={f.family === chosen} onChoose={onChoose} />
      ))}
    </CommandGroup>
  )
})

/**
 * The code font, chosen from a list in a popover that also shows the
 * preview and the reset (family and size) beside it. The choice follows the
 * user to every device; where it isn't installed, code is set in the
 * default stack, and the row says so. `terminal`: the terminal font, the
 * same way; unset, it is the code font ("Same as the code font").
 */
function CodeFontField({ terminal = false }: { terminal?: boolean }) {
  const { t } = useTranslation()
  const { appearance, update, saving, failed } = useAppearance()
  const chosen = terminal ? appearance.terminalFontFamily : appearance.codeFontFamily
  const choose = useCallback(
    (family: string | null) => update(terminal ? { terminalFontFamily: family } : { codeFontFamily: family }),
    [update, terminal],
  )
  const title = t(terminal ? "settings.terminalFont" : "settings.codeFont")
  const descriptionId = terminal ? "settings-terminal-font-description" : "settings-code-font-description"
  // Unset: the default stack, or for the terminal the code font.
  const unsetLabel = t(terminal ? "settings.sameAsCodeFont" : "settings.defaultFont")
  const unsetStack = terminal ? codeFontStack(appearance.codeFontFamily) : DEFAULT_CODE_FONT_STACK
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
  // Unknown without a canvas to measure with: then nothing is said.
  const chosenMissing = useMemo(
    () => chosen !== null && measure !== null && !isFontAvailable(measure, chosen),
    [chosen, measure],
  )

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
      onSelect={() => choose(null)}
    >
      <span className="min-w-0 truncate" style={{ fontFamily: unsetStack }}>
        {unsetLabel}
      </span>
    </CommandItem>
  )
  const typedItem = showTyped && (
    <CommandItem
      value={TYPED_ITEM}
      disabled={typedHint === "generic"}
      data-checked={chosen === typed}
      onSelect={() => choose(typed)}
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
      label={title}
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
              <FontItem family={chosen} checked hint={t("settings.current")} onChoose={choose} />
            )}
          </CommandGroup>
        )}
        <FontGroup heading={t("settings.monospaceFonts")} families={monospace} chosen={chosen} onChoose={choose} />
        <FontGroup heading={t("settings.otherFonts")} families={others} chosen={chosen} onChoose={choose} />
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
      title={title}
      description={t(terminal ? "settings.terminalFontDescription" : "settings.codeFontDescription")}
      descriptionId={descriptionId}
      busy={saving}
      problem={
        <>
          {chosenMissing && (
            <p className="text-sm text-muted-foreground" data-font-missing>
              {t("settings.fontNotInstalled")}
            </p>
          )}
          {failed && <SaveFailed />}
        </>
      }
      control={
        <Popover onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>
            <Button
              ref={triggerRef}
              type="button"
              variant="outline"
              className="max-w-56 min-w-36 justify-between font-normal"
              aria-describedby={descriptionId}
              data-code-font-trigger={terminal ? undefined : true}
              data-terminal-font-trigger={terminal ? true : undefined}
            >
              {/* The chosen font, set in itself. */}
              <span
                className="min-w-0 truncate"
                style={chosen === null ? { fontFamily: unsetStack } : previewStyle(chosen)}
              >
                {chosen ?? unsetLabel}
              </span>
              <span className="sr-only">{title}</span>
              <ChevronDownIcon className="text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          {/* The list first, where focus goes on opening; the preview shows
              to its left where there is room, under it where there isn't.
              Never taller than the room on its side of the button (it
              scrolls), so the filter and the list stay in view on a phone. */}
          <PopoverContent
            align="end"
            collisionPadding={POPOVER_MARGIN}
            className="flex max-h-(--radix-popover-content-available-height) w-auto flex-col gap-0 overflow-y-auto p-0 lg:flex-row-reverse"
            onCloseAutoFocus={onCloseAutoFocus}
          >
            <div className="flex w-80 shrink-0 flex-col">
              {fontList}
              <FontSourceNote supported={supported} fonts={fonts} onLoad={() => void load()} />
            </div>
            {terminal ? (
              <TerminalFontPreview
                className="w-80 shrink-0 border-t lg:w-[34rem] lg:border-t-0 lg:border-r"
                onReset={() =>
                  update({
                    terminalFontFamily: DEFAULT_APPEARANCE.terminalFontFamily,
                    terminalFontSize: DEFAULT_APPEARANCE.terminalFontSize,
                  })
                }
              />
            ) : (
              <CodePreview
                className="w-80 shrink-0 border-t lg:w-[34rem] lg:border-t-0 lg:border-r"
                onReset={() =>
                  update({ codeFontFamily: DEFAULT_APPEARANCE.codeFontFamily, codeFontSize: DEFAULT_APPEARANCE.codeFontSize })
                }
              />
            )}
          </PopoverContent>
        </Popover>
      }
    />
  )
}

/** How close to the window's edges the code font's popovers come, in pixels. */
const POPOVER_MARGIN = 8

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

/** How long typing in the size box pauses before the size is saved. */
export const SIZE_SAVE_DELAY_MS = 400

const isSize = (text: string) => {
  const n = Number(text)
  return text.trim() !== "" && Number.isInteger(n) && n >= MIN_CODE_FONT_SIZE && n <= MAX_CODE_FONT_SIZE
}

/**
 * The code font size, typed (or stepped with the arrow keys) in a box
 * beside "px"; a number out of range shows as invalid and is kept only
 * once it is in range again. It applies at once and is saved once typing
 * pauses (or the box loses focus), so one edit is one request. While the
 * box has focus, the preview floats under it (Esc hides it until the next
 * change). `terminal`: the terminal font size, the same way; an empty box
 * follows the code font size, which it shows as its placeholder.
 */
function CodeFontSizeField({ terminal = false }: { terminal?: boolean }) {
  const { t } = useTranslation()
  const { appearance, update, flush, saving, failed } = useAppearance()
  const size = terminal ? appearance.terminalFontSize : appearance.codeFontSize
  const id = terminal ? "settings-terminal-font-size" : "settings-code-font-size"
  // Empty is a size for the terminal: the code font's.
  const valid = (text: string) => (terminal && text.trim() === "") || isSize(text)
  // What the box shows while someone types; null shows the setting.
  const [draft, setDraft] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  // A size the server didn't take: the box shows the saved one again.
  const [shownFailure, setShownFailure] = useState(failed)
  if (shownFailure !== failed) {
    setShownFailure(failed)
    if (failed) setDraft(null)
  }

  const onType = (text: string) => {
    setDraft(text)
    setPreviewing(true)
    if (!valid(text)) return
    const value = text.trim() === "" ? 0 : Number(text)
    update(terminal ? { terminalFontSize: value } : { codeFontSize: value }, { debounceMs: SIZE_SAVE_DELAY_MS })
  }

  return (
    <SettingRow
      title={<label htmlFor={id}>{t(terminal ? "settings.terminalFontSize" : "settings.codeFontSize")}</label>}
      description={t(terminal ? "settings.terminalFontSizeDescription" : "settings.codeFontSizeDescription", {
        min: MIN_CODE_FONT_SIZE,
        max: MAX_CODE_FONT_SIZE,
      })}
      descriptionId={`${id}-description`}
      busy={saving}
      problem={failed && <SaveFailed />}
      control={
        <Popover open={previewing} onOpenChange={(open) => !open && setPreviewing(false)}>
          <PopoverAnchor asChild>
            <div ref={anchor} className="flex items-center gap-2">
              <Input
                id={id}
                type="number"
                inputMode="numeric"
                min={MIN_CODE_FONT_SIZE}
                max={MAX_CODE_FONT_SIZE}
                step={1}
                value={draft ?? (terminal && size === 0 ? "" : String(size))}
                placeholder={terminal ? String(appearance.codeFontSize) : undefined}
                aria-invalid={(draft !== null && !valid(draft)) || undefined}
                aria-describedby={`${id}-description`}
                onChange={(e) => onType(e.target.value)}
                onFocus={() => setPreviewing(true)}
                onBlur={() => {
                  flush()
                  setDraft(null)
                  setPreviewing(false)
                }}
                className="w-16 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              <span className="text-sm text-muted-foreground">px</span>
            </div>
          </PopoverAnchor>
          {/* Only to look at: focus stays in the box, and pressing it again
              doesn't count as pressing outside. */}
          <PopoverContent
            role="group"
            aria-label={t("settings.preview")}
            align="end"
            collisionPadding={POPOVER_MARGIN}
            className="max-h-(--radix-popover-content-available-height) w-auto overflow-y-auto p-0"
            data-code-preview-popover
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onInteractOutside={(event) => {
              if (anchor.current?.contains(event.target as Node)) event.preventDefault()
            }}
          >
            {terminal ? (
              <TerminalFontPreview className="w-[min(34rem,calc(100vw-2rem))]" />
            ) : (
              <CodePreview className="w-[min(34rem,calc(100vw-2rem))]" />
            )}
          </PopoverContent>
        </Popover>
      }
    />
  )
}

/** What the terminal font's preview shows: a few commands and their output. */
const TERMINAL_PREVIEW = [
  "$ ls",
  "cmd  docs  internal  web  go.mod  README.md",
  "$ go test ./internal/server",
  "ok   github.com/EricWvi/circus/internal/server  4.211s",
  "$ echo 令牌已刷新",
  "令牌已刷新",
  "0O 1lI {} [] => !=",
].join("\n")

/**
 * The terminal font and size at work (the code font's where unset), on a
 * few lines of a shell; with `onReset`, a button that sets both back.
 */
function TerminalFontPreview({ className, onReset }: { className?: string; onReset?: () => void }) {
  const { t } = useTranslation()
  const { appearance } = useAppearance()
  const family = appearance.terminalFontFamily ?? appearance.codeFontFamily
  const size = appearance.terminalFontSize || appearance.codeFontSize
  const changed =
    appearance.terminalFontFamily !== DEFAULT_APPEARANCE.terminalFontFamily ||
    appearance.terminalFontSize !== DEFAULT_APPEARANCE.terminalFontSize
  return (
    <div className={cn("flex min-w-0 flex-col gap-2 p-3", className)} data-terminal-font-preview>
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("settings.preview")}</h3>
        {onReset && (
          <Button type="button" variant="outline" size="sm" disabled={!changed} onClick={onReset}>
            {t("settings.reset")}
          </Button>
        )}
      </div>
      {/* In rem, as the terminal's size scales with the interface. */}
      <pre
        className="overflow-x-auto rounded-md border bg-background p-3 leading-normal"
        style={{ fontFamily: codeFontStack(family), fontSize: `${size / 16}rem` }}
      >
        {TERMINAL_PREVIEW}
      </pre>
    </div>
  )
}

/**
 * The code font and size at work, on sample code as a conversation shows it
 * (at the content size); with `onReset`, a button that sets both back.
 */
function CodePreview({ className, onReset }: { className?: string; onReset?: () => void }) {
  const { t } = useTranslation()
  const { appearance } = useAppearance()
  const changed =
    appearance.codeFontFamily !== DEFAULT_APPEARANCE.codeFontFamily ||
    appearance.codeFontSize !== DEFAULT_APPEARANCE.codeFontSize
  return (
    <div className={cn("flex min-w-0 flex-col gap-2 p-3", className)} data-code-preview>
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("settings.preview")}</h3>
        {onReset && (
          <Button type="button" variant="outline" size="sm" disabled={!changed} onClick={onReset}>
            {t("settings.reset")}
          </Button>
        )}
      </div>
      {/* At the content size, as code in a conversation (index.css). */}
      <div className="content-size">
        <CodeBlock code={PREVIEW_CODE} language="go" />
      </div>
    </div>
  )
}
