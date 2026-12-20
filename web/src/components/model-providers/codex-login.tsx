import { useQueryClient } from "@tanstack/react-query"
import { CheckIcon, CircleAlertIcon, CircleCheckIcon, CopyIcon, ExternalLinkIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useReducer, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { useClient } from "@/api/context"
import { errorMessage, isApiError } from "@/api/errors"
import { queryKeys } from "@/api/query-client"
import type { CodexLogin, ModelProvider, Worker } from "@/api/types"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useCopy } from "@/hooks/use-copy"
import { useSeconds } from "@/hooks/use-seconds"
import {
  formatCountdown,
  idleLogin,
  isTerminal,
  loginReducer,
  loginRefusal,
  loginStep,
  logoutRefusal,
  type LoginRefusal,
  type LoginStep,
} from "@/lib/codex-login"
import { serverNow } from "@/lib/server-clock"
import { cn } from "@/lib/utils"

/** How long the watch waits before it opens again after breaking, at first and at most. */
const RETRY_MS = 1_000
const RETRY_MAX_MS = 10_000
/**
 * Followed in the background once its dialog closed, an attempt is let go
 * after its code's expiry (else the server's longest attempt from its
 * start) and this margin, or after this many failed watches in a row.
 */
const BACKGROUND_MARGIN_MS = 60_000
const BACKGROUND_MAX_FAILURES = 5
/** The server ends an attempt at the latest this long after its start. */
const ATTEMPT_MAX_MS = 15 * 60_000

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

/**
 * One device-code login of a ChatGPT provider: started (or, reopened, the
 * one a page left running), followed with
 * WatchCodexLogin (opened again when it breaks) through its end, and
 * canceled on request; a Cancel pressed while the start is under way is
 * sent once it returns. A new start lets the earlier attempt's watch go,
 * and only its own StartCodexLogin reply counts. The provider list is read
 * again when the attempt starts and ends, so its row shows the account as
 * it is. Abandoned (its dialog closed) while it runs, it is canceled and
 * still followed to its end, so the row doesn't stay at "logging in", but
 * not for ever: until its expiry and a margin, or a few failed watches.
 */
