import { useState, type FormEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { useSearchParams } from "react-router"

import { authErrorMessage } from "@/api/auth-messages"
import { useAuth, useLogin, useOidcLogin } from "@/api/hooks"
import { AuthCard, FormError, OidcButton, OrDivider } from "@/components/auth/auth-card"
import { GitHubMark, GoogleMark } from "@/components/auth/brand-marks"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useQuietAutoFocus } from "@/hooks/use-quiet-autofocus"
import { useRedirectErrorCode } from "@/hooks/use-redirect-error"
import { loginRedirectError } from "@/lib/auth-errors"
import { safeNext } from "@/lib/auth-redirect"

/** Why sign-in failed, kept as the cause so its text follows the language. */
type LoginProblem =
  | { kind: "redirect"; code: string }
  | { kind: "missing_fields" }
  | { kind: "failed"; error: unknown }

// The mock fills in its seeded super user (src/api/mock/state.ts) to save
// typing. VITE_CIRCUS_BACKEND is a constant in the bundle, so a server build
// keeps only the empty branch and none of these strings.
const MOCK_ACCOUNT =
  import.meta.env.VITE_CIRCUS_BACKEND === "mock"
    ? { email: "eric@example.com", password: "circus" }
    : { email: "", password: "" }

export function LoginPage() {
  const { t } = useTranslation()
  const auth = useAuth()
  const methods = auth.data?.kind === "signed_out" ? auth.data.methods : undefined
  const [params] = useSearchParams()
  const login = useLogin()
  const oidcLogin = useOidcLogin()
  const quietAutoFocus = useQuietAutoFocus()
  const redirectError = useRedirectErrorCode()
  const [email, setEmail] = useState(MOCK_ACCOUNT.email)
  const [password, setPassword] = useState(MOCK_ACCOUNT.password)
  const [problem, setProblem] = useState<LoginProblem | null>(() =>
    redirectError ? { kind: "redirect", code: redirectError } : null,
  )
  const error =
    problem === null
      ? null
      : problem.kind === "redirect"
        ? loginRedirectError(problem.code)
        : problem.kind === "missing_fields"
          ? t("auth.enterEmailAndPassword")
          : authErrorMessage(problem.error)
  const failed = (e: unknown) => setProblem({ kind: "failed", error: e })

  // On success the auth guard moves the user on to `next`.
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (email.trim() === "" || password === "") {
      setProblem({ kind: "missing_fields" })
      return
    }
    setProblem(null)
    login.mutate({ email, password }, { onError: failed })
  }

  const continueWithOidc = () => {
    setProblem(null)
    const next = safeNext(params.get("next"))
    oidcLogin.mutate(next === "/" ? undefined : next, { onError: failed })
  }

  const edit = (set: (value: string) => void) => (value: string) => {
    set(value)
    setProblem(null)
  }
  const pending = login.isPending || oidcLogin.isPending

  return (
    <AuthCard>
      <form onSubmit={submit} noValidate className="flex flex-col gap-5">
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor="email">{t("auth.email")}</FieldLabel>
            <Input
              id="email"
              {...quietAutoFocus}
              name="email"
              type="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={email}
              onChange={(e) => edit(setEmail)(e.target.value)}
              aria-invalid={error !== null && email.trim() === "" ? true : undefined}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="password">{t("auth.password")}</FieldLabel>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => edit(setPassword)(e.target.value)}
              aria-invalid={error !== null && password === "" ? true : undefined}
            />
          </Field>
        </FieldGroup>
        <FormError>{error}</FormError>
        <Button type="submit" className="w-full" disabled={pending}>
          {login.isPending && <Spinner aria-label={t("auth.signingIn")} />}
          {t("auth.signIn")}
        </Button>
      </form>
      <OrDivider />
      {/* One row of icon buttons; the names are in their tooltips. */}
      <div className="flex justify-center gap-2">
        {methods?.oidc && (
          <OidcButton
            compact
            displayName={methods.oidc.displayName}
            pending={oidcLogin.isPending}
            disabled={login.isPending}
            onClick={continueWithOidc}
          />
        )}
        <UnavailableProvider name="GitHub">
          <GitHubMark />
        </UnavailableProvider>
        <UnavailableProvider name="Google">
          <GoogleMark />
        </UnavailableProvider>
      </div>
    </AuthCard>
  )
}

/**
 * A sign-in provider that is planned but not offered yet. A click opens the
 * tooltip too (tooltips normally close on click), so it still explains.
 */
function UnavailableProvider({ name, children }: { name: string; children: ReactNode }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon-lg"
          aria-label={t("auth.signInWith", { provider: name })}
          aria-disabled="true"
          onClick={(event) => {
            // Keeps the tooltip's own close-on-click from running.
            event.preventDefault()
            setOpen(true)
          }}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}>
        {t("auth.notAvailableYet")}
      </TooltipContent>
    </Tooltip>
  )
}
