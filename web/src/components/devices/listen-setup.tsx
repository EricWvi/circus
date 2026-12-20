// The parts of the add device dialog for listen mode, where the server
// connects to the machine: the connection direction, the listen ports,
// the setup command, the addresses the server dials and the pairing token.

import { CircleCheckIcon, InfoIcon, TriangleAlertIcon } from "lucide-react"
import { memo, useId, type ReactNode, type Ref } from "react"
import { useTranslation } from "react-i18next"

import { dialSchemes, isDialScheme, isLoopbackHost, type DialScheme } from "@/api/dial-address"
import type { ConnectResult, DialProblem } from "@/api/types"
import { CommandBlock } from "@/components/command-block"
import { InfoTip } from "@/components/info-tip"
import { Checkbox } from "@/components/ui/checkbox"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { dialProblemMessage } from "@/lib/dial-problems"
import { cn } from "@/lib/utils"

/** Who opens the connection: the machine dials the server, or the server dials the machine. */
export type Direction = "dial" | "listen"

const directions: readonly Direction[] = ["dial", "listen"]

/** The roles a listen-mode join pairs one by one. */
export type ListenRole = "daemon" | "worker"

/**
 * The connection direction, as a segmented control of two radio buttons.
 * Arrow keys move between them, as in any radio group.
 */
export const DirectionChoice = memo(function DirectionChoice({
  value,
  onChange,
  disabled,
}: {
  value: Direction
  onChange: (direction: Direction) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col">
      <legend className="sr-only">{t("devices.add.direction")}</legend>
      <div className="grid grid-cols-2 border bg-muted/40 p-0.5 dark:bg-accent/30">
        {directions.map((d) => (
          <label
            key={d}
            className={cn(
              "flex cursor-pointer items-center justify-center px-2 py-1.5 text-center text-xs leading-snug text-muted-foreground transition-colors sm:text-sm",
              "hover:text-foreground has-checked:bg-background has-checked:font-medium has-checked:text-foreground has-checked:shadow-xs",
              "dark:has-checked:bg-accent",
              "has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
              "has-disabled:cursor-default has-disabled:hover:text-muted-foreground has-disabled:has-checked:hover:text-foreground",
              "has-disabled:not-has-checked:opacity-50",
            )}
          >
            <input
              type="radio"
              name="enroll-direction"
              value={d}
              checked={value === d}
              onChange={() => onChange(d)}
              className="sr-only"
            />
            {t(`devices.add.directions.${d}`)}
          </label>
        ))}
      </div>
    </fieldset>
  )
})

/** A small "i" that shows `hint` (focusable, for keyboards and touch); the hint is also in `id` for aria-describedby. */
function Hint({ id, hint }: { id: string; hint: string }) {
  return (
    <InfoTip content={hint} contentClassName="max-w-xs" side="top">
      <span
        tabIndex={0}
        className="flex cursor-default items-center rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <InfoIcon className="size-3" aria-hidden />
        <span id={id} className="sr-only">
          {hint}
        </span>
      </span>
    </InfoTip>
  )
}

/**
 * The listen port of each role being set up, each checked as typed, and
 * whether the machine listens on 127.0.0.1 only.
 */
export const ListenPorts = memo(function ListenPorts({
  roles,
  values,
  problems,
  onChange,
  localOnly,
  onLocalOnlyChange,
  disabled,
}: {
  roles: readonly ListenRole[]
  values: Record<ListenRole, string>
  problems: Partial<Record<ListenRole, string>>
  onChange: (role: ListenRole, port: string) => void
  localOnly: boolean
  onLocalOnlyChange: (localOnly: boolean) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 sm:w-fit">
        {roles.map((r) => (
          <div key={r} className="flex min-w-0 flex-col gap-2" data-disabled={disabled || undefined}>
            <div className="flex items-center gap-1">
              <label htmlFor={`${id}-${r}`} className="text-sm leading-snug font-medium">
                {roles.length > 1 ? t(`devices.add.listenPorts.${r}`) : t("devices.add.listenPort")}
              </label>
              <Hint
                id={`${id}-${r}-hint`}
                hint={t(localOnly ? "devices.add.listenPortHintLocal" : "devices.add.listenPortHint")}
              />
            </div>
            <Input
              id={`${id}-${r}`}
              value={values[r]}
              disabled={disabled}
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={problems[r] ? true : undefined}
              aria-describedby={problems[r] ? `${id}-${r}-error ${id}-${r}-hint` : `${id}-${r}-hint`}
              className="sm:w-40"
              onChange={(e) => onChange(r, e.target.value)}
            />
            {problems[r] && <FieldError id={`${id}-${r}-error`}>{problems[r]}</FieldError>}
          </div>
        ))}
      </div>
      <label className="flex w-fit cursor-default items-center gap-2.5 text-sm" data-disabled={disabled || undefined}>
        <Checkbox
          checked={localOnly}
          disabled={disabled}
          onCheckedChange={(checked) => onLocalOnlyChange(checked === true)}
        />
        {t("devices.add.listenLocalOnly")}
      </label>
    </div>
  )
})

