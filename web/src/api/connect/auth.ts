import { createClient, type Transport } from "@connectrpc/connect"
import {
  AuthService as AuthServiceDesc,
  Language as ProtoLanguage,
  TextSize as ProtoTextSize,
  Theme as ProtoTheme,
  User_Role,
  type LoginMethods as ProtoLoginMethods,
  type UpdateSettingsRequestSchema,
  type User as ProtoUser,
  type WhoAmIResponse,
} from "@circus/proto/circus/v1/auth_pb"
import type { MessageInitShape } from "@bufbuild/protobuf"

import type { AuthService, AuthState, LoginMethods, Role, SettingsChange, User } from "@/api/types"
import type { LanguagePreference } from "@/i18n/language"
import { DEFAULT_APPEARANCE, type TextSize, type Theme } from "@/settings/appearance"
import { clampCodeFontSize } from "@/settings/code-font"

import { call, malformed } from "./call"

/** Anything but a super user gets the least privilege. */
export const toRole = (role: User_Role): Role => (role === User_Role.SUPER ? "super" : "user")

// The appearance enums both ways. The server always sends a concrete value;
// an unspecified or unknown one reads as the default.
const THEMES: [Theme, ProtoTheme][] = [
  ["system", ProtoTheme.SYSTEM],
  ["light", ProtoTheme.LIGHT],
  ["dark", ProtoTheme.DARK],
]
const LANGUAGES: [LanguagePreference, ProtoLanguage][] = [
  ["system", ProtoLanguage.SYSTEM],
  ["en", ProtoLanguage.EN],
  ["zh-CN", ProtoLanguage.ZH_CN],
]
const TEXT_SIZES: [TextSize, ProtoTextSize][] = [
  ["small", ProtoTextSize.SMALL],
  ["medium", ProtoTextSize.MEDIUM],
  ["large", ProtoTextSize.LARGE],
]
const fromProto = <T, P>(pairs: [T, P][], value: P, fallback: T): T => pairs.find(([, p]) => p === value)?.[0] ?? fallback
const toProto = <T, P>(pairs: [T, P][], value: T): P => pairs.find(([v]) => v === value)![1]

function toUser(user: ProtoUser | undefined, rpc: string): User {
  if (!user) throw malformed(rpc)
  const d = DEFAULT_APPEARANCE
  return {
    userId: user.userId,
    email: user.email,
    role: toRole(user.role),
    developerMode: user.developerMode,
    autoArchiveDays: user.autoArchiveDays,
    displayName: user.displayName,
    theme: fromProto(THEMES, user.theme, d.theme),
    language: fromProto(LANGUAGES, user.language, d.language),
    codeFontFamily: user.codeFontFamily === "" ? null : user.codeFontFamily,
    codeFontSize: user.codeFontSize === 0 ? d.codeFontSize : clampCodeFontSize(user.codeFontSize),
    terminalFontFamily: user.terminalFontFamily === "" ? null : user.terminalFontFamily,
    terminalFontSize: user.terminalFontSize === 0 ? 0 : clampCodeFontSize(user.terminalFontSize),
    interfaceSize: fromProto(TEXT_SIZES, user.uiSize, d.interfaceSize),
    contentSize: fromProto(TEXT_SIZES, user.contentSize, d.contentSize),
  }
}

/** The request for a change: only what it sets; a family of null is the empty string, the default. */
export function toSettingsRequest(change: SettingsChange): MessageInitShape<typeof UpdateSettingsRequestSchema> {
  const req: MessageInitShape<typeof UpdateSettingsRequestSchema> = {
    developerMode: change.developerMode,
    autoArchiveDays: change.autoArchiveDays,
    displayName: change.displayName,
    codeFontSize: change.codeFontSize,
    terminalFontSize: change.terminalFontSize,
  }
  if (change.theme !== undefined) req.theme = toProto(THEMES, change.theme)
  if (change.language !== undefined) req.language = toProto(LANGUAGES, change.language)
  if (change.codeFontFamily !== undefined) req.codeFontFamily = change.codeFontFamily ?? ""
  if (change.terminalFontFamily !== undefined) req.terminalFontFamily = change.terminalFontFamily ?? ""
  if (change.interfaceSize !== undefined) req.uiSize = toProto(TEXT_SIZES, change.interfaceSize)
  if (change.contentSize !== undefined) req.contentSize = toProto(TEXT_SIZES, change.contentSize)
  return req
}

function toMethods(methods: ProtoLoginMethods | undefined): LoginMethods {
  const out: LoginMethods = { password: methods?.password ?? false }
  if (methods?.oidc) out.oidc = { displayName: methods.oidc.displayName }
  return out
}

export function toAuthState(res: WhoAmIResponse): AuthState {
  switch (res.state.case) {
    case "needsSetup":
      return { kind: "needs_setup", methods: toMethods(res.methods) }
    case "signedOut":
      return { kind: "signed_out", methods: toMethods(res.methods) }
    case "user":
      return { kind: "signed_in", user: toUser(res.state.value, "WhoAmI") }
    default:
      throw malformed("WhoAmI")
  }
}

/** The auth service of a real control plane, over Connect. */
export function createConnectAuth(transport: Transport): AuthService {
  const client = createClient(AuthServiceDesc, transport)
  return {
    whoAmI: () => call(async () => toAuthState(await client.whoAmI({}))),
    setup: (req) => call(async () => toUser((await client.setup(req)).user, "Setup")),
    login: (req) => call(async () => toUser((await client.login(req)).user, "Login")),
    logout: () => call(async () => void (await client.logout({}))),
    updateSettings: (change) =>
      call(async () => toUser((await client.updateSettings(toSettingsRequest(change))).user, "UpdateSettings")),
  }
}
