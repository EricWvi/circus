import { lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Settings, SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { deviceHeader } from "../prompts/device.js";
import type { TranscriptStore } from "./store.js";

// The fresh CLI checks its own JSONL even when sessionStore is enabled.
// Match Claude Code's project key, including its long-path hash.
export function removeStaleTranscript(config: string, cwd: string, id: string): void {
  if (!/^[a-f0-9-]+$/i.test(id)) return;
  const path = realpathSync(cwd);
  let key = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length > 200) {
    let hash = 0;
    for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
    key = key.slice(0, 200) + "-" + Math.abs(hash).toString(36);
  }
  const projects = join(config, "projects");
  const dir = join(projects, key);
  if (!lstatSync(projects, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  rmSync(join(dir, id + ".jsonl"), { force: true });
}

// Keep device text out of the command and publish complete JSON atomically.
// Each lease owns a separate directory, including during worker handover.
export function writeBoundaryContext(dir: string, reminder: string): void {
  const file = join(dir, "device.json");
  const payload = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: reminder } });
  writeFileSync(file + ".tmp", payload, { mode: 0o600, flag: "wx" });
  renameSync(file + ".tmp", file);
}

export function boundaryHook(dir: string): Settings["hooks"] {
  const file = join(dir, "device.json");
  const command = "/bin/cat '" + file.replaceAll("'", "'\\''") + "'";
  return { SessionStart: [{ matcher: "compact|clear", hooks: [{ type: "command", command }] }] };
}

function isReminder(text: unknown): boolean {
  return typeof text === "string" && text.startsWith(deviceHeader) && text.endsWith("</system-reminder>");
}

function cleared(entry: SessionStoreEntry): boolean {
  return entry.type === "system" && entry.subtype === "local_command" &&
    (entry.commandRun as { command?: string } | undefined)?.command === "clear";
}

/** One remote CLI generation. Only a mirrored user block or hook attachment consumes the reminder. */
export class RemoteConversation implements SessionStore {
  #pending = true;
  #inFlight?: string;
  #clearRequested = false;
  #clearHook = false;
  #awaitingHook = false;
  #alias?: string;
  #loaded?: SessionStoreEntry[];

  constructor(private readonly store: TranscriptStore) {}

  /** Inspect the exact history the SDK will stage, without loading it twice. */
  async prepare(): Promise<boolean> {
    const entries = await this.store.load({ sessionId: this.store.claudeSessionId, projectKey: "" });
    if (!entries?.some((e) => ["user", "assistant", "system"].includes(e.type))) return false;
    this.#loaded = entries;
    this.#observe(entries);
    this.#awaitingHook = false;
    return true;
  }

  #boundary(): void {
    this.#pending = true;
    // A boundary and its attachment can arrive in different mirror batches.
    // Leave an already queued input alone until the command settles.
    this.#awaitingHook = true;
    this.#inFlight = undefined;
  }

  #observe(entries: SessionStoreEntry[]): void {
    for (const entry of entries) {
      if (entry.isSidechain) continue;
      if (entry.type === "system" && entry.subtype === "compact_boundary") this.#boundary();
      const hook = entry.type === "attachment" ? entry.attachment as {
        type?: string; hookName?: string; hookEvent?: string; content?: unknown;
      } | undefined : undefined;
      // Claude writes the clear hook at the new root BEFORE local_command.
      // Its success record alone does not confirm delivery of context.
      if (hook?.type === "hook_success" && hook.hookName === "SessionStart:clear") {
        this.#boundary();
        this.#clearHook = true;
      }
      if (cleared(entry)) {
        if (!this.#clearHook) this.#boundary();
        this.#clearHook = false;
      }
      const content = entry.type === "user" && (entry.message as { content?: unknown } | undefined)?.content;
      if ((hook?.type === "hook_additional_context" && hook.hookEvent === "SessionStart" &&
           Array.isArray(hook.content) && hook.content.some(isReminder)) ||
          (Array.isArray(content) && content.some((b) => b?.type === "text" && isReminder(b.text)))) {
        this.#awaitingHook = false;
        this.#pending = false;
        this.#inFlight = undefined;
      }
    }
  }

  offer(id: string, text: string): boolean {
    if (/^\/clear(?:\s|$)/.test(text.trim())) this.#clearRequested = true;
    if (!this.#pending || this.#inFlight || this.#awaitingHook) return false;
    // Local commands may consume no model input, even in a batch.
    if (!text.startsWith("/") || /^\/(clear|compact)(?:\s|$)/.test(text)) this.#inFlight = id;
    return true;
  }

  settled(id?: string): void {
    if (!id) this.#awaitingHook = false;
    if (!id || this.#inFlight === id) this.#inFlight = undefined;
  }

  append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    // /clear starts a new CLI session with a new root and UUID. Only
    // accept the rotation for a requested clear, and keep the durable key.
    const id = this.store.claudeSessionId;
    if (key.sessionId !== id && key.sessionId !== this.#alias && !key.subpath && this.#clearRequested &&
        entries.some((e) => e.sessionId === key.sessionId && (e.type === "mode" || cleared(e) || e.parentUuid === null))) {
      this.#alias = key.sessionId;
      this.#clearRequested = false;
      this.#boundary();
    }
    if (key.sessionId === this.#alias) {
      key = { ...key, sessionId: id };
      entries = entries.map((entry) => ({ ...entry, sessionId: id }));
    }
    if (!key.subpath && key.sessionId === id) this.#observe(entries);
    return this.store.append(key, entries);
  }

  async load(key: SessionKey) {
    if (!key.subpath && key.sessionId === this.store.claudeSessionId && this.#loaded) {
      const entries = this.#loaded;
      this.#loaded = undefined;
      return entries;
    }
    return this.store.load(key);
  }

  listSubkeys(key: SessionKey) {
    return this.store.listSubkeys(key);
  }
}