/** A numbered step of the setup. */
export function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3 border-t pt-4">
      <h3 id={id} className="flex items-center gap-2 text-sm font-medium">
        <span
          aria-hidden
          className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground tabular-nums"
        >
          {number}
        </span>
        {title}
      </h3>
      {children}
    </section>
  )
}

/** The address the server dials for one role, as the fields hold it. */
export interface AddressDraft {
  scheme: DialScheme
  host: string
  /**
   * null while the port follows the scheme: the role's listen port over
   * http, none (the default, 443) over https; set once the user edits it.
   */
  port: string | null
}

/** What is wrong with an address's fields, each null when nothing. */
export interface AddressProblems {
  host: string | null
  port: string | null
}

/**
 * The address the server dials for one role: scheme, host and port. A
 * whole URL pasted into the host fills all three (`onPasteAddress`). With
 * plain http to a host that isn't this machine's own it warns that tokens
 * travel in clear text. `problem` is why the last try to connect failed.
 */
export const AddressGroup = memo(function AddressGroup({
  role,
  label,
  draft,
  port,
  problems,
  problem,
  onChange,
  onPasteAddress,
  disabled,
  hostRef,
  portRef,
}: {
  role: ListenRole
  /** The group's name: "Address", or the role's address for both roles. */
  label: string
  draft: AddressDraft
  /** The port shown (the listen port while it follows it). */
  port: string
  problems: AddressProblems
  problem: { problem: DialProblem; detail: string } | undefined
  onChange: (role: ListenRole, change: Partial<AddressDraft>) => void
  onPasteAddress: (role: ListenRole, text: string) => boolean
  disabled: boolean
  hostRef?: Ref<HTMLInputElement>
  portRef?: Ref<HTMLInputElement>
}) {
  const { t } = useTranslation()
  const id = useId()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const host = draft.host.trim()
  const clearText = draft.scheme === "http" && host !== "" && !isLoopbackHost(host)
  const described = (own: string | null, ...more: string[]) =>
    [own, ...more, problem ? `${id}-problem` : null].filter(Boolean).join(" ") || undefined
  return (
    // Named by the label alone: the hint describes it.
    <fieldset
      disabled={disabled}
      aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-hint`}
      className="flex min-w-0 flex-col gap-2"
      data-address={role}
    >
      <legend className="mb-2 flex items-center gap-1 text-sm font-medium">
        <span id={`${id}-label`}>{label}</span>
        <Hint id={`${id}-hint`} hint={t("devices.add.addressHint")} />
      </legend>
      <div className="grid grid-cols-[5.5rem_minmax(0,1fr)_5rem] items-start gap-2 sm:grid-cols-[6rem_minmax(0,1fr)_6rem]">
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${id}-scheme`} className="text-xs text-muted-foreground">
            {t("devices.add.scheme")}
          </label>
          <Select
            value={draft.scheme}
            onValueChange={(v) => isDialScheme(v) && onChange(role, { scheme: v })}
            onOpenChange={onOpenChange}
            disabled={disabled}
          >
            <SelectTrigger id={`${id}-scheme`} ref={triggerRef} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" onCloseAutoFocus={onCloseAutoFocus}>
              {dialSchemes.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${id}-host`} className="text-xs text-muted-foreground">
            {t("devices.add.host")}
          </label>
          <Input
            ref={hostRef}
            id={`${id}-host`}
            value={draft.host}
            placeholder={t("devices.add.hostPlaceholder")}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={problems.host || problem ? true : undefined}
            aria-describedby={described(problems.host ? `${id}-host-error` : null, `${id}-hint`)}
            onChange={(e) => onChange(role, { host: e.target.value })}
            onPaste={(e) => {
              if (onPasteAddress(role, e.clipboardData.getData("text"))) e.preventDefault()
            }}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${id}-port`} className="text-xs text-muted-foreground">
            {t("devices.add.port")}
          </label>
          <Input
            ref={portRef}
            id={`${id}-port`}
            value={port}
            placeholder={draft.scheme === "https" ? "443" : "80"}
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={problems.port ? true : undefined}
            aria-describedby={described(problems.port ? `${id}-port-error` : null)}
            onChange={(e) => onChange(role, { port: e.target.value })}
          />
        </div>
      </div>
      {problems.host && <FieldError id={`${id}-host-error`}>{problems.host}</FieldError>}
      {problems.port && <FieldError id={`${id}-port-error`}>{problems.port}</FieldError>}
      {clearText && (
        <p className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-400">
          <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          {t("devices.add.httpWarning")}
        </p>
      )}
      {problem && <DialProblemText id={`${id}-problem`} {...problem} />}
    </fieldset>
  )
})