function useCodexLoginFlow(provider: Pick<ModelProvider, "providerId" | "codexAccount">, worker: Worker | undefined) {
  const client = useClient()
  const queryClient = useQueryClient()
  const [flow, dispatch] = useReducer(loginReducer, idleLogin)
  const watching = useRef<AbortController | null>(null)
  const abandoned = useRef(false)
  const current = useRef<CodexLogin | null>(null)
  /** Counts starts: a reply to an earlier one is stale. */
  const starts = useRef(0)
  /** Cancel was pressed while the latest start was under way. */
  const cancelPending = useRef(false)
  /** When the latest start was sent (the server's clock). */
  const startedAt = useRef(0)
  const giveUp = useRef(0)
  const refresh = () => void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })

  const cancelLogin = async (login: CodexLogin) => {
    try {
      const snapshot = await client.modelProviders.cancelCodexLogin({ providerId: provider.providerId, loginId: login.loginId })
      dispatch({ type: "snapshot", login: snapshot })
    } catch {
      // The watch still says how it ends.
    }
  }

  /** Followed in the background: lets the attempt go once it must have ended. */
  const limitBackground = () => {
    window.clearTimeout(giveUp.current)
    const login = current.current
    const deadline = login && login.expiresAtUnixMs > 0 ? login.expiresAtUnixMs : startedAt.current + ATTEMPT_MAX_MS
    const controller = watching.current
    giveUp.current = window.setTimeout(() => controller?.abort(), Math.max(0, deadline + BACKGROUND_MARGIN_MS - serverNow()))
  }

  const watch = (login: CodexLogin) => {
    watching.current?.abort()
    const controller = new AbortController()
    watching.current = controller
    const { signal } = controller
    void (async () => {
      let delay = RETRY_MS
      let failures = 0
      while (!signal.aborted) {
        try {
          for await (const snapshot of client.modelProviders.watchCodexLogin({
            providerId: provider.providerId,
            loginId: login.loginId,
            signal,
          })) {
            if (signal.aborted) return
            current.current = snapshot
            dispatch({ type: "snapshot", login: snapshot })
            delay = RETRY_MS
            failures = 0
            if (isTerminal(snapshot.state)) {
              refresh()
              return
            }
            // Its expiry may be known only now.
            if (abandoned.current) limitBackground()
          }
        } catch (error) {
          if (signal.aborted) return
          // Another attempt replaced this one: it is over for this dialog.
          if (isApiError(error, "not_found")) {
            dispatch({ type: "snapshot", login: { ...login, state: "failed", error: "" } })
            refresh()
            return
          }
        }
        if (signal.aborted) return
        failures++
        // Nobody looks any more: a few failures in a row are enough.
        if (abandoned.current && failures >= BACKGROUND_MAX_FAILURES) {
          refresh()
          return
        }
        dispatch({ type: "lost" })
        await wait(delay, signal)
        delay = Math.min(delay * 2, RETRY_MAX_MS)
      }
    })()
  }

  const [startError, setStartError] = useState<unknown>(null)
  /**
   * Starts over with the attempt `request` brings (a new one, or one
   * already running): it is followed, and canceled when Cancel was pressed
   * or the dialog closed while the request was under way.
   */
  const begin = async (request: () => Promise<CodexLogin>, refusalOf: (error: unknown) => LoginRefusal | null) => {
    // The earlier attempt is no longer followed.
    watching.current?.abort()
    watching.current = null
    current.current = null
    cancelPending.current = false
    const mine = ++starts.current
    startedAt.current = serverNow()
    dispatch({ type: "start" })
    setStartError(null)
    try {
      const login = await request()
      if (mine !== starts.current) return
      current.current = login
      dispatch({ type: "started", login })
      refresh()
      if (isTerminal(login.state)) return
      watch(login)
      // Cancel was pressed, or the dialog closed, while the request was under way.
      if (cancelPending.current || abandoned.current) void cancelLogin(login)
      if (abandoned.current) limitBackground()
    } catch (error) {
      if (mine !== starts.current) return
      const refusal = refusalOf(error)
      if (refusal === null) setStartError(error)
      dispatch({ type: "refused", refusal: refusal ?? "other" })
      refresh()
    }
  }
  return {
    flow,
    startError,
    start: () => begin(() => client.modelProviders.startCodexLogin({ providerId: provider.providerId }), (error) => loginRefusal(error, provider, worker)),
    /**
     * Follows the attempt in flight (the provider's loginId), which a page
     * left running: as a started one, from its current state.
     */
    resume: (loginId: string) =>
      begin(
        () => client.modelProviders.getCodexLogin({ providerId: provider.providerId, loginId }),
        (error) => (isApiError(error, "not_found") ? "gone" : null),
      ),
    /** Asks for the attempt to end; the watch brings the outcome. Pressed during the start, it is sent once that returns. */
    cancel: async () => {
      if (flow.phase === "starting") {
        cancelPending.current = true
        dispatch({ type: "cancelRequested" })
        return
      }
      if (flow.phase !== "attempt" || isTerminal(flow.login.state)) return
      await cancelLogin(flow.login)
    },
    /** The dialog is open (again: a strict-mode remount runs its cleanup once first). */
    keep: () => {
      abandoned.current = false
    },
    /**
     * The dialog closed: a running attempt is canceled and followed to its
     * end in the background, for a while; otherwise nothing is followed any more.
     */
    abandon: () => {
      abandoned.current = true
      const login = current.current
      if (login && !isTerminal(login.state)) {
        void cancelLogin(login)
        limitBackground()
      } else if (login) watching.current?.abort()
    },
  }
}

