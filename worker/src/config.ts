import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type LogLevel } from "./log.js";

const MAX_CREDENTIAL_BYTES = 64 << 10;

export function readBoundedFile(path: string, limit: number, privateFile = false): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error(`invalid or oversized file: ${path}`);
    if (privateFile && (info.mode & 0o077) !== 0) {
      throw new Error(`credential file must not be accessible by group or others (chmod 600): ${path}`);
    }
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset > info.size) throw new Error(`file grew while reading: ${path}`);
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export interface ListenCredential {
  listen: string;
  token: string;
  principalId: string;
  pairingToken?: string;
  caFile?: string;
}

export type WorkerConfig = ({ url: ""; credential: ListenCredential; path: string } | {
  credential?: undefined;
  url: string;
  token: string;
  principalId: string;
  caFile?: string;
}) & {
  maxSessions: number;
  logLevel: LogLevel;
  /** Idle time before a session's lease is released. */
  idleMs: number;
};

export function listenAddress(address: string): { host?: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:[\]\s/\\]*):(\d+)$/.exec(address);
  if (!match) throw new Error("invalid worker listen address");
  const [, name, digits] = match;
  const host = name.startsWith("[") ? name.slice(1, -1) : name;
  const port = Number(digits);
  if ((name.startsWith("[") && isIP(host) !== 6) || port > 65535) {
    throw new Error("invalid worker listen address");
  }
  return { host: host || undefined, port };
}

/** Atomically replace an existing listen credential, as Go's credfile.Save does. */
export function saveListenCredential(path: string, credential: ListenCredential): void {
  const data = JSON.stringify({
    control_plane_url: "", role: "worker", principal_id: credential.principalId, token: credential.token,
    ca_file: credential.caFile, listen: credential.listen, pairing_token: credential.pairingToken,
  }, null, 2) + "\n";
  if (Buffer.byteLength(data) > MAX_CREDENTIAL_BYTES) throw new Error("oversized worker credential");
  const temporary = join(dirname(path), `.credfile-${randomBytes(12).toString("hex")}`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Preserve the original write or rename failure.
    }
    throw error;
  }
}

/**
 * A missing or invalid credential (`credential`) or setting (`config`): the
 * worker stops for good (exitStatus), since starting it again cannot fix it.
 */
export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(message: string, readonly kind: "credential" | "config", options?: ErrorOptions) {
    super(message, options);
  }
}

export function loadConfig(env = process.env): WorkerConfig {
  try {
    return readConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    // Everything but the settings comes from reading the credential.
    throw new ConfigError(error instanceof Error ? error.message : String(error), "credential", { cause: error });
  }
}

/** The worker credential file: worker.json in the circus config directory of env. */
export function credentialPath(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.CIRCUS_HOME
    ? resolve(env.CIRCUS_HOME, "config")
    : join(env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : join(homedir(), ".config"), "circus");
  return join(configHome, "worker.json");
}

function readConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const path = credentialPath(env);
  let data: Buffer;
  try {
    data = readBoundedFile(path, MAX_CREDENTIAL_BYTES, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("worker credential missing; run circus join --role worker");
    }
    throw error;
  }
  let credentials: Record<string, unknown>;
  try {
    credentials = JSON.parse(data.toString("utf8"));
  } catch {
    throw new Error("invalid worker credential JSON");
  }
  if (!credentials || credentials.role !== "worker" ||
      typeof credentials.control_plane_url !== "string" ||
      typeof credentials.principal_id !== "string" ||
      typeof credentials.token !== "string" ||
      (credentials.listen !== undefined && typeof credentials.listen !== "string") ||
      (credentials.pairing_token !== undefined && typeof credentials.pairing_token !== "string") ||
      (credentials.ca_file !== undefined && credentials.ca_file !== "" &&
        (typeof credentials.ca_file !== "string" || !isAbsolute(credentials.ca_file)))) {
    throw new Error("invalid worker credential fields");
  }
  const { control_plane_url: url, token, principal_id: principalId, listen } = credentials;
  const pairingToken = credentials.pairing_token || undefined;
  const caFile = credentials.ca_file || undefined;
  if (listen !== undefined) {
    listenAddress(listen);
    if (url || Boolean(token) !== Boolean(principalId) || (!token && !pairingToken)) {
      throw new Error("invalid worker listen credential fields");
    }
  } else if (!url || !token || !principalId || pairingToken) {
    throw new Error("invalid worker credential fields");
  }
  const rawMax = env.CIRCUS_WORKER_MAX_SESSIONS ?? "16";
  const maxSessions = Number(rawMax);
  if (!/^\d+$/.test(rawMax) || maxSessions < 1 || maxSessions > 64) {
    throw new ConfigError("CIRCUS_WORKER_MAX_SESSIONS must be an integer from 1 to 64", "config");
  }
  const rawIdle = env.CIRCUS_WORKER_IDLE_SECONDS ?? "3600";
  const idleSeconds = Number(rawIdle);
  if (!/^\d+$/.test(rawIdle) || idleSeconds < 1 || idleSeconds > 86_400) {
    throw new ConfigError("CIRCUS_WORKER_IDLE_SECONDS must be an integer from 1 to 86400", "config");
  }
  const logLevel = env.CIRCUS_WORKER_LOG_LEVEL ?? "info";
  if (logLevel !== "debug" && logLevel !== "info" && logLevel !== "warn" && logLevel !== "error") {
    throw new ConfigError("CIRCUS_WORKER_LOG_LEVEL must be debug, info, warn or error", "config");
  }
  const settings = { maxSessions, logLevel, idleMs: idleSeconds * 1000 } as const;
  if (listen !== undefined) return { ...settings, url: "", credential: { listen, token, principalId, pairingToken, caFile }, path };
  return { ...settings, url, token, principalId, caFile };
}