/** Why connecting a role failed: what to do, then the server's error text, if any. */
function DialProblemText({ id, problem, detail }: { id: string; problem: DialProblem; detail: string }) {
  return (
    <div id={id} role="alert" className="flex flex-col gap-1">
      <p className="text-sm text-destructive">{dialProblemMessage(problem)}</p>
      {detail && <p className="font-mono text-xs break-all text-muted-foreground select-text">{detail}</p>}
    </div>
  )
}

/** A role that is paired already: its identity, connected or not yet. */
export function PairedRole({ role, result }: { role: ListenRole; result: ConnectResult }) {
  const { t } = useTranslation()
  return (
    <div role="status" className="flex min-w-0 flex-col gap-1 border-l-2 border-primary/60 py-1 pl-3">
      <p className="flex items-center gap-2 text-sm">
        <CircleCheckIcon className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 wrap-anywhere">
          {result.problem
            ? t(`devices.add.pairedNoLink.${role}`, { name: result.name })
            : t(`devices.add.paired.${role}`, { name: result.name })}
        </span>
      </p>
      {result.problem && (
        <p className="text-xs text-muted-foreground">
          {t("devices.add.notConnectedYet", { reason: dialProblemMessage(result.problem) })}
        </p>
      )}
    </div>
  )
}

/** The pairing token `circus join --listen` printed. */
export const TokenField = memo(function TokenField({
  value,
  problem,
  onChange,
  onSubmit,
  disabled,
  inputRef,
}: {
  value: string
  problem: string | null
  onChange: (token: string) => void
  /** Enter in the field: connect. */
  onSubmit: () => void
  disabled: boolean
  inputRef?: Ref<HTMLInputElement>
}) {
  const { t } = useTranslation()
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-2" data-disabled={disabled || undefined}>
      <label htmlFor={`${id}-token`} className="text-sm leading-snug font-medium">
        {t("devices.add.pairingToken")}
      </label>
      <Input
        ref={inputRef}
        id={`${id}-token`}
        value={value}
        disabled={disabled}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-error` : undefined}
        className="font-mono"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault()
            onSubmit()
          }
        }}
      />
      {problem && <FieldError id={`${id}-error`}>{problem}</FieldError>}
    </div>
  )
})

/**
 * The setup command of step 1, once the server's version is known (it
 * decides between a release's download and a development checkout).
 */
export const ListenCommand = memo(function ListenCommand({
  command,
  devVersion,
  role,
  rejoinName,
  loading,
  error,
  onRetry,
}: {
  command: string | undefined
  /** The server's version when it is a development build. */
  devVersion: string | undefined
  role: "daemon" | "worker" | "both"
  rejoinName: string | undefined
  loading: boolean
  /** Why the command couldn't be made, if it couldn't. */
  error: string | undefined
  onRetry: () => void
}) {
  const { t } = useTranslation()
  if (loading) {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
        {t("common.loading")}
      </p>
    )
  }
  if (command === undefined) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-sm text-destructive">
          {t("devices.add.commandFailed", { error: error ?? "" })}
        </p>
        <button
          type="button"
          className="text-sm underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={onRetry}
        >
          {t("common.tryAgain")}
        </button>
      </div>
    )
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {devVersion !== undefined && <p className="text-sm">{t("devices.add.devBuild", { version: devVersion })}</p>}
      <CommandBlock command={command} />
      {rejoinName !== undefined && (
        <p className="text-xs text-muted-foreground">{t("devices.rejoin.forceNote", { name: rejoinName })}</p>
      )}
      {role !== "daemon" && (
        <p className="text-xs text-muted-foreground">
          {devVersion === undefined ? t("devices.add.workerNote") : t("devices.add.workerNoteDev")}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t("devices.add.tokenNote")}</p>
    </div>
  )
})
