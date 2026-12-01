// The address the control plane dials for a listen-mode machine, with the
// DialAddress rules of machine.proto: an absolute http or https URL with a
// host (a name, an IPv4 address or a bracketed IPv6 address) and an
// optional port; no user info, query or fragment; the path empty or "/";
// at most 2048 bytes. The server is the authority; the dialog and the
// devices page check the same rules first, and the mock enforces them.

import { i18n } from "@/i18n/i18n"

import type { Checked } from "./validation"

/** UTF-8 bytes. */
export const DIAL_ADDRESS_MAX_BYTES = 2048

/** The ports `circus join --listen` listens on unless told otherwise. */
export const DEFAULT_LISTEN_PORTS = { daemon: 28286, worker: 28287 } as const

export const dialSchemes = ["https", "http"] as const
export type DialScheme = (typeof dialSchemes)[number]

export const isDialScheme = (value: string): value is DialScheme => (dialSchemes as readonly string[]).includes(value)

/** An address in its parts, as the dialog's fields hold them. */
export interface DialAddressParts {
  scheme: DialScheme
  /** A name, an IPv4 address, or an IPv6 address without brackets. */
  host: string
  /** Empty for the scheme's default port. */
  port: string
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length

const accept = (value: string): Checked => ({ ok: true, value })
const refuse = (problem: string): Checked => ({ ok: false, problem })

// Host names: dot-separated labels of letters, digits, "-" and "_" (some
// internal names have one), with an optional final dot. IPv4 addresses
// match too.
const HOST_NAME = /^(?=.{1,253}\.?$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?$/
// An IPv6 address's characters, with at least two colons; an embedded IPv4
// tail is allowed. No zone: a zone can't be dialed from another machine.
const IPV6 = /^(?=.*:.*:)[0-9A-Fa-f:.]{2,45}$/
const PORT = /^[0-9]{1,5}$/

/** Whether `port` is a port number from 1 to 65535 (digits only). */
export const isPort = (port: string) => PORT.test(port) && Number(port) >= 1 && Number(port) <= 65535

/**
 * Checks a port field: digits for a port from 1 to 65535. Empty is
 * refused unless `optional` (an address's port, where it means the
 * scheme's default).
 */
export function checkPort(raw: string, { optional = false }: { optional?: boolean } = {}): string | null {
  const port = raw.trim()
  if (port === "") return optional ? null : i18n.t("validation.portRequired")
  return isPort(port) ? null : i18n.t("validation.portInvalid")
}

/** Strips the brackets of an IPv6 address typed with them. */
const unbracket = (host: string) => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host)

/**
 * Checks a host field: a host name, an IPv4 address, or an IPv6 address
 * (with or without brackets). A port typed into it gets a message of its
 * own. The value is the host without brackets, trimmed.
 */
export function checkDialHost(raw: string): Checked {
  const host = raw.trim()
  if (host === "") return refuse(i18n.t("validation.dialHostRequired"))
  const bare = unbracket(host)
  if (IPV6.test(bare)) return accept(bare)
  if (host.startsWith("[")) return refuse(i18n.t("validation.dialHostInvalid"))
  const colon = host.lastIndexOf(":")
  if (colon > 0 && HOST_NAME.test(host.slice(0, colon)) && isPort(host.slice(colon + 1))) {
    return refuse(i18n.t("validation.dialHostPort"))
  }
  return HOST_NAME.test(host) ? accept(host) : refuse(i18n.t("validation.dialHostInvalid"))
}

/** The URL of an address's parts (each assumed checked): IPv6 hosts in brackets, no port when empty. */
export function dialAddressOf({ scheme, host, port }: DialAddressParts): string {
  const bare = unbracket(host.trim())
  const authority = bare.includes(":") ? `[${bare}]` : bare
  const p = port.trim()
  return `${scheme}://${authority}${p ? `:${p}` : ""}`
}

/** An address split at its scheme, authority and the rest. */
const URL_SHAPE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(.*)$/s

/**
 * Checks a whole address with the DialAddress rules. The value is the
 * address trimmed, its scheme in lower case.
 */
export function checkDialAddress(raw: string): Checked {
  const address = raw.trim()
  if (address === "") return refuse(i18n.t("validation.dialAddressRequired"))
  if (utf8Length(address) > DIAL_ADDRESS_MAX_BYTES) {
    return refuse(i18n.t("validation.dialAddressTooLong", { max: DIAL_ADDRESS_MAX_BYTES }))
  }
  const match = URL_SHAPE.exec(address)
  const scheme = match?.[1].toLowerCase()
  if (!match || !scheme || !isDialScheme(scheme)) return refuse(i18n.t("validation.dialAddressScheme"))
  const [, , authority, rest] = match
  if (authority.includes("@")) return refuse(i18n.t("validation.dialAddressUserInfo"))
  if (rest !== "" && rest !== "/") return refuse(i18n.t("validation.dialAddressPath"))
  const hostPort = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(authority)
  if (!hostPort) return refuse(i18n.t("validation.dialAddressHost"))
  const [, host, port] = hostPort
  if (port !== undefined && !isPort(port)) return refuse(i18n.t("validation.portInvalid"))
  const bare = unbracket(host)
  const validHost = host.startsWith("[") ? IPV6.test(bare) : HOST_NAME.test(host)
  if (!validHost) return refuse(i18n.t("validation.dialAddressHost"))
  return accept(`${scheme}${address.slice(scheme.length)}`)
}

/** An address's parts; null for an address the rules refuse. */
export function dialAddressParts(address: string): DialAddressParts | null {
  const checked = checkDialAddress(address)
  if (!checked.ok) return null
  const [, scheme, authority] = URL_SHAPE.exec(checked.value)!
  const [, host, port = ""] = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(authority)!
  return { scheme: scheme as DialScheme, host: unbracket(host), port }
}

/**
 * Whether a host is this machine's own (a loopback name or address), where
 * plain http keeps the pairing token off the network.
 */
export function isLoopbackHost(host: string): boolean {
  const h = unbracket(host.trim()).toLowerCase().replace(/\.$/, "")
  return h === "localhost" || h.endsWith(".localhost") || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === "::1"
}
