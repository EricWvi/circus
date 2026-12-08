import { ChevronRightIcon, KeyRoundIcon, LogInIcon, LogOutIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"

import type { CodexModel, ModelProvider, Worker } from "@/api/types"
import { useCancelCodexLogin } from "@/components/model-providers/use-cancel-codex-login"
import { DeviceStatusDot } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useEffortName } from "@/hooks/use-models"
import { isKnownEffort } from "@/lib/models"
import { cn } from "@/lib/utils"

/** A model's name in the catalog: its display name, else its id. */
const catalogName = (m: Pick<CodexModel, "modelId" | "displayName">) => m.displayName || m.modelId

/**
 * A ChatGPT provider's account on its bound worker, as one line of its row:
 * the worker (with whether it is online), the state (the email and plan
 * once logged in), and Log in or Log out. While a login runs that no
 * dialog here follows (a page closed during it), its code can be shown
 * again or the login canceled.
 */
export function CodexAccountLine({
  provider,
  worker,
  onLogin,
  onReopen,
  onLogout,
}: {
  provider: ModelProvider
  worker: Pick<Worker, "name" | "online"> | undefined
  /** Each gets the button pressed, where focus returns. */
  onLogin: (trigger: HTMLElement) => void
  /** Opens the login dialog on the attempt in flight. */
  onReopen: (trigger: HTMLElement, loginId: string) => void
  onLogout: (trigger: HTMLElement) => void
}) {
  const { t } = useTranslation()
  const cancelLogin = useCancelCodexLogin(provider.providerId)
  const account = provider.codexAccount ?? { state: "unspecified" as const, email: "", plan: "" }
  const workerName = worker?.name ?? provider.codexWorkerId
  let status
  switch (account.state) {
    case "logged_in":
      status = (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          <span className="truncate text-foreground">
            {account.email ? t("providers.account.loggedInAs", { email: account.email }) : t("providers.account.logged_in")}
          </span>
          {account.plan && (
            <span className="shrink-0 border px-1 leading-4 capitalize" data-codex-plan>
              {t("providers.account.plan", { plan: account.plan })}
            </span>
          )}
        </span>
      )
      break
    case "logging_in":
      status = (
        <span className="flex items-center gap-1.5">
          <Spinner className="size-3" aria-hidden />
          {t("providers.account.logging_in")}
        </span>
      )
      break
    case "needs_login":
      status = (
        <span className="flex items-center gap-1.5 text-amber-700 dark:text-amber-400" title={t("providers.account.needsLoginHint")}>
          <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
          {t("providers.account.needs_login")}
        </span>
      )
      break
    default:
      status = <span>{t(`providers.account.${account.state}`)}</span>
  }
  const canLogin = account.state === "not_logged_in" || account.state === "needs_login" || account.state === "unspecified"
  const loginId = account.state === "logging_in" ? provider.codexLoginId : ""
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground" data-codex-account={account.state}>
      <span className="flex min-w-0 items-center gap-1.5">
        <DeviceStatusDot online={worker?.online ?? false} className="size-2" />
        <span className="truncate">{t("providers.codexBoundTo", { worker: workerName })}</span>
      </span>
      <span className="sr-only">{t("providers.account.label")}</span>
      {status}
      <span className="flex-1" />
      {canLogin && (
        <Button
          variant={account.state === "needs_login" ? "default" : "outline"}
          size="xs"
          aria-label={t("providers.account.loginFor", { name: provider.name })}
          onClick={(e) => onLogin(e.currentTarget)}
          data-codex-login-button
        >
          <LogInIcon aria-hidden />
          {t("providers.account.login")}
        </Button>
      )}
      {loginId && (
        <span className="flex items-center gap-1">
          <Button
            variant="outline"
            size="xs"
            disabled={cancelLogin.canceling}
            aria-label={t("providers.account.showCodeFor", { name: provider.name })}
            onClick={(e) => onReopen(e.currentTarget, loginId)}
            data-codex-reopen-button
          >
            <KeyRoundIcon aria-hidden />
            {t("providers.account.showCode")}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={cancelLogin.canceling}
            aria-label={t("providers.account.cancelLoginFor", { name: provider.name })}
            onClick={() => void cancelLogin.cancel(loginId)}
            data-codex-cancel-login-button
          >
            {cancelLogin.canceling ? <Spinner aria-hidden /> : <XIcon aria-hidden />}
            {t(cancelLogin.canceling ? "providers.account.canceling" : "providers.account.cancelLogin")}
          </Button>
        </span>
      )}
      {/* Only while that attempt is still the one in flight. */}
      {loginId !== "" && cancelLogin.failedFor === loginId && (
        <p role="alert" className="basis-full text-destructive" data-codex-cancel-login-error>
          {t("providers.account.cancelFailed")}
        </p>
      )}
      {account.state === "logged_in" && (
        <Button
          variant="ghost"
          size="xs"
          aria-label={t("providers.account.logoutFor", { name: provider.name })}
          onClick={(e) => onLogout(e.currentTarget)}
          data-codex-logout-button
        >
          <LogOutIcon aria-hidden />
          {t("providers.account.logout")}
        </Button>
      )}
    </div>
  )
}

