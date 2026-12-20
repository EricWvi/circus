import { InfoIcon, PlusIcon, XIcon } from "lucide-react"
import { RadioGroup as RadioGroupPrimitive } from "radix-ui"
import { useId, useRef, useState, type FormEvent } from "react"
import { Trans, useTranslation } from "react-i18next"

import { isApiError } from "@/api/errors"
import { useCreateModelProvider, useUpdateModelProvider, useWorkers } from "@/api/hooks"
import { MAX_ENV_VARS } from "@/api/provider-rules"
import type { ModelProvider, Worker } from "@/api/types"
import { InfoTip } from "@/components/info-tip"
import { busyClass } from "@/components/projects/busy"
import { Button } from "@/components/ui/button"
import { DialogBody, DialogClose, DialogFooter, DialogForm, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useQuietAutoFocus } from "@/hooks/use-quiet-autofocus"
import { agentOf } from "@/lib/agents"
import {
  codexWorkers,
  maskedSecret,
  newEnvRow,
  providerFormChanged,
  providerErrorMessage,
  storedVariable,
  type ClaudeCredential,
  type CodexCredential,
} from "@/lib/model-provider-form"
import { cn } from "@/lib/utils"

import { AgentChoice, AgentLabel, type ProviderAgent } from "./provider-agent"
import { SecretInput } from "./secret-input"
import { useProviderForm } from "./use-provider-form"

const SCHEMES = ["x_api_key", "bearer"] as const
const CREDENTIALS: readonly ClaudeCredential[] = ["api", "oauth"]
const CODEX_CREDENTIALS: readonly CodexCredential[] = ["codex_api_key", "codex_chatgpt"]
const CODEX_KEY_HELP_ID = "provider-codex-key-help"
const CODEX_KEY_HINT_ID = "provider-codex-key-hint"
const CODEX_WORKER_HELP_ID = "provider-codex-worker-help"
const KEY_HINT_ID = "provider-key-hint"
const TOKEN_HINT_ID = "provider-token-hint"
const TOKEN_HELP_ID = "provider-token-help"
// The global code size is for code blocks; a command inside a hint keeps the hint's size.
const INHERIT_SIZE = { fontSize: "inherit", lineHeight: "inherit" } as const
const MODEL_FIELDS = ["fableModel", "opusModel", "sonnetModel", "haikuModel"] as const

/**
 * The form of the provider dialog: a new provider, or `editing`. Mounted
 * with the dialog content, so every opening starts from the saved state.
 * Secrets start empty: leaving them so keeps what is stored.
 *
 * A new provider starts by choosing its agent: Claude Code or Codex
 * (opencode is offered for later, with no fields and nothing to create). A
 * saved provider's agent can't change. Claude Code's credential is an API
 * endpoint or an OAuth token, which editing may switch; each kind's fields
 * stay as typed while the other is shown. Codex's is an OpenAI API key or
 * a ChatGPT login bound to a worker, fixed once saved; it has no
 * environment variables, and a ChatGPT login is logged in from the
 * provider's row once it exists.
 */
