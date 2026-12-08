import { resolve } from "node:path";
import type { EffortLevel, Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import { ProjectContextResult_MemoryIndex_Outcome as IndexOutcome, type ProjectContextResult_MemoryIndex } from "@circus/proto/circus/v1/device_pb";
import type { SessionReply_LaunchEnv } from "@circus/proto/circus/v1/worker_link_pb";
import { isParentClaudeSessionVariable } from "../agents/claude-env.js";

// The environment of a Claude Code CLI, which always starts with the lease's
// provider.
//
// GetLaunchEnv returns the provider's variables (secrets): ANTHROPIC_* for an
// API endpoint, CLAUDE_CODE_OAUTH_TOKEN for an OAuth token, then the custom
// ones. The worker removes every inherited variable that selects a
// credential or an API endpoint and sets the returned ones in the CLI's
// process environment, together with
// CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1: with it, Claude Code ignores the
// provider, credential and model-alias variables (and apiKeyHelper) of every
// settings file, including the user's ~/.claude/settings.json, which would
// otherwise override the process environment (worker/DESIGN.md, "Providers
// and the launch environment").
// Nothing here is ever logged: values are secrets, and callers log only the
// provider id and counts.

/** Always set: settings files cannot override the provider's variables. */
export const MANAGED_BY_HOST = "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST";
export const MEMORY_INDEX = "CLAUDE_COWORK_MEMORY_INDEX_CONTENT";
const DISABLE_MEMORY = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";
const MEMORY_ENV = [
  "CLAUDE_COWORK_MEMORY_PATH_OVERRIDE", "CLAUDE_CODE_REMOTE_MEMORY_DIR", MEMORY_INDEX, DISABLE_MEMORY,
];
const MAX_MEMORY_INDEX_BYTES = 64 * 1024;
const memoryIndexDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The SDK's effort levels; "" (the CLI's default) is not one. */
const EFFORTS: ReadonlySet<string> = new Set<EffortLevel>(["low", "medium", "high", "xhigh", "max"]);

/**
 * Whether SessionConfig.effort is a level the SDK takes. "" (the CLI's
 * default) is not, and neither is a level this worker's SDK does not know:
 * the control plane accepts only the SDK's levels, so an unknown one comes
 * from a newer control plane, and the CLI then starts with its default
 * rather than with an option the SDK may refuse.
 */
export function isEffortLevel(effort: string): effort is EffortLevel {
  return EFFORTS.has(effort);
}

/**
 * Inherited variables that select a credential, an endpoint or a model,
 * besides every ANTHROPIC_* and CLAUDE_CODE_3P_* variable. From Claude Code
 * 2.1.330: OAuth tokens and their file descriptors, the cloud-provider
 * switches and their auth skips, the gateway and host-auth hand-offs, the
 * mTLS client certificate, the runner model socket, and the subagent, auto
 * mode classifier and model catalog choices.
 */
const CLEARED = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_OAUTH_CLIENT_ID", "CLAUDE_CODE_CUSTOM_OAUTH_URL",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_API_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH", "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH", "CLAUDE_CODE_SKIP_MANTLE_AUTH",
  "AWS_BEARER_TOKEN_BEDROCK", "CLOUD_ML_REGION",
  "CLAUDE_CODE_GATEWAY_TOKEN", "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_HOST_AUTH_ASK_AT_START", "CLAUDE_CODE_HOST_AUTH_REFRESH_TIMEOUT_MS",
  "CLAUDE_CODE_HOST_CREDS_FILE",
  "CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER", MANAGED_BY_HOST,
  "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_RUNNER_MODEL_SOCKET", "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
  // Model choice (the CLI's host-managed model variables), besides ANTHROPIC_*.
  "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL",
  "CLAUDE_CODE_AUTO_MODE_MODEL", "CLAUDE_CODE_BG_CLASSIFIER_MODEL", "CLAUDE_CODE_MODEL_CATALOG", "CLAUDE_CODE_MODEL_CATALOG_URL",
]);

/** Whether an inherited variable is removed before the provider's are set. */
export function isCleared(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith("ANTHROPIC_") || upper.startsWith("CLAUDE_CODE_3P_") || CLEARED.has(upper) ||
    isParentClaudeSessionVariable(upper);
}

