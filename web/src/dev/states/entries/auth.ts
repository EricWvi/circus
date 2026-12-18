import type { Play } from "../play"
import type { Entry } from "../registry"

async function signInWith(p: Play, password: string) {
  await p.type("textbox", p.t("auth.email"), "eric@example.com")
  await p.fill(await p.field(p.t("auth.password")), password)
  await p.click("button", p.t("auth.signIn"))
}

async function setupFields(p: Play, fields: { name?: string; email?: string; password?: string; confirm?: string }) {
  if (fields.name !== undefined) await p.type("textbox", p.t("auth.displayName"), fields.name)
  if (fields.email !== undefined) await p.type("textbox", p.t("auth.email"), fields.email)
  if (fields.password !== undefined) await p.fill(await p.field(p.t("auth.password")), fields.password)
  if (fields.confirm !== undefined) await p.fill(await p.field(p.t("auth.confirmPassword")), fields.confirm)
  await p.click("button", p.t("auth.createAccount"))
}

export const authEntries: Entry[] = [
  {
    id: "auth.login",
    category: "auth",
    title: { en: "Sign-in page", zh: "登录页" },
    description: {
      en: "The sign-in form with every error it shows, the OIDC button and the providers not offered yet.",
      zh: "登录表单，包括它显示的各种错误、OIDC 按钮和尚未开放的登录方式。",
    },
    account: "signedOut",
    route: "/login",
    keys: [
      "auth.email",
      "auth.password",
      "auth.signIn",
      "auth.or",
      "auth.continueWith",
      "auth.signInWith",
      "auth.notAvailableYet",
      "auth.enterEmailAndPassword",
      "auth.errors.wrongCredentials",
      "auth.errors.tooManyAttempts",
      "auth.errors.emailUnverified",
      "auth.errors.providerFailed",
    ],
    subStates: [
      {
        id: "providers",
        title: { en: "Providers not offered yet", zh: "尚未开放的登录方式" },
        play: async (p) => {
          await p.click("button", p.t("auth.signInWith", { provider: "GitHub" }))
          await p.findText(p.t("auth.notAvailableYet"))
        },
      },
      {
        id: "missing",
        title: { en: "Empty fields", zh: "字段为空" },
        play: async (p) => {
          // The mock fills in the seeded account; clear it first.
          await p.type("textbox", p.t("auth.email"), "")
          await p.fill(await p.field(p.t("auth.password")), "")
          await p.click("button", p.t("auth.signIn"))
          await p.findText(p.t("auth.enterEmailAndPassword"))
        },
      },
      {
        id: "wrong",
        title: { en: "Wrong credentials", zh: "邮箱或密码错误" },
        play: async (p) => {
          await signInWith(p, "wrong")
          await p.findText(p.t("auth.errors.wrongCredentials"))
        },
      },
      {
        id: "tooMany",
        title: { en: "Too many attempts", zh: "尝试次数过多" },
        play: async (p) => {
          await signInWith(p, "wrong")
          for (let i = 0; i < 5; i++) {
            const button = await p.find("button", p.t("auth.signIn"))
            await p.until("the sign-in to finish", () => !(button as HTMLButtonElement).disabled)
            await p.findText(p.t("auth.errors.wrongCredentials"))
            await p.clickOn(button, `sign in again (${i + 2})`)
          }
          await p.findText(p.t("auth.errors.tooManyAttempts"))
        },
      },
      { id: "oidcUnverified", title: { en: "Provider: email not verified", zh: "提供方：邮箱未验证" }, route: "/login?error=email_unverified" },
      { id: "oidcTooMany", title: { en: "Provider: too many attempts", zh: "提供方：尝试次数过多" }, route: "/login?error=too_many_attempts" },
      { id: "oidcFailed", title: { en: "Provider sign-in failed", zh: "提供方登录失败" }, route: "/login?error=oidc_failed" },
      { id: "noOidc", title: { en: "Without OIDC", zh: "未配置 OIDC" }, presets: ["nooidc"] },
    ],
  },
  {
    id: "auth.setup",
    category: "auth",
    title: { en: "First-run setup", zh: "初始化" },
    description: {
      en: "Creating the super user on an uninitialized server: the setup link's states, the form and its checks, and provider errors.",
      zh: "在未初始化的服务器上创建超级用户：初始化链接的各种状态、表单及其校验、提供方错误。",
    },
    account: "none",
    route: "/setup?token=dev-setup-token",
    keys: [
      "auth.displayName",
      "auth.displayNameHint",
      "auth.email",
      "auth.password",
      "auth.confirmPassword",
      "auth.createAccount",
      "auth.continueWith",
      "auth.or",
      "auth.openSetupLink",
      "auth.errors.invalidSetupLink",
      "auth.alreadySetUpSignIn",
      "auth.errors.setupProviderFailed",
      "auth.passwordsDontMatch",
      "validation.displayNameRequired",
      "validation.emailInvalid",
      "validation.passwordTooShort",
    ],
    subStates: [
      { id: "noOidc", title: { en: "Without OIDC", zh: "未配置 OIDC" }, presets: ["nooidc"] },
      { id: "noToken", title: { en: "No setup link", zh: "没有初始化链接" }, route: "/setup" },
      { id: "invalidToken", title: { en: "Invalid link", zh: "链接无效" }, route: "/setup?error=invalid_token" },
      {
        id: "alreadySetUp",
        title: { en: "Already set up", zh: "已经初始化" },
        account: "signedOut",
        route: "/setup",
      },
      { id: "failedNoToken", title: { en: "Provider failed, no link", zh: "提供方失败且没有链接" }, route: "/setup?error=oidc_failed" },
      {
        id: "failedForm",
        title: { en: "Provider failed, with the form", zh: "提供方失败，表单仍可用" },
        route: "/setup?token=dev-setup-token&error=oidc_failed",
      },
      {
        id: "nameRequired",
        title: { en: "Name missing", zh: "缺少名字" },
        play: async (p) => {
          // First a name of control characters only, which is refused too.
          await setupFields(p, { name: "\u0007" })
          await p.findText(p.t("validation.displayNameControlChars"))
          await setupFields(p, { name: "" })
          await p.findText(p.t("validation.displayNameRequired"))
        },
      },
      {
        id: "emailInvalid",
        title: { en: "Invalid email", zh: "邮箱无效" },
        play: async (p) => {
          await setupFields(p, { name: "Eric", email: "" })
          await p.findText(p.t("validation.emailRequired"))
          await setupFields(p, { email: "eric@" })
          await p.findText(p.t("validation.emailInvalid"))
        },
      },
      {
        id: "passwordShort",
        title: { en: "Password too short", zh: "密码太短" },
        play: async (p) => {
          await setupFields(p, { name: "Eric", email: "eric@example.com", password: "long".repeat(40) })
          await p.findText(p.tp("validation.passwordTooLong"))
          await setupFields(p, { password: "short" })
          await p.findText(p.tp("validation.passwordTooShort"))
        },
      },
      {
        id: "mismatch",
        title: { en: "Passwords differ", zh: "两次密码不一致" },
        play: async (p) => {
          await setupFields(p, { name: "Eric", email: "eric@example.com", password: "circus-pass", confirm: "other-pass" })
          await p.findText(p.t("auth.passwordsDontMatch"))
        },
      },
    ],
  },
]