export function ProviderForm({
  editing,
  providers,
  onDone,
  reload,
}: {
  editing?: ModelProvider
  /** The user's providers, for the name check. */
  providers: readonly ModelProvider[]
  onDone: () => void
  /** Fetches the provider again; resolves to undefined if it is gone. */
  reload: (providerId: string) => Promise<ModelProvider | undefined>
}) {
  const { t } = useTranslation()
  const create = useCreateModelProvider()
  const update = useUpdateModelProvider()
  const quietAutoFocus = useQuietAutoFocus()
  // The version the form was loaded from: a save expects the server to
  // still have it, so edits on an older version never overwrite a newer one.
  const [base, setBase] = useState(editing)
  const others = providers.filter((p) => p.providerId !== base?.providerId)
  const form = useProviderForm({ editing: base, others })
  const { values, errors } = form
  const [stale, setStale] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [reloadError, setReloadError] = useState<unknown>(null)
  const busy = create.isPending || update.isPending || reloading
  const workers = useWorkers()
  const [agent, setAgent] = useState<ProviderAgent>(editing?.agent ?? "claude_code")
  const unavailable = agent === "opencode"
  const unavailableId = useId()
  const formRef = useRef<HTMLFormElement>(null)
  // An agent without providers yet shows only a message. The form keeps the
  // height it had with the fields, as far as the dialog shows it (its limit
  // is --provider-dialog-max, less its padding), so the dialog doesn't
  // shrink and re-centre under the pointer and the footer stays at its
  // bottom; CSS keeps that right as the window resizes.
  const [heldHeight, setHeldHeight] = useState<string>()
  const chooseAgent = (next: ProviderAgent) => {
    const element = formRef.current
    // The dialog's content is the form's scrolling parent.
    const scroller = element?.parentElement
    if (!unavailable && element && scroller) {
      const style = getComputedStyle(scroller)
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      setHeldHeight(`min(${element.offsetHeight}px, calc(var(--provider-dialog-max, 100svh) - ${padding}px))`)
    }
    setAgent(next)
    if (next !== "opencode") form.set("agent", next)
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (busy || stale || unavailable) return
    const req = form.submit()
    if (!req) return
    const onError = (error: unknown) => {
      if (isApiError(error, "aborted")) setStale(true)
      else form.serverError(error)
    }
    if (!base) {
      create.mutate(req, { onSuccess: onDone, onError })
      return
    }
    if (!providerFormChanged(base, values)) {
      onDone()
      return
    }
    update.mutate(
      { ...req, providerId: base.providerId, expectedUpdatedAt: base.updatedAtUnixMs },
      { onSuccess: onDone, onError },
    )
  }

  /** Starts the form over from the provider as the server has it now. */
  const reloadNow = async () => {
    if (!base || reloading) return
    setReloading(true)
    setReloadError(null)
    try {
      const fresh = await reload(base.providerId)
      if (!fresh) {
        setReloadError(new Error("gone"))
        return
      }
      setBase(fresh)
      form.reset(fresh)
      setStale(false)
    } catch (error) {
      setReloadError(error)
    } finally {
      setReloading(false)
    }
  }

  const unreadable = base?.secretsUnreadable === true
  const fieldProps = (field: Parameters<typeof form.touch>[0], invalid: string | undefined) => ({
    readOnly: busy,
    "aria-busy": busy || undefined,
    "aria-invalid": invalid ? true : undefined,
    onBlur: () => form.touch(field),
  })

  const nameProps = fieldProps("name", errors.fields.name)
  const baseUrlProps = fieldProps("baseUrl", errors.fields.baseUrl)
  const keyProps = fieldProps("key", errors.fields.key)
  const tokenProps = fieldProps("token", errors.fields.token)
  const codexKeyProps = fieldProps("codexKey", errors.fields.codexKey)
  const maxSessionsProps = fieldProps("maxSessions", errors.fields.maxSessions)
  const oauth = values.credential === "oauth"
  const codex = values.agent === "codex"

  // The chosen credential's secret: kept when left empty, unless it can't
  // be read or the provider switches to this kind.
  let secretPlaceholder: string | undefined
  let secretHint: string | undefined
  let secretHintAlert = false
  if (codex) {
    // A Codex provider's credential never switches: only its key can be kept.
    if (base?.credential === "codex_api_key" && unreadable) {
      secretHint = t("providers.form.keyReenterHint")
      secretHintAlert = true
    } else if (base?.credential === "codex_api_key") {
      secretPlaceholder = t("providers.form.keyStored", { masked: maskedSecret(base.keyLast4) })
      secretHint = t("providers.form.keyKeepHint")
    }
  } else if (base && base.credential !== values.credential) {
    secretHint = t(oauth ? "providers.form.tokenSwitchHint" : "providers.form.keySwitchHint")
  } else if (unreadable) {
    secretHint = t(oauth ? "providers.form.tokenReenterHint" : "providers.form.keyReenterHint")
    secretHintAlert = true
  } else if (base) {
    secretPlaceholder = oauth
      ? t("providers.form.tokenStored", { masked: maskedSecret(base.tokenLast4) })
      : t("providers.form.keyStored", { masked: maskedSecret(base.keyLast4) })
    secretHint = t(oauth ? "providers.form.tokenKeepHint" : "providers.form.keyKeepHint")
  }
  const secretHintLine = (id: string) =>
    secretHint && (
      <FieldDescription id={id} className={cn("text-xs", secretHintAlert && "text-destructive")}>
        {secretHint}
      </FieldDescription>
    )

  return (
    <DialogForm
      ref={formRef}
      onSubmit={submit}
      noValidate
      style={unavailable ? { minHeight: heldHeight } : undefined}
    >
      <DialogHeader>
        <DialogTitle>{base ? t("providers.form.editTitle", { name: base.name }) : t("providers.form.newTitle")}</DialogTitle>
      </DialogHeader>
      {/* It grows to hold the form's height while only a message shows. */}
      <DialogBody className="flex-1">
        {base ? (
          <AgentLabel agent={base.agent} />
        ) : (
          <AgentChoice
            value={agent}
            onChange={chooseAgent}
            disabled={busy}
            describedBy={unavailable ? unavailableId : undefined}
          />
        )}

        {/* Hidden rather than unmounted: switching back finds them as left.
            Shown, its fields are the body's own blocks. */}
        <div hidden={unavailable} className="contents">
          {!codex ? (
            <CredentialChoice
              options={CREDENTIALS}
              value={values.credential}
              onChange={(credential) => form.set("credential", credential)}
              disabled={busy}
              error={errors.fields.credential}
            />
          ) : base ? (
            <FixedCredential credential={values.codexCredential} error={errors.fields.credential} />
          ) : (
            <CredentialChoice
              options={CODEX_CREDENTIALS}
              value={values.codexCredential}
              onChange={(credential) => form.set("codexCredential", credential)}
              disabled={busy}
              error={errors.fields.credential}
            />
          )}

          <Field>
            <FieldLabel htmlFor="provider-name">{t("common.name")}</FieldLabel>
            <Input
              id="provider-name"
              autoComplete="off"
              value={values.name}
              onChange={(e) => form.set("name", e.target.value)}
              {...nameProps}
              // A new provider starts at its name (the dialog focuses it), without a focus ring.
              {...(base ? {} : { "data-quiet-focus": quietAutoFocus["data-quiet-focus"] })}
              onBlur={() => {
                quietAutoFocus.onBlur()
                // Leaving a new provider's name empty isn't touching it: the
                // user may choose the agent above first. Saving still asks for it.
                if (base || values.name !== "") form.touch("name")
              }}
            />
            {errors.fields.name && <FieldError>{errors.fields.name}</FieldError>}
          </Field>

          {codex ? (
            values.codexCredential === "codex_api_key" ? (
              <Field>
                <FieldLabel htmlFor="provider-codex-key">{t("providers.form.codexKey")}</FieldLabel>
                <SecretInput
                  id="provider-codex-key"
                  placeholder={secretPlaceholder}
                  value={values.codexKey}
                  aria-describedby={secretHint ? `${CODEX_KEY_HELP_ID} ${CODEX_KEY_HINT_ID}` : CODEX_KEY_HELP_ID}
                  onChange={(e) => form.set("codexKey", e.target.value)}
                  {...codexKeyProps}
                />
                {errors.fields.codexKey ? <FieldError>{errors.fields.codexKey}</FieldError> : secretHintLine(CODEX_KEY_HINT_ID)}
                <FieldDescription id={CODEX_KEY_HELP_ID} className="text-xs">
                  {t("providers.form.codexKeyHelp")}
                </FieldDescription>
              </Field>
            ) : (
              <CodexWorkerField
                value={values.codexWorkerId}
                workers={workers.data}
                fixed={base !== undefined}
                busy={busy}
                error={errors.fields.codexWorkerId}
                onChange={(workerId) => form.set("codexWorkerId", workerId)}
                onBlur={() => form.touch("codexWorkerId")}
              />
            )
          ) : oauth ? (
            <Field>
              <FieldLabel htmlFor="provider-token">{t("providers.form.token")}</FieldLabel>
              <SecretInput
                id="provider-token"
                placeholder={secretPlaceholder}
                value={values.token}
                aria-describedby={secretHint ? `${TOKEN_HELP_ID} ${TOKEN_HINT_ID}` : TOKEN_HELP_ID}
                onChange={(e) => form.set("token", e.target.value)}
                {...tokenProps}
              />
              {errors.fields.token ? <FieldError>{errors.fields.token}</FieldError> : secretHintLine(TOKEN_HINT_ID)}
              <FieldDescription id={TOKEN_HELP_ID} className="text-xs">
                <Trans i18nKey="providers.form.tokenHelp" components={{ cmd: <code className="font-mono text-foreground" style={INHERIT_SIZE} /> }} />
              </FieldDescription>
            </Field>
          ) : (
            <>
              <FieldSet className="gap-4">
                <FieldLegend variant="label" className="mb-2">
                  {t("providers.form.endpoint")}
                </FieldLegend>
                <Field>
                  <FieldLabel htmlFor="provider-base-url">{t("providers.form.baseUrl")}</FieldLabel>
                  <Input
                    id="provider-base-url"
                    autoComplete="off"
                    spellCheck={false}
                    inputMode="url"
                    placeholder={t("providers.form.baseUrlPlaceholder")}
                    value={values.baseUrl}
                    onChange={(e) => form.set("baseUrl", e.target.value)}
                    {...baseUrlProps}
                  />
                  {errors.fields.baseUrl && <FieldError>{errors.fields.baseUrl}</FieldError>}
                </Field>
                <div className="grid gap-4 sm:grid-cols-2">
                  <SchemeField
                    value={values.scheme}
                    busy={busy}
                    error={errors.fields.scheme}
                    onChange={(scheme) => form.set("scheme", scheme)}
                  />
                  <Field>
                    <FieldLabel htmlFor="provider-key">{t("providers.form.key")}</FieldLabel>
                    <SecretInput
                      id="provider-key"
                      placeholder={secretPlaceholder}
                      value={values.key}
                      aria-describedby={secretHint ? KEY_HINT_ID : undefined}
                      onChange={(e) => form.set("key", e.target.value)}
                      {...keyProps}
                    />
                    {errors.fields.key ? <FieldError>{errors.fields.key}</FieldError> : secretHintLine(KEY_HINT_ID)}
                  </Field>
                </div>
              </FieldSet>

              <FieldSet className="gap-3">
                <FieldLegend variant="label" className="mb-2 flex items-center gap-1">
                  {t("providers.form.models")}
                  <HintTip id="provider-models-hint" text={t("providers.form.modelsHint")} />
                </FieldLegend>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {MODEL_FIELDS.map((field) => (
                    <Field key={field} className="gap-1.5">
                      <FieldLabel htmlFor={`provider-${field}`} className="text-xs text-muted-foreground">
                        {t(`providers.form.${field}`)}
                      </FieldLabel>
                      <Input
                        id={`provider-${field}`}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={t("providers.form.modelPlaceholder")}
                        value={values[field]}
                        onChange={(e) => form.set(field, e.target.value)}
                        {...fieldProps(field, errors.fields[field])}
                      />
                      {errors.fields[field] && <FieldError>{errors.fields[field]}</FieldError>}
                    </Field>
                  ))}
                </div>
              </FieldSet>
            </>
          )}

          {!codex && <VariablesField form={form} editing={base} busy={busy} />}

          <Field>
            <div className="flex items-center gap-1">
              <FieldLabel htmlFor="provider-max-sessions">{t("providers.form.maxSessions")}</FieldLabel>
              <HintTip id="provider-max-sessions-hint" text={t("providers.form.maxSessionsHint")} />
            </div>
            <Input
              id="provider-max-sessions"
              inputMode="numeric"
              autoComplete="off"
              className="max-w-40"
              placeholder={t("providers.form.maxSessionsPlaceholder")}
              value={values.maxSessions}
              aria-describedby="provider-max-sessions-hint"
              onChange={(e) => form.set("maxSessions", e.target.value)}
              {...maxSessionsProps}
            />
            {errors.fields.maxSessions && <FieldError>{errors.fields.maxSessions}</FieldError>}
          </Field>

          {stale && (
            <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <span className="text-destructive">{t("providers.form.changedElsewhere")}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-disabled={reloading || undefined}
                className={busyClass}
                onClick={() => void reloadNow()}
              >
                {reloading && <Spinner aria-label={t("common.loading")} />}
                {t("providers.form.discardAndReload")}
              </Button>
              {reloadError !== null && (
                <span className="text-destructive">
                  {reloadError instanceof Error && reloadError.message === "gone"
                    ? t("providers.form.gone")
                    : providerErrorMessage(reloadError)}
                </span>
              )}
            </div>
          )}
          {errors.form && (
            <p role="alert" className="text-sm text-destructive">
              {errors.form}
            </p>
          )}
        </div>
        {unavailable && (
          <p id={unavailableId} className="flex-1 text-sm text-muted-foreground">
            {t("providers.form.agentUnavailable", { agent: t(`providers.form.agents.${agent}`) })}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            {t("common.cancel")}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          disabled={stale || unavailable}
          aria-disabled={busy || undefined}
          aria-describedby={unavailable ? unavailableId : undefined}
          className={busyClass}
        >
          {(create.isPending || update.isPending) && (
            <Spinner aria-label={base ? t("common.saving") : t("providers.form.creating")} />
          )}
          {base ? t("common.save") : t("common.create")}
        </Button>
      </DialogFooter>
    </DialogForm>
  )
}

/**
 * What the provider authenticates with: one radio group of two options,
 * like the agent choice above it. Arrow keys move and select; Enter
 * selects too and never submits the form.
 */
function CredentialChoice<C extends ClaudeCredential | CodexCredential>({
  options,
  value,
  onChange,
  disabled,
  error,
}: {
  options: readonly C[]
  value: C
  onChange: (credential: C) => void
  disabled: boolean
  error: string | undefined
}) {
  const { t } = useTranslation()
  const labelId = useId()
  const errorId = useId()
  // The error is the group's description, and each option's: a screen
  // reader on an option hears why the choice is refused.
  const describedBy = error ? errorId : undefined
  return (
    <div className="flex flex-col gap-2">
      <span id={labelId} className="text-sm leading-snug font-medium">
        {t("providers.form.credential")}
      </span>
      <RadioGroupPrimitive.Root
        aria-labelledby={labelId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        value={value}
        disabled={disabled}
        onValueChange={(v) => {
          const credential = options.find((c) => c === v)
          if (credential) onChange(credential)
        }}
        loop
        className="grid grid-cols-2 gap-2"
      >
        {options.map((credential) => (
          <RadioGroupPrimitive.Item
            key={credential}
            value={credential}
            aria-describedby={describedBy}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || disabled) return
              event.preventDefault()
              onChange(credential)
            }}
            className={cn(
              "min-w-0 border px-3 py-2 text-sm transition-colors",
              "outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-hidden",
              "disabled:cursor-not-allowed disabled:opacity-50",
              credential === value
                ? "border-foreground/60 bg-muted/60 text-foreground forced-colors:border-[Highlight]"
                : "text-muted-foreground enabled:hover:border-muted-foreground enabled:hover:text-foreground focus-visible:text-foreground",
            )}
          >
            {t(`providers.form.credentials.${credential as ClaudeCredential | CodexCredential}`)}
          </RadioGroupPrimitive.Item>
        ))}
      </RadioGroupPrimitive.Root>
      {error && <FieldError id={errorId}>{error}</FieldError>}
    </div>
  )
}