const NAME = /^[A-Z_][A-Z0-9_]*$/;
/**
 * The worker's own: a provider never sets them (the control plane refuses
 * them too). CLAUDE_CODE_OAUTH_TOKEN is not among them: it is an OAuth
 * token provider's credential. The reply does not tell the credential's
 * variables from the custom ones, so it is taken wherever it appears; the
 * control plane refuses it as a custom variable.
 */
const RESERVED = new Set(["HOME", "PATH", "CLAUDE_CONFIG_DIR", MANAGED_BY_HOST]);

export interface LaunchPlan {
  /** The CLI's environment. */
  env: Record<string, string>;
  /** For logs: the provider id. */
  providerId: string;
  /** Returned variables not applied: reserved names, or "(invalid)" for a malformed one; never values. */
  skipped: string[];
}

/** The prefix-affecting launch settings that can be kept without credentials or live SDK objects. */
export type LaunchOptions = Pick<Options, "cwd" | "settingSources" | "systemPrompt" | "allowedTools" |
  "permissionMode" | "allowDangerouslySkipPermissions" | "model" | "effort" | "disallowedTools" | "pathToClaudeCodeExecutable" |
  "tools" | "toolAliases" | "strictMcpConfig"> & { settings?: Settings };

/** A remote index belongs to the launch prefix, even when its text is empty. */
export interface LaunchPrefix {
  options: LaunchOptions;
  memoryPath: string;
  memoryIndex?: string;
}

export function memoryIndexText(index: ProjectContextResult_MemoryIndex | undefined, warn: (reason: string) => void): string {
  if (index?.outcome !== IndexOutcome.READ) return "";
  if (index.content.byteLength > MAX_MEMORY_INDEX_BYTES) {
    warn("the index exceeds 64 KiB");
  } else if (index.content.includes(0)) {
    warn("the index contains a NUL byte");
  } else {
    try {
      return memoryIndexDecoder.decode(index.content);
    } catch {
      warn("the index is not valid UTF-8");
    }
  }
  return "";
}

/** Applies the memory settings to a fresh launch or a fork of a saved prefix. */
export function withMemory(options: LaunchOptions, env: Record<string, string>, path: string,
  readOnly: boolean, remoteIndex?: string): LaunchOptions {
  for (const name of Object.keys(env)) {
    if (MEMORY_ENV.includes(name.toUpperCase())) delete env[name];
  }
  if (!path) {
    env[DISABLE_MEMORY] = "1";
    return { ...options, settings: { ...options.settings, autoMemoryEnabled: false } };
  }
  if (remoteIndex !== undefined) env[MEMORY_INDEX] = remoteIndex;
  const prompt = options.systemPrompt;
  return {
    ...options,
    settings: { ...options.settings, autoMemoryEnabled: true, autoMemoryDirectory: path },
    ...(readOnly && typeof prompt === "object" && !Array.isArray(prompt) && prompt.type === "preset" ? {
      systemPrompt: { ...prompt, append: `${prompt.append ?? ""}\n\nThe memory directory is read-only for this session.` },
    } : {}),
  };
}

/** Builds the CLI environment from the worker's environment and a GetLaunchEnv reply. */
export function launchPlan(reply: SessionReply_LaunchEnv, base: NodeJS.ProcessEnv, cwd = process.cwd()): LaunchPlan {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !isCleared(name)) env[name] = value;
  }
  const skipped: string[] = [];
  for (const { name, value } of reply.env) {
    if (!NAME.test(name) || RESERVED.has(name) || name.startsWith("CIRCUS_") || value.includes("\0")) {
      skipped.push(NAME.test(name) && name.length <= 128 ? name : "(invalid)");
      continue;
    }
    env[name] = value;
  }
  if (env.CLAUDE_CONFIG_DIR !== undefined) env.CLAUDE_CONFIG_DIR = resolve(cwd, env.CLAUDE_CONFIG_DIR);
  env[MANAGED_BY_HOST] = "1";
  return { env, providerId: reply.providerId, skipped };
}
