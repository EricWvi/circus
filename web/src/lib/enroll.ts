// Adding a machine from the Web UI: the install-and-join command for an
// enrollment link, the platforms the release ships, and what to say when a
// link can't be issued.

import { DEFAULT_LISTEN_PORTS } from "@/api/dial-address"
import { errorMessage, isApiError } from "@/api/errors"
import type { EnrollRole } from "@/api/types"
import { sameIdentityName } from "@/api/validation"
import { i18n } from "@/i18n/i18n"

/** Release targets of the circus CLI (`.github/workflows/release.yml`). */
export const platforms = ["linux-amd64", "linux-arm64", "darwin-arm64", "darwin-amd64"] as const
export type Platform = (typeof platforms)[number]

export const isPlatform = (value: string): value is Platform =>
  (platforms as readonly string[]).includes(value)

export const DEFAULT_PLATFORM: Platform = "linux-amd64"

/** The subset of `navigator` used to guess the platform. */
export interface NavigatorHints {
  userAgent?: string
  userAgentData?: { platform?: string }
}

/**
 * The platform this browser runs on, as far as `navigator` tells without
 * asking: User-Agent Client Hints when available, else the User-Agent
 * string. Macs whose architecture is unknown (Safari and Firefox report
 * "Intel" on every Mac) count as Apple Silicon; anything else unknown,
 * Windows and phones included, falls back to Linux x86_64.
 */
export function detectPlatform(nav: NavigatorHints | undefined): Platform {
  const hinted = nav?.userAgentData?.platform?.toLowerCase()
  const ua = nav?.userAgent?.toLowerCase() ?? ""
  const os = hinted || ua
  const arm = /\b(aarch64|arm64|armv8)/.test(ua)
  if (/android|iphone|ipad/.test(ua)) return DEFAULT_PLATFORM
  if (os.includes("mac")) return "darwin-arm64"
  if (os.includes("linux")) return arm ? "linux-arm64" : "linux-amd64"
  return DEFAULT_PLATFORM
}

/** The subset of User-Agent Client Hints that names the CPU architecture. */
export interface HighEntropyHints {
  userAgentData?: {
    platform?: string
    getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string }>
  }
}

/**
 * Refines `detectPlatform` with the architecture from the high-entropy
 * client hints (Chromium only). Resolves to null when they say nothing more.
 */
export async function detectArchitecture(nav: HighEntropyHints | undefined): Promise<Platform | null> {
  const data = nav?.userAgentData
  if (!data?.getHighEntropyValues) return null
  const os = data.platform?.toLowerCase() ?? ""
  const prefix = os.includes("mac") ? "darwin" : os.includes("linux") ? "linux" : null
  if (!prefix) return null
  try {
    const { architecture } = await data.getHighEntropyValues(["architecture", "bitness"])
    if (architecture === "arm") return `${prefix}-arm64`
    if (architecture === "x86") return `${prefix}-amd64`
  } catch {
    // Hints can be refused; the first guess stands.
  }
  return null
}

/** Released builds have semver tags; anything else ("dev") has no download. */
export const isReleaseVersion = (version: string) =>
  /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)

const MINUTE = 60_000

/** How long the server's links last (`auth.DefaultEnrollTTL`). */
export const ENROLL_LINK_TTL_MS = 60 * MINUTE

/**
 * When a link received at `now` expires by this browser's clock. The
 * server's expiry is in its own clock; if that puts it in the past or
 * further away than a link lasts, the clocks disagree, and the link is
 * taken to last its usual time from now.
 */
export function localDeadline(expiresUnixMs: number, now: number): number {
  const left = expiresUnixMs - now
  return left > 0 && left <= ENROLL_LINK_TTL_MS + MINUTE ? expiresUnixMs : now + ENROLL_LINK_TTL_MS
}

const RELEASES = "https://github.com/EricWvi/circus/releases/download"