/** A saved Codex provider's credential, which can't change: shown, not offered. */
function FixedCredential({ credential, error }: { credential: CodexCredential; error: string | undefined }) {
  const { t } = useTranslation()
  const labelId = useId()
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-2">
      <span id={labelId} className="text-sm leading-snug font-medium">
        {t("providers.form.credential")}
      </span>
      <span className="text-sm" title={t("providers.form.codexCredentialFixed")}>
        {t(`providers.form.credentials.${credential}`)}
      </span>
      {error && <FieldError>{error}</FieldError>}
    </div>
  )
}

/** What the worker list says beside a worker that can't log in now. */
function workerNote(worker: Worker): "offline" | "notInstalled" | null {
  if (!worker.online) return "offline"
  return agentOf(worker, "codex")?.state === "installed" ? null : "notInstalled"
}

/**
 * The worker a ChatGPT login is bound to: chosen among the user's workers
 * that report Codex (an offline one, or one without Codex installed yet,
 * can be chosen and logs in later); shown, not offered, once saved.
 */
function CodexWorkerField({
  value,
  workers,
  fixed,
  busy,
  error,
  onChange,
  onBlur,
}: {
  value: string
  workers: Worker[] | undefined
  fixed: boolean
  busy: boolean
  error: string | undefined
  onChange: (workerId: string) => void
  onBlur: () => void
}) {
  const { t } = useTranslation()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const eligible = codexWorkers(workers ?? [])
  const nameOf = (id: string) => workers?.find((w) => w.workerId === id)?.name ?? id
  if (fixed) {
    return (
      <Field>
        <FieldLabel htmlFor="provider-codex-worker">{t("providers.form.codexWorker")}</FieldLabel>
        <Input id="provider-codex-worker" readOnly value={nameOf(value)} aria-describedby={CODEX_WORKER_HELP_ID} className="max-w-64" />
        {error && <FieldError>{error}</FieldError>}
        <FieldDescription id={CODEX_WORKER_HELP_ID} className="text-xs">
          {t("providers.form.codexWorkerFixedHelp")}
        </FieldDescription>
      </Field>
    )
  }
  const none = workers !== undefined && eligible.length === 0
  return (
    <Field>
      <FieldLabel htmlFor="provider-codex-worker">{t("providers.form.codexWorker")}</FieldLabel>
      <Select
        value={value}
        disabled={busy || none}
        onValueChange={(v) => {
          onChange(v)
          onBlur()
        }}
        onOpenChange={(open) => {
          onOpenChange(open)
          if (!open) onBlur()
        }}
      >
        <SelectTrigger
          id="provider-codex-worker"
          ref={triggerRef}
          className="w-full max-w-80"
          aria-invalid={error ? true : undefined}
          aria-describedby={CODEX_WORKER_HELP_ID}
        >
          <SelectValue placeholder={t("providers.form.codexWorkerPlaceholder")} />
        </SelectTrigger>
        <SelectContent position="popper" onCloseAutoFocus={onCloseAutoFocus}>
          {eligible.map((w) => {
            const note = workerNote(w)
            return (
              <SelectItem key={w.workerId} value={w.workerId}>
                <span className="truncate">{w.name}</span>
                {note && (
                  <span className="text-muted-foreground">
                    {t(note === "offline" ? "providers.form.codexWorkerOffline" : "providers.form.codexWorkerNotInstalled")}
                  </span>
                )}
              </SelectItem>
            )
          })}
        </SelectContent>
      </Select>
      {error && <FieldError>{error}</FieldError>}
      <FieldDescription id={CODEX_WORKER_HELP_ID} className="text-xs">
        {none ? t("providers.form.codexWorkerNone") : t("providers.form.codexWorkerHelp")}
      </FieldDescription>
      {!none && <FieldDescription className="text-xs">{t("providers.form.codexLoginLater")}</FieldDescription>}
    </Field>
  )
}