/**
 * A Codex provider's model catalog, as its worker last read it from Codex:
 * collapsed to a count and the models' names; open, one line per model
 * with its id, the default model marked, its efforts (its default effort
 * marked) and its service tiers ("priority" is what fast mode asks for).
 * Without a catalog, when one is reported.
 */
export function CodexCatalog({ provider }: { provider: ModelProvider }) {
  const { t } = useTranslation()
  const effortName = useEffortName()
  const [open, setOpen] = useState(false)
  const listId = useId()
  const models = provider.codexCatalog
  if (!models || models.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-codex-catalog="none">
        {t(provider.credential === "codex_chatgpt" ? "providers.catalog.noneChatgpt" : "providers.catalog.none")}
      </p>
    )
  }
  const effort = (e: string) => (isKnownEffort(e) ? effortName(e) : e)
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground" data-codex-catalog={models.length}>
      {/* The names wrap: a long catalog stays inside the row, at any width. */}
      <button
        type="button"
        className="flex max-w-full min-w-0 items-start gap-1 self-start rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={t("providers.catalog.show", { name: provider.name })}
        onClick={() => setOpen(!open)}
      >
        {/* On the first line's middle (the text's line height is 1rem). */}
        <ChevronRightIcon className={cn("mt-0.5 size-3 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
        <span className="shrink-0 font-medium">{t("providers.catalog.count", { count: models.length })}</span>
        <span className="min-w-0">
          {/* Each name whole on a line, unless it is wider than the row. */}
          {models.map((m, i) => (
            <span key={m.modelId} className="inline-block max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]">
              {catalogName(m)}
              {i < models.length - 1 && t("common.listSeparator")}
            </span>
          ))}
        </span>
      </button>
      <ul id={listId} hidden={!open} className="flex flex-col divide-y border" aria-label={t("providers.catalog.label")}>
        {models.map((m) => (
          <li key={m.modelId} className="flex min-w-0 flex-col gap-1 px-3 py-2" data-codex-model={m.modelId}>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2">
              <span className="font-medium text-foreground">{catalogName(m)}</span>
              {m.displayName && <span className="truncate font-mono">{m.modelId}</span>}
              {m.isDefault && (
                <span className="border px-1 leading-4" data-codex-model-default>
                  {t("providers.catalog.default")}
                </span>
              )}
            </span>
            {m.supportedEfforts.length > 0 && (
              <span className="min-w-0">
                <span>{t("providers.catalog.efforts")}</span>
                {m.supportedEfforts.map((e, i) => (
                  <span key={e} className={cn(e === m.defaultEffort && "text-foreground")}>
                    {e === m.defaultEffort ? t("providers.catalog.defaultEffort", { effort: effort(e) }) : effort(e)}
                    {i < m.supportedEfforts.length - 1 && t("common.listSeparator")}
                  </span>
                ))}
              </span>
            )}
            <span>
              {t("providers.catalog.tiers")}
              {m.serviceTiers.length === 0
                ? t("providers.catalog.noTiers")
                : m.serviceTiers
                    .map((tier) => (tier === "priority" ? t("providers.catalog.fastTier", { tier }) : tier))
                    .join(t("common.listSeparator"))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
