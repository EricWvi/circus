import { lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HookCallback, Settings, SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { deviceHeader, maxInstructionBytes, projectHeader, projectReminder } from "../prompts/device.js";
import { cleared, type TranscriptStore } from "./store.js";

// Match Claude Code's project key, including its long-path hash.
export function claudeProjectDirectory(config: string, cwd: string): string {
  const path = realpathSync(cwd);
  let key = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length > 200) {
    let hash = 0;
    for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
    key = key.slice(0, 200) + "-" + Math.abs(hash).toString(36);
  }
  return join(config, "projects", key);
}

// The fresh CLI checks its own JSONL even when sessionStore is enabled.
export function removeStaleTranscript(config: string, cwd: string, id: string): void {
  if (!/^[a-f0-9-]+$/i.test(id)) return;
  const projects = join(config, "projects");
  const dir = claudeProjectDirectory(config, cwd);
  if (!lstatSync(projects, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  rmSync(join(dir, id + ".jsonl"), { force: true });
}

// Claude Code checks each additionalContext with String.length before
// combining the results with newlines. Longer answers become previews.
const hookLimit = 10_000;
const minPart = 9_000;

export function hookParts(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (text.length - start > hookLimit) {
    let end = start + hookLimit;
    const newline = text.lastIndexOf("\n", Math.min(end, text.length - 2));
    if (newline >= start + minPart) {
      parts.push(text.slice(start, newline));
      start = newline + 1;
    } else {
      // The CLI inserts a newline even in a single very long line.
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      parts.push(text.slice(start, end));
      start = end;
    }
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

// UTF-8 byte length bounds UTF-16 length. Include the reminder tags and
// allow separate outputs for the device rule and a two-part snapshot.
const wrapperLength = projectReminder("x").length - 1;
const count = Math.ceil((maxInstructionBytes + wrapperLength) / minPart) + 3;

export function contextHooks(event: "SessionStart" | "SubagentStart", read: () => Promise<string[]>): HookCallback[] {
  // The SDK dispatches the registered callbacks in order, concurrently.
  // Share exactly one snapshot per event, including simultaneous agents.
  const batches = new Map<string, Promise<string[]>>();
  return Array.from({ length: count }, (_, index) => async (input) => {
    const key = input.hook_event_name === "SubagentStart" ? input.agent_id : input.session_id;
    if (!index) batches.set(key, read());
    const batch = batches.get(key);
    if (index === count - 1) batches.delete(key);
    const text = (await batch)?.[index];
    return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {};
  });
}

// The command has a separate output for the device. Locally it supplies
// short instructions itself. Longer text travels through the SDK callbacks.
export function writeBoundaryContext(dir: string, project: string, device?: string): void {
  const file = join(dir, "context.json");
  const text = device ?? project;
  const additionalContext = text.length <= hookLimit ? text : "";
  const payload = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } });
  writeFileSync(file + ".tmp", payload, { mode: 0o600, flag: "wx" });
  renameSync(file + ".tmp", file);
}

export function boundaryHook(dir: string): Settings["hooks"] {
  rmSync(join(dir, "ready"), { force: true });
  const command = "cd '" + dir.replaceAll("'", "'\\''") + "' || exit 1; " +
    "i=0; while [ ! -f ready ] && [ $i -lt 60 ]; do /bin/sleep 0.05; i=$((i+1)); done; /bin/rm -f ready; /bin/cat context.json";
  return { SessionStart: [{ matcher: "compact|clear", hooks: [{ type: "command", command }] }] };
}

export function publishBoundary(dir: string, project: string, device?: string): string[] {
  writeBoundaryContext(dir, project, device);
  writeFileSync(join(dir, "ready"), "", { mode: 0o600 });
  const parts = device || project.length > hookLimit ? hookParts(project) : [];
  if (device && device.length > hookLimit) parts.push(...hookParts(device));
  return parts;
}

function isReminder(text: unknown): boolean {
  return typeof text === "string" && (text.startsWith(deviceHeader) || text.startsWith(projectHeader)) && text.endsWith("</system-reminder>");
}

/** One CLI generation. Only a mirrored user block or hook attachment consumes the reminder. */
export class ClaudeConversation implements SessionStore {
  #pending = true;
  #inFlight?: string;
  #clearRequested = false;
  #clearHook = false;
  #awaitingHook = false;
  #alias?: string;
  #loaded?: SessionStoreEntry[];

  constructor(private readonly store: TranscriptStore, private readonly remote: boolean) {}

  get currentSessionId(): string {
    return this.#alias ?? this.store.claudeSessionId;
  }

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
      // Only a main-line response in this context freezes an empty local
      // snapshot. A boundary resets this evidence, including on replay.
      if ((!this.remote && entry.type === "assistant") ||
          (hook?.type === "hook_additional_context" && hook.hookEvent === "SessionStart" &&
           Array.isArray(hook.content) && (hook.content.some(isReminder) || isReminder(hook.content.join("\n")))) ||
          (Array.isArray(content) && content.some((b) => b?.type === "text" && isReminder(b.text)))) {
        this.#awaitingHook = false;
        this.#pending = false;
        this.#inFlight = undefined;
      }
    }
  }

  offer(id: string, text: string): boolean {
    if (/^\/clear(?:\s|$)/.test(text.trim())) {
      this.#clearRequested = true;
      this.#awaitingHook = true;
      return false;
    }
    if (!this.#pending || this.#inFlight || this.#awaitingHook) return false;
    // Local commands may consume no model input, even in a batch.
    if (!text.startsWith("/") || /^\/compact(?:\s|$)/.test(text)) this.#inFlight = id;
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
