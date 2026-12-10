import { KeyRoundIcon, LogInIcon, LogOutIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import type { ModelProvider, Worker } from "@/api/types"
import { useCancelCodexLogin } from "@/components/model-providers/use-cancel-codex-login"
import { DeviceStatusDot } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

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