function SchemeField({
  value,
  busy,
  error,
  onChange,
}: {
  value: (typeof SCHEMES)[number] | "unspecified"
  busy: boolean
  error: string | undefined
  onChange: (scheme: (typeof SCHEMES)[number]) => void
}) {
  const { t } = useTranslation()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  return (
    <Field>
      <FieldLabel htmlFor="provider-scheme">{t("providers.form.scheme")}</FieldLabel>
      <Select
        // A scheme this client doesn't know shows no choice; the user picks one.
        value={value === "unspecified" ? "" : value}
        disabled={busy}
        onValueChange={(v) => {
          const scheme = SCHEMES.find((s) => s === v)
          if (scheme) onChange(scheme)
        }}
        onOpenChange={onOpenChange}
      >
        <SelectTrigger id="provider-scheme" ref={triggerRef} className="w-full" aria-invalid={error ? true : undefined}>
          <SelectValue placeholder={t("providers.form.schemePlaceholder")} />
        </SelectTrigger>
        <SelectContent position="popper" onCloseAutoFocus={onCloseAutoFocus}>
          {SCHEMES.map((s) => (
            <SelectItem key={s} value={s}>
              {t(`providers.form.schemeOptions.${s}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && <FieldError>{error}</FieldError>}
    </Field>
  )
}

function VariablesField({
  form,
  editing,
  busy,
}: {
  form: ReturnType<typeof useProviderForm>
  editing: ModelProvider | undefined
  busy: boolean
}) {
  const { t } = useTranslation()
  const rows = form.values.env
  const full = rows.length >= MAX_ENV_VARS
  const unreadable = editing?.secretsUnreadable === true
  const edit = (key: string, part: "name" | "value", text: string) =>
    form.setEnv(rows.map((r) => (r.key === key ? { ...r, [part]: text } : r)))

  const placeholder = (name: string) => {
    if (unreadable && editing?.env.some((v) => v.name === name.trim())) return t("providers.form.valueReenter")
    const stored = storedVariable({ name }, editing)
    if (!stored) return undefined
    return stored.valueLast4 === ""
      ? t("providers.form.valueStoredEmpty")
      : t("providers.form.valueStored", { masked: maskedSecret(stored.valueLast4) })
  }

  return (
    <FieldSet className="gap-3">
      <FieldLegend variant="label" className="mb-2">
        {t("providers.form.variables")}
      </FieldLegend>
      {rows.length > 0 && (
        <ul className="flex flex-col gap-2">
          {rows.map((row, i) => {
            const rowErrors = form.errors.env[row.key]
            const n = i + 1
            return (
              <li key={row.key} className="flex flex-col gap-1">
                <div className="flex items-start gap-2">
                  <Input
                    aria-label={t("providers.form.variableNameFor", { n })}
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="characters"
                    className="w-2/5"
                    placeholder={t("providers.form.variableName")}
                    value={row.name}
                    readOnly={busy}
                    aria-invalid={rowErrors?.name ? true : undefined}
                    onChange={(e) => edit(row.key, "name", e.target.value)}
                    onBlur={() => form.touch(`${row.key}.name`)}
                  />
                  <SecretInput
                    id={`provider-env-${row.key}-value`}
                    aria-label={t("providers.form.variableValueFor", { n })}
                    className="min-w-0 flex-1"
                    placeholder={
                      row.empty
                        ? t("providers.form.emptyValuePlaceholder")
                        : (placeholder(row.name) ?? t("providers.form.variableValue"))
                    }
                    value={row.value}
                    readOnly={busy || row.empty}
                    aria-invalid={rowErrors?.value ? true : undefined}
                    onChange={(e) => edit(row.key, "value", e.target.value)}
                    onBlur={() => form.touch(`${row.key}.value`)}
                  />
                  <Button
                    type="button"
                    variant={row.empty ? "secondary" : "ghost"}
                    size="sm"
                    className={cn("h-8 shrink-0", busyClass)}
                    aria-label={t("providers.form.emptyValueFor", { n })}
                    title={t("providers.form.emptyValueHint")}
                    aria-pressed={row.empty === true}
                    aria-disabled={busy || undefined}
                    onClick={() =>
                      !busy &&
                      form.setEnv(rows.map((r) => (r.key === row.key ? { ...r, value: "", empty: !r.empty } : r)))
                    }
                  >
                    {t("providers.form.emptyValue")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t("providers.form.removeVariable", { n })}
                    aria-disabled={busy || undefined}
                    className={busyClass}
                    onClick={() => !busy && form.setEnv(rows.filter((r) => r.key !== row.key))}
                  >
                    <XIcon />
                  </Button>
                </div>
                {rowErrors?.name && <FieldError>{rowErrors.name}</FieldError>}
                {rowErrors?.value && <FieldError>{rowErrors.value}</FieldError>}
              </li>
            )
          })}
        </ul>
      )}
      {form.errors.fields.env && <FieldError>{form.errors.fields.env}</FieldError>}
      {!unreadable && editing && editing.env.length > 0 && (
        <p className="text-xs text-muted-foreground">{t("providers.form.valueKeepHint")}</p>
      )}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={full}
          title={full ? t("providers.form.maxVariables", { max: MAX_ENV_VARS }) : undefined}
          aria-disabled={busy || undefined}
          className={busyClass}
          onClick={() => !busy && form.setEnv([...rows, newEnvRow()])}
        >
          <PlusIcon />
          {t("providers.form.addVariable")}
        </Button>
      </div>
    </FieldSet>
  )
}

/** An info icon beside a field's label whose tooltip holds the field's hint. */
function HintTip({ id, text }: { id: string; text: string }) {
  return (
    <InfoTip content={text} contentClassName="max-w-xs" side="top">
      <span
        tabIndex={0}
        className="flex cursor-default items-center rounded-sm p-0.5 font-normal text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <InfoIcon className="size-3" aria-hidden />
        <span id={id} className="sr-only">
          {text}
        </span>
      </span>
    </InfoTip>
  )
}
