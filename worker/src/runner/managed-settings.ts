import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { readBoundedFile } from "../config.js";

const SYSTEM_CONFIG = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
const MAX_POLICY_BYTES = 8 << 20;

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function conflict(settings: Record<string, unknown>, depth = 0): string | undefined {
  if (depth > 8) return "policy settings exceed the nesting limit";
  const env = object(settings.env);
  for (const key of ["CLAUDE_CODE_MAX_RETRIES", "API_TIMEOUT_MS"]) {
    if (env && Object.hasOwn(env, key)) return `managed settings set ${key}`;
  }
  if (settings.disableAllHooks === false || settings.disableAllHooks === "false" ||
      settings.allowManagedHooksOnly === true ||
      (settings.disableAllHooks !== true && Object.values(object(settings.hooks) ?? {}).some(
        (hooks) => Array.isArray(hooks) && hooks.length > 0))) {
    return "managed settings enable hooks";
  }
  if (settings.policyHelper || settings.policyHelpers) return "a policy helper can change the managed settings at startup";
  for (const key of ["settings", "managedSettings", "defaults", "policy"]) {
    const nested = object(settings[key]);
    if (!nested) continue;
    const found = conflict(nested, depth + 1);
    if (found) return found;
  }
}

function inspect(path: string): string | undefined {
  try {
    let raw: Buffer;
    if (path.endsWith(".plist")) {
      statSync(path);
      raw = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path],
        { timeout: 2_000, maxBuffer: MAX_POLICY_BYTES, stdio: ["ignore", "pipe", "ignore"] });
    } else {
      raw = readBoundedFile(path, MAX_POLICY_BYTES);
    }
    const settings = object(JSON.parse(raw.toString("utf8").replace(/^\ufeff/, "")));
    if (!settings) return `could not verify ${basename(path)}`;
    const found = conflict(settings);
    if (found) return `${found} in ${basename(path)}`;
  } catch (error) {
    if (!missing(error)) return `could not verify ${basename(path)}`;
  }
}

function dropIns(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith(".") && name.endsWith(".json")).sort()
      .map((name) => join(dir, name));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/**
 * The bundled CLI reads a managed file and its drop-ins, Darwin managed
 * preferences, and server policy caches in the config home. Check every
 * candidate: a higher policy source may merge in keys from lower sources.
 */
export function managedSettingsConflict(env: NodeJS.ProcessEnv, systemConfig = SYSTEM_CONFIG): string | undefined {
  const config = env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  let files: string[];
  try {
    const dropInDir = join(systemConfig, "managed-settings.d");
    files = [join(systemConfig, "managed-settings.json"), ...dropIns(dropInDir),
      join(config, "remote-settings.json"), join(config, "policy-limits.json")];
    if (process.platform === "darwin") {
      const dir = "/Library/Managed Preferences";
      const plist = "com.anthropic.claudecode.plist";
      files.push(join(dir, plist), join(dir, userInfo().username, plist));
    }
  } catch {
    return "could not verify managed settings sources";
  }
  for (const path of files) {
    const found = inspect(path);
    if (found) return found;
  }
}
