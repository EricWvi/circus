import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { endianness, hostname, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { ConfigError, readBoundedFile } from "./config.js";

/**
 * The machine facts a worker reports, derived exactly as Go's
 * internal/machineid derives them, so the control plane links the worker
 * and the device daemon of one machine. internal/machineid/testdata/vectors.json
 * holds the test vectors both implementations check.
 *
 * A machine is one OS user on one OS installation, inside one container,
 * for one CIRCUS_INSTANCE: its id is the hex SHA-256 of
 * "circus-machine-id:" and these parts joined by NUL bytes:
 *  - the OS id: CIRCUS_MACHINE_ID when set, else /etc/machine-id, then
 *    /var/lib/dbus/machine-id (skipping an empty file and systemd's
 *    "uninitialized"), IOPlatformUUID on macOS, else "hostname:" + the hostname;
 *  - "uid=" + the numeric user id;
 *  - inside a container (/.dockerenv or /run/.containerenv), "container=" + the hostname;
 *  - with CIRCUS_INSTANCE, "instance=" + its value.
 */

export const MAX_INSTANCE_BYTES = 32;
export const MAX_OVERRIDE_BYTES = 256;
export const MAX_OS_USER_BYTES = 256;
const CONTAINER_MARKERS = ["/.dockerenv", "/run/.containerenv"];

/** ASCII control characters, the NUL that separates the parts included. */
function hasControl(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

/** CIRCUS_INSTANCE, "" when unset; a ConfigError unless it is at most 32 letters, digits, '-' or '_'. */
export function circusInstance(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.CIRCUS_INSTANCE ?? "";
  if (Buffer.byteLength(value) > MAX_INSTANCE_BYTES || !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new ConfigError(`CIRCUS_INSTANCE must be at most ${MAX_INSTANCE_BYTES} letters, digits, '-' or '_'`, "config");
  }
  return value;
}

/** The OS accessors machineId uses; tests replace them. */
export interface MachineSource {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  uid: number;
  /** The file's text, or undefined when it cannot be read. */
  readFile(path: string): string | undefined;
  ioreg(): string | undefined;
  hostname(): string;
  exists(path: string): boolean;
}

function osSource(): MachineSource {
  return {
    platform: process.platform,
    env: process.env,
    uid: process.getuid?.() ?? -1,
    readFile: (path) => {
      try {
        return readBoundedFile(path, 4096).toString("utf8");
      } catch {
        return undefined;
      }
    },
    ioreg: () => {
      try {
        return execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
          encoding: "utf8", timeout: 2000, maxBuffer: 64 << 10, stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        return undefined;
      }
    },
    hostname,
    exists: existsSync,
  };
}

/** The OS id part: CIRCUS_MACHINE_ID, the OS machine id, or the hostname. */
function osId(source: MachineSource): string {
  const override = source.env.CIRCUS_MACHINE_ID ?? "";
  if (override) {
    if (Buffer.byteLength(override) > MAX_OVERRIDE_BYTES || hasControl(override)) {
      throw new ConfigError(`CIRCUS_MACHINE_ID must be at most ${MAX_OVERRIDE_BYTES} bytes without control characters`, "config");
    }
    return override;
  }
  if (source.platform === "darwin") {
    const id = /"IOPlatformUUID" = "([^"]+)"/.exec(source.ioreg() ?? "")?.[1];
    if (id && !hasControl(id)) return id;
  } else {
    for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      const id = source.readFile(path)?.trim();
      if (id && id !== "uninitialized" && !hasControl(id)) return id;
    }
  }
  const host = source.hostname();
  if (!host || hasControl(host)) throw new Error("no OS machine id and no hostname");
  return "hostname:" + host;
}

/** This machine's id; see the module comment. */
export function machineId(source: MachineSource = osSource()): string {
  const instance = circusInstance(source.env);
  const parts = [osId(source), `uid=${source.uid}`];
  if (CONTAINER_MARKERS.some((marker) => source.exists(marker))) parts.push("container=" + source.hostname());
  if (instance) parts.push("instance=" + instance);
  return createHash("sha256").update("circus-machine-id:" + parts.join("\0")).digest("hex");
}

/** The hex SHA-256 of "circus-boot-id:" + a raw OS boot id, or "" for none. */
export function bootHash(raw: string): string {
  const id = raw.trim();
  if (!id || hasControl(id)) return "";
  return createHash("sha256").update("circus-boot-id:" + id).digest("hex");
}

/**
 * The host boot id (Linux /proc/sys/kernel/random/boot_id, macOS
 * kern.bootsessionuuid), hashed; "" when unreadable. Two machines that share
 * a machine id report different ones.
 */
export function hostBootId(): string {
  try {
    if (process.platform === "darwin") {
      return bootHash(execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8", timeout: 2000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"],
      }));
    }
    return bootHash(readFileSync("/proc/sys/kernel/random/boot_id", "utf8"));
  } catch {
    return "";
  }
}

/** The passwd database's entry of this process's user, or undefined. */
function passwd(): { username: string; homedir: string } | undefined {
  try {
    // libuv reads the entry with getpwuid_r: never $HOME or $USER.
    return userInfo();
  } catch {
    return undefined;
  }
}

/**
 * The home directory of this process's OS user as the passwd database
 * records it, or undefined without a passwd entry (as for a uid a container
 * runs with --user): $HOME, CIRCUS_HOME and XDG_* cannot move what lives
 * there, such as the single-instance locks.
 */
export function passwdHome(): string | undefined {
  const home = passwd()?.homedir;
  return home && isAbsolute(home) ? home : undefined;
}

/** The OS user's name for display: the passwd name, else $USER or $LOGNAME; "" when unknown or too long. */
export function osUser(env: NodeJS.ProcessEnv = process.env): string {
  const name = passwd()?.username || env.USER || env.LOGNAME || "";
  return Buffer.byteLength(name) > MAX_OS_USER_BYTES || hasControl(name) ? "" : name;
}

/** The facts a worker reports in its Hello and when it is paired. */
export function machineFacts(clientVersion: string) {
  const goArch: Record<string, string> = { x64: "amd64", ia32: "386", ppc64: endianness() === "LE" ? "ppc64le" : "ppc64" };
  return {
    hostname: hostname(), machineId: machineId(), os: process.platform, arch: goArch[process.arch] ?? process.arch, clientVersion,
    osUser: osUser(), hostBootId: hostBootId(),
  };
}