/** Quotes a string for a POSIX shell. */
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * The first step of a setup command for a release: unless
 * ~/.local/bin/circus already is the server's version, download the
 * matching CLI to a temporary file and unpack it there (so a machine set
 * up before skips the download, and one with another version gets the
 * server's).
 */
function downloadStep(serverVersion: string, platform: Platform): string {
  const archive = `${RELEASES}/${serverVersion}/circus-${serverVersion}-${platform}.tar.gz`
  return [
    `[ "$(~/.local/bin/circus version 2>/dev/null)" = ${serverVersion} ] || {`,
    `    mkdir -p ~/.local/bin && t="$(mktemp)" &&`,
    `    curl -fsSL -o "$t" ${archive} &&`,
    `    tar -xzf "$t" -C ~/.local/bin circus && rm -f "$t"`,
    `  }`,
  ].join("\n")
}

/**
 * A setup command's steps as one chain for a POSIX shell, where each step
 * runs only if the one before succeeded: for a release, the download
 * (downloadStep), then `join` with `joinArgs` (after the CLI); then, when
 * it sets up a device, the daemon installed as a service of the user's,
 * and when it sets up a worker, the worker installed as one (`circus
 * worker install` downloads the worker package of the same release and
 * needs Node.js 24 or later). Both services start at boot or login, again
 * when they fail, and are updated by `circus update`. A development build
 * has no download, so the chain starts at the join and runs the CLI from a
 * circus checkout with `task cli --` (source build, files under .tmp/dev);
 * that build can't be a service, so it runs the daemon in the foreground
 * and leaves the worker to be started from the checkout.
 *
 * The command starts with a space, so shells that leave such commands out
 * of their history (bash with `ignorespace`, zsh with HIST_IGNORE_SPACE)
 * don't keep it; the other lines are indented too, for a shell that
 * records each line on its own.
 */
function setupChain({
  role,
  serverVersion,
  platform,
  join,
}: {
  role: EnrollRole
  serverVersion: string
  platform: Platform
  /** The join step, given the command that runs the CLI. */
  join: (circus: string) => string
}): string {
  const release = isReleaseVersion(serverVersion)
  const circus = release ? "~/.local/bin/circus" : "task cli --"
  const steps: string[] = []
  if (release) steps.push(downloadStep(serverVersion, platform))
  steps.push(join(circus))
  if (role !== "worker") steps.push(release ? `${circus} daemon install` : `${circus} daemon`)
  if (role !== "daemon" && release) steps.push(`${circus} worker install`)
  return steps.map((step, i) => (i === 0 ? " " : "  ") + step).join(" &&\n")
}

/**
 * The shell command that sets up a machine with `link` (setupChain): the
 * join reads the link from stdin (as a worker only for the worker role,
 * under `name` when one is given, else the machine's host name, and with
 * `--force` for a rejoin link, `force`: the machine still holds the
 * credential of the identity it replaces). The leading space keeps the
 * link out of the shell's history.
 */
export function enrollCommand({
  link,
  role,
  serverVersion,
  platform,
  name = "",
  force = false,
}: {
  link: string
  role: EnrollRole
  serverVersion: string
  platform: Platform
  /** The identity name for `join --name`, checked by `checkIdentityName`; empty for the host name. */
  name?: string
  /** `join --force`, for a rejoin link. */
  force?: boolean
}): string {
  const flags =
    (role === "worker" ? " --role worker" : "") + (name ? ` --name ${shellQuote(name)}` : "") + (force ? " --force" : "")
  return setupChain({
    role,
    serverVersion,
    platform,
    join: (circus) => `printf '%s\\n' ${shellQuote(link)} | ${circus} join${flags}`,
  })
}

/**
 * The shell command that sets up a machine in listen mode (setupChain):
 * `join --listen` with the role, a listen port only where it differs from
 * the role's default (on every interface), or for each role's port at
 * 127.0.0.1 with `localOnly`, default or not, and `--force` for a rejoin
 * (the machine still holds the credential it replaces). The join needs no
 * link and no network, and prints the pairing token for the Web; the name
 * is given in the Web.
 */
export function listenCommand({
  role,
  serverVersion,
  platform,
  daemonPort = DEFAULT_LISTEN_PORTS.daemon,
  workerPort = DEFAULT_LISTEN_PORTS.worker,
  localOnly = false,
  force = false,
}: {
  role: EnrollRole
  serverVersion: string
  platform: Platform
  /** The daemon's listen port, for roles daemon and both. */
  daemonPort?: number
  /** The worker's listen port, for roles worker and both. */
  workerPort?: number
  /** Listen on 127.0.0.1 only, not on every interface. */
  localOnly?: boolean
  /** `join --force`, for a rejoin. */
  force?: boolean
}): string {
  const flags = [`--role ${role}`]
  const listen = (flag: string, port: number, defaultPort: number) => {
    if (localOnly) flags.push(`${flag} 127.0.0.1:${port}`)
    else if (port !== defaultPort) flags.push(`${flag} ${port}`)
  }
  if (role !== "worker") listen("--daemon-listen", daemonPort, DEFAULT_LISTEN_PORTS.daemon)
  if (role !== "daemon") listen("--worker-listen", workerPort, DEFAULT_LISTEN_PORTS.worker)
  if (force) flags.push("--force")
  return setupChain({ role, serverVersion, platform, join: (circus) => `${circus} join --listen ${flags.join(" ")}` })
}

/**
 * The device or worker that joined with a link: one listed whose id was not
 * listed when the link was issued (`known`). A join that rejoins as an
 * identity, or one revoked and enrolled again, keeps the name but has a new
 * id. A link whose name is known (`name`: a rejoin's target, or the name an
 * add link was issued for) enrolls under that name only, so only a new id
 * under it (ignoring ASCII case) counts: another machine joining meanwhile
 * with another link is not this one.
 */
export function joinedWith<T extends { name: string }>(
  known: ReadonlySet<string>,
  listed: readonly T[],
  id: (item: T) => string,
  name: string,
): T | undefined {
  return listed.find((item) => !known.has(id(item)) && (name === "" || sameIdentityName(item.name, name)))
}

/** A one-line message for a link that couldn't be issued. */
export function enrollLinkErrorMessage(error: unknown): string {
  if (isApiError(error, "resource_exhausted")) return i18n.t("devices.add.tooManyLinks")
  if (isApiError(error, "failed_precondition")) return i18n.t("devices.add.noPublicUrl")
  return errorMessage(error)
}