/**
 * The login dialog of a ChatGPT provider. Opening it starts a login on the
 * bound worker, or with `loginId` follows the attempt in flight that a page
 * left running; it shows the page to open and the code to enter there,
 * with the time left on the code, and follows the attempt to its end.
 * Closing it while the attempt runs cancels it.
 */
export function CodexLoginDialog({
  provider,
  worker,
  loginId,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  provider: ModelProvider
  worker: Worker | undefined
  /** The attempt in flight to reopen (the provider's codexLoginId); unset to start one. */
  loginId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
        {/* Mounted while open: every opening is a new attempt. */}
        {open && <LoginContent provider={provider} worker={worker} loginId={loginId} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function LoginContent({
  provider,
  worker,
  loginId,
  onClose,
}: {
  provider: ModelProvider
  worker: Worker | undefined
  loginId: string | undefined
  onClose: () => void
}) {
  const { t } = useTranslation()
  const login = useCodexLoginFlow(provider, worker)
  const started = useRef(false)
  // Started (or reopened) once per opening (a strict-mode remount keeps the ref).
  useEffect(() => {
    if (started.current) return
    started.current = true
    void (loginId ? login.resume(loginId) : login.start())
  })
  // Closing (the dialog's own close, Escape, a click outside) cancels a running attempt.
  const latest = useRef(login)
  useEffect(() => {
    latest.current = login
  })
  useEffect(() => {
    latest.current.keep()
    return () => latest.current.abandon()
  }, [])
  const awaiting = login.flow.phase === "attempt" && login.flow.login.state === "awaiting_user"
  const now = useSeconds(awaiting, serverNow, 1000)
  const step = loginStep(login.flow, now)
  const workerName = worker?.name ?? provider.codexWorkerId
  const ended = step.kind === "failed" || step.kind === "canceled" || step.kind === "expired" || step.kind === "refused"

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("providers.login.title")}</DialogTitle>
        <DialogDescription>{t("providers.login.description", { name: provider.name, worker: workerName })}</DialogDescription>
      </DialogHeader>
      <DialogBody className="min-h-24 justify-center" data-codex-login={step.kind}>
        <LoginBody step={step} provider={provider} workerName={workerName} startError={login.startError} />
        {login.flow.phase === "attempt" && login.flow.reconnecting && (
          <p className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400" data-codex-login-reconnecting>
            <Spinner className="size-3" aria-hidden />
            {t("providers.login.reconnecting")}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {step.kind === "succeeded" ? (
          <Button onClick={onClose}>{t("providers.login.done")}</Button>
        ) : ended ? (
          <>
            <DialogClose asChild>
              <Button variant="outline">{t("common.close")}</Button>
            </DialogClose>
            <Button onClick={() => void login.start()}>{t("common.tryAgain")}</Button>
          </>
        ) : (
          <Button variant="outline" disabled={step.kind === "canceling"} onClick={() => void login.cancel()}>
            {t("providers.login.cancel")}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

function LoginBody({
  step,
  provider,
  workerName,
  startError,
}: {
  step: LoginStep
  provider: ModelProvider
  workerName: string
  startError: unknown
}) {
  const { t } = useTranslation()
  const pending = (text: string) => (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner aria-hidden />
      {text}
    </p>
  )
  const failure = (text: string) => (
    <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  )
  switch (step.kind) {
    case "idle":
    case "starting":
      return pending(t("providers.login.starting", { worker: workerName }))
    case "refused":
      if (step.refusal === "other" && startError) return failure(errorMessage(startError))
      return failure(t(`providers.login.refused.${step.refusal}`, { worker: workerName }))
    case "awaiting":
      return <AwaitingCode step={step} />
    case "canceling":
      return pending(t("providers.login.canceling"))
    case "succeeded": {
      const email = provider.codexAccount?.state === "logged_in" ? provider.codexAccount.email : ""
      return (
        <p role="status" className="flex items-center gap-2 text-sm">
          <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
          {email ? t("providers.login.succeededAs", { email }) : t("providers.login.succeeded")}
        </p>
      )
    }
    case "failed":
      return failure(step.error ? t("providers.login.failedReason", { reason: step.error }) : t("providers.login.failed"))
    case "canceled":
      return <p className="text-sm text-muted-foreground">{t("providers.login.canceled")}</p>
    case "expired":
      return (
        <p className="flex items-start gap-2 text-sm text-amber-700 dark:text-amber-400">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t("providers.login.expired")}
        </p>
      )
  }
}

/** The page to open, the code to enter there (with a copy button) and the time left on it. */
function AwaitingCode({ step }: { step: Extract<LoginStep, { kind: "awaiting" }> }) {
  const { t } = useTranslation()
  const { state, copy } = useCopy(2_000)
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">{t("providers.login.steps")}</p>
      <a
        href={step.verificationUrl}
        target="_blank"
        rel="noreferrer noopener"
        className="flex min-w-0 items-center gap-1.5 font-mono text-sm break-all text-foreground underline underline-offset-4 hover:text-foreground/80"
        data-codex-login-url
      >
        <span className="min-w-0">{step.verificationUrl}</span>
        <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden />
      </a>
      <div className="flex items-center gap-2">
        <span className="sr-only">{t("providers.login.code")}</span>
        <code
          className="border bg-muted/50 px-3 py-1.5 font-mono text-xl font-semibold tracking-[0.2em] select-all"
          data-codex-login-code
        >
          {step.userCode}
        </code>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={state === "copied" ? t("providers.login.codeCopied") : t("providers.login.copyCode")}
          title={t("providers.login.copyCode")}
          onClick={() => void copy(step.userCode)}
        >
          {state === "copied" ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
      {Number.isFinite(step.secondsLeft) && (
        <p className={cn("text-xs text-muted-foreground tabular-nums", step.secondsLeft <= 60 && "text-amber-700 dark:text-amber-400")} data-codex-login-countdown>
          {t("providers.login.expiresIn", { time: formatCountdown(step.secondsLeft) })}
        </p>
      )}
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3" aria-hidden />
        {t("providers.login.waiting")}
      </p>
      <p className="text-xs text-muted-foreground">{t("providers.login.closeCancels")}</p>
    </div>
  )
}

/** Confirms a logout of a ChatGPT provider's account, and says why one was refused. */
export function CodexLogoutDialog({
  provider,
  worker,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  provider: ModelProvider
  worker: Worker | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  const { t } = useTranslation()
  const client = useClient()
  const queryClient = useQueryClient()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const workerName = worker?.name ?? provider.codexWorkerId
  const refusal = error === null ? null : logoutRefusal(error, provider)
  const logout = async () => {
    setPending(true)
    setError(null)
    try {
      const updated = await client.modelProviders.logoutCodex({ providerId: provider.providerId })
      queryClient.setQueryData<ModelProvider[]>(queryKeys.modelProviders, (list) =>
        list?.map((p) => (p.providerId === updated.providerId ? updated : p)),
      )
      onOpenChange(false)
    } catch (e) {
      setError(e)
    } finally {
      setPending(false)
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setError(null)
        onOpenChange(next)
      }}
    >
      <DialogContent showCloseButton={false} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t("providers.logout.title")}</DialogTitle>
          <DialogDescription>{t("providers.logout.description", { name: provider.name, worker: workerName })}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {error !== null && (
            <p role="alert" className="text-sm text-destructive" data-codex-logout-error={refusal ?? "error"}>
              {refusal ? t(`providers.logout.refused.${refusal}`, { worker: workerName }) : errorMessage(error)}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{t("common.cancel")}</Button>
          </DialogClose>
          <Button variant="destructive" disabled={pending} onClick={() => void logout()}>
            {pending && <Spinner aria-label={t("providers.logout.loggingOut")} />}
            {t("providers.logout.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
