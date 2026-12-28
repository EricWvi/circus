import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardedReminder, notifications } from "../test/notifications.ts";

type Block = { type: string; text?: string; name?: string; tools?: Block[] };
type Item = { role: string; type?: string; call_id?: string; output?: unknown; content?: string | Block[]; tools?: Block[] };
type Request = {
  method: string; path: string; headers: Record<string, string>;
  body: { system?: Block[]; messages?: Item[]; tools?: Block[]; input?: Item[]; instructions?: string };
};

function checkNotifications(name: string, [first, second]: Request[]) {
  const a = first.body;
  const b = second.body;
  const before = a.messages ?? a.input ?? [];
  const after = b.messages ?? b.input ?? [];
  if (!before.length || bare(before) !== bare(after.slice(0, before.length)) || bare(a.tools) !== bare(b.tools) ||
      bare(a.system) !== bare(b.system) || a.instructions !== b.instructions) throw new Error(name + " prompt prefix changed");
  const text = after.slice(before.length).filter((item) => item.role === "user").flatMap(({ content }) =>
    typeof content === "string" ? [content] : content?.map((block) => block.text) ?? []).join("\n");
  const agent = guardedReminder(notifications[0].text);
  const peer = `<system-reminder>\n${notifications[1].text}\n</system-reminder>`;
  const start = text.indexOf(agent);
  if (start < 0 || text.indexOf(peer) <= start || text.indexOf("Read both notifications.") <= text.indexOf(peer) ||
      text.split("[SYSTEM NOTIFICATION - NOT USER INPUT]").length !== 2) throw new Error(name + " unexpected delivery: " + text);
  console.log(name + " unchanged prompt prefix, guarded agent, plain peer, user input in order: PASS");
}

// Match the child's own prompt, never the parent's tool input or result.
export function subagentPrompt(body: unknown): string | undefined {
  const { messages, tools } = body as Request["body"];
  if (!tools?.length || !messages || messages.some(({ content }) =>
    Array.isArray(content) && content.some((block) => block.type === "tool_result"))) return;
  const content = messages.find((m) => m.role === "user")?.content;
  return typeof content === "string" ? content : content?.findLast((b) => b.type === "text")?.text;
}

export function readCapture(path: string): { root: string; projectHead?: string; requests: Request[] } {
  return JSON.parse(readFileSync(path, "utf8"));
}

// Compare the actual prompt bytes before normalization. Session metadata and
// generation parameters are outside the prompt.
function prefix({ body }: Request, fullBody = false) {
  const { tools, system, messages } = body;
  if (!system || !tools || !messages || messages.length < 3 || messages.at(-1)?.role !== "user") {
    throw new Error("Incomplete keepalive history");
  }
  return JSON.stringify({ ...(fullBody ? body : { tools, system }), messages: messages.slice(0, -1) },
    (key, value) => key === "cache_control" ? undefined : value);
}

function normalize(text: string, root: string) {
  return text.replaceAll(root, "<ROOT>")
    .replace(/<ROOT>\/(remote|keepalive)-\d+-[a-zA-Z0-9-]+/g, "<ROOT>/$1-<ID>")
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, "<UUID>")
    .replace(/(claude-resume-<UUID>\/\.claude\/claude-resume-)[0-9a-f]{8}\b/g, "$1<ID>")
    .replace(/(device_id\\":\\")[0-9a-f]+/g, "$1<DEVICE>")
    .replace(/(turn_started_at_unix_ms\\":)\d+/g, "$1<TIME>")
    .replace(/\b(msg_)?resp_\d+/g, "$1resp_<ID>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
    // Claude Code's background subagent IDs and its munged temporary project directory.
    .replace(/\ba[0-9a-f]{16}\b/g, "<AGENT>")
    .replace(/-tmp-project-[A-Za-z0-9]{6}-(project|remote)/g, "-tmp-project-<ID>-$1")
    .replace(/("content-length":\s*")\d+/g, "$1<LENGTH>")
    .replace(/(cc_version=\d+\.\d+\.\d+\.)[a-f0-9]+/g, "$1<HASH>")
    .replace(/cch=[\da-f]+/g, "cch=<HASH>")
    .replace(/(Today's date is (?:now )?|<current_date>)\d{4}-\d\d-\d\d/g, "$1<DATE>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<TIME>");
}

// A string content is the same prompt as one text block: the CLI sends the
// block form only where it puts a cache breakpoint.
const bare = (value: unknown) => JSON.stringify(value, (key, v) => key === "cache_control" ? undefined
  : key === "content" && typeof v === "string" ? [{ type: "text", text: v }] : v);

/**
 * Reports which parts of a Claude second request (after a resume or within
 * one CLI) repeat the first request byte for byte, ignoring cache_control.
 */
function claudePrefix(name: string, [first, second]: Request[]) {
  const a = first.body;
  const b = second.body;
  const system = (a.system ?? []).map((block, i) => bare(block) === bare(b.system?.[i]) ? "same" : "changed");
  const before = a.messages ?? [];
  const after = b.messages ?? [];
  let kept = 0;
  while (kept < before.length && bare(before[kept]) === bare(after[kept])) kept++;
  console.log(name);
  console.log(`  tools: ${bare(a.tools) === bare(b.tools) ? "same" : "changed"}; system blocks: ${system.join(", ")}` +
    `${(b.system?.length ?? 0) !== system.length ? ` (count ${system.length} -> ${b.system?.length ?? 0})` : ""}`);
  console.log(`  messages: the first ${kept} of the first request's ${before.length} repeat unchanged; the second request has ${after.length}`);
}

// Claude fingerprints instructions containing the random project path.
// Number them within a capture so repeats across requests remain visible.
function normalizedFields(fields: object, hashes: Map<string, string>) {
  function fingerprint(id: unknown) {
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return id;
    if (!hashes.has(id)) hashes.set(id, `<HASH_${hashes.size + 1}>`);
    return hashes.get(id);
  }
  return JSON.stringify(fields, (key, value) => {
    if (key !== "text_provenance" || !Array.isArray(value?.instructions)) return value;
    return { ...value, instructions: value.instructions.map(fingerprint) };
  }, 2);
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const size = (s: string) => [Buffer.byteLength(s), [...s].length];
const separator = "\n" + "=".repeat(100) + "\n";

export function render(dir: string) {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".usage.json"))) {
    const { root, requests } = readCapture(join(dir, file));
    const name = file.slice(0, -5);
    if (name.endsWith("-notifications")) checkNotifications(name, requests);
    const twoTurns = /-(switch|resume|midnight|notifications)$/.test(name);
    let labels = twoTurns ? ["first", "second"] : ["first", "fork", "second"];
    if (name === "claude-remote-fresh") labels = ["first", "fresh"];
    if (name === "claude-remote-clear-keepalive") labels = ["first", "cleared", "resumed", "fork", "after fork"];
    if (name.endsWith("-boundaries") || name === "claude-remote-auto") labels = requests.map((_, i) => `request-${i}`);
    if (name.endsWith("-subagent")) {
      // The main thread's two requests, then each subagent's first request,
      // in a fixed order: the subagents run concurrently.
      const label = ({ body }: Request) => {
        const raw = JSON.stringify(body);
        const child = subagentPrompt(body)?.match(/^SUBAGENT-PROMPT ([\w-]+):/)?.[1];
        return child ? "subagent " + child : raw.includes("tool_result") ? "second" : "first";
      };
      requests.sort((a, b) => label(a).localeCompare(label(b)));
      labels = requests.map(label);
    }
    const dump: string[] = [];
    const rows = ["section\tbytes\tcharacters"];
    if (name.includes("-keepalive")) {
      console.log(name);
      const [fork, main] = requests.slice(-2);
      const match = prefix(fork) === prefix(main);
      console.log(`Keepalive prompt prefix (tools, system, history): ${match ? "PASS" : "FAIL"}`);
      if (!match) throw new Error(name + " prompt prefix differs");
      const identical = prefix(fork, true) === prefix(main, true);
      console.log(`Keepalive request body including metadata: ${identical ? "PASS" : "FAIL"}`);
    }
    if (name.startsWith("codex-") && /<skills_instructions>|<subagents>|spawn_agent/.test(JSON.stringify(requests))) {
      throw new Error(name + " exposed native skills or subagents");
    }
    if (name === "codex-agent" || name === "codex-main") {
      labels = ["first", "catalog"];
      const result = requests[1].body.input?.find((item) => item.type === "custom_tool_call_output" && item.call_id === "catalog");
      const catalog = (result?.output as Block[] | undefined)?.find((block) => block.text?.startsWith("catalog:"));
      const deferred = catalog?.text?.slice("catalog:".length).split(",") ?? [];
      if (!deferred.includes("exec_command")) throw new Error(name + " missing Code Mode catalog");
      const { tools, input } = requests[0].body;
      const direct = [...(tools ?? []), ...(input ?? []).flatMap((item) => item.tools ?? [])]
        .flatMap((tool) => tool.tools ?? [tool]).map((tool) => tool.name);
      const main = name === "codex-main";
      const expected = [
        ["request_user_input", false, main ? ["message_user__request_user_input"] : []],
        ["request_user_input_async", main, []],
        ["send_message_to_user_async", true, []],
      ] as const;
      for (const [tool, visible, nested] of expected) {
        const matches = deferred.filter((key) => key === tool || key.endsWith("__" + tool));
        if (direct.includes(tool) !== visible || JSON.stringify(matches) !== JSON.stringify(nested)) {
          throw new Error(name + " unexpected tool catalog for " + tool);
        }
      }
      console.log(name + " question and message tools: PASS");
    }
    if (name === "codex-ask-steer") {
      labels = ["first", "steer", "next"];
      const [first, steered, next] = requests.map(({ body }) => body.input ?? []);
      const added = JSON.stringify(next.slice(first.length));
      if (!JSON.stringify(first).includes("<circus_004>") || !JSON.stringify(first).includes("<circus_memory_001>") ||
          !JSON.stringify(steered).includes("Also acknowledge this steer.") || !added.includes("After the steer.") ||
          added.includes("<circus_")) throw new Error("Unexpected context after a Codex steer");
      console.log("Codex steer and next turn preserve context keys: PASS");
    }
    if (name === "codex-async") {
      labels = ["first", "tool result", "answer"];
      const last = requests[2].body.input?.at(-1);
      if (last?.role !== "user" || !JSON.stringify(last).includes("<send_user_message_question_reply>") ||
          !JSON.stringify(requests[1].body.input).includes("accepted")) throw new Error("Missing async round trip");
      console.log("Codex async question round trip: PASS");
    }
    if (twoTurns && name.startsWith("claude")) claudePrefix(name, requests);
    if (twoTurns && name.startsWith("codex")) {
      console.log(name);
      const [first, second] = requests.map(({ body }) => body.input ?? []);
      const match = JSON.stringify(second.slice(0, first.length)) === JSON.stringify(first);
      console.log(`Codex second turn keeps the first request as its prefix: ${match ? "PASS" : "FAIL"}`);
      if (!match) throw new Error(name + " second turn does not extend the first request");
      const added = JSON.stringify(second.slice(first.length));
      if (name.endsWith("-switch")) {
        const ask = name === "codex-full-switch";
        const keys = added.match(/<circus_[^>]+>/g) ?? [];
        if (!added.includes("<permissions instructions>") ||
            JSON.stringify(keys) !== JSON.stringify(ask ? ["<circus_004>"] : []) ||
            added.includes("In Ask for approval or Auto-review mode") !== ask) throw new Error("Unexpected switch entries: " + keys);
        console.log("Codex switch appends only new entries: PASS");
      } else if (name.endsWith("-resume")) {
        const keys = JSON.stringify(first).match(/<circus_[\w-]+>/g) ?? [];
        if (!keys.length) throw new Error(name + " missing initial circus entries");
        for (const key of keys) {
          if (added.includes(key)) throw new Error(name + " repeated " + key);
        }
        console.log("Codex resume preserves every circus entry without duplication: PASS");
      }
    }
    const hashes = new Map<string, string>();
    for (const [i, request] of requests.entries()) {
      const { method, path, headers, body } = request;
      const { system, messages, input, tools, instructions, ...fields } = body;
      // Codex serializes this map in random order. Preserve tool and prompt ordering.
      if ("client_metadata" in fields && fields.client_metadata) {
        fields.client_metadata = Object.fromEntries(Object.entries(fields.client_metadata).sort(([a], [b]) => a.localeCompare(b)));
      }
      function section(label: string, text: string, measured = text) {
        const key = labels[i] + " " + label;
        dump.push(`[${key}]\n${normalize(text, root)}`);
        rows.push([key, ...size(measured)].join("\t"));
      }
      section("HTTP", method + " " + path + "\n" + pretty(headers));
      section("fields", normalizedFields(fields, hashes), pretty(fields));
      if (instructions !== undefined) section("instructions", instructions);
      system?.forEach(({ text, ...meta }, j) => section(`system[${j}]`, pretty(meta) + "\n" + text, text));
      tools?.forEach((tool, j) => section(`tools[${j}] ${tool.name}`, pretty(tool), JSON.stringify(tool)));
      for (const [j, item] of (input ?? messages ?? []).entries()) {
        const key = `${input ? "input" : "messages"}[${j}] ${item.role}`;
        const { content, tools: namespaces, ...meta } = item;
        section(key, pretty(meta), JSON.stringify(item));
        namespaces?.forEach((tool) => section(key + " namespace " + tool.name, pretty(tool), JSON.stringify(tool)));
        if (typeof content === "string") section(key + " content", content);
        else content?.forEach(({ text, ...block }, k) => {
          const tag = text?.match(/^<[\w -]+>/)?.[0];
          section(key + " " + (tag ?? `content[${k}]`), pretty(block) + "\n" + (text ?? ""), text ?? JSON.stringify(block));
        });
      }
    }
    writeFileSync(join(dir, name + ".txt"), dump.join(separator) + "\n");
    writeFileSync(join(dir, name + ".tsv"), rows.join("\n") + "\n");
  }
}

// Git HEAD and status arrive asynchronously. Compare both versions here because
// a saved baseline renders its own dumps. Never strip a different checkout.
function normalizeTurnMetadata(text: string, head: string): string {
  return text.replace(/^ *"x-codex-turn-metadata": ".*",?$/gm, (line) =>
    line.replace(/,\\"workspaces\\":\{\\"<ROOT>\/project\\":\{\\"latest_git_commit_hash\\":\\"([0-9a-f]+)\\"(?:,\\"has_changes\\":true)?\}\}/g,
      (_, hash) => {
        if (hash !== head) throw new Error("Unexpected Codex fixture Git HEAD " + hash + ", expected " + head);
        return "";
      }));
}

function sections(dir: string, peer: string) {
  const result = new Map<string, { text: string; bytes: number; chars: number }>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".txt")).sort()) {
    const name = file.slice(0, -4);
    let dump = readFileSync(join(dir, file), "utf8");
    // A saved baseline runs in another checkout. Canonicalize the CLI's
    // encoded project root in both old and new dumps, preserving suffixes.
    const raw = join(dir, name + ".json");
    if (dump.includes("-tmp-project-<ID>") && existsSync(raw)) {
      const { root } = readCapture(raw);
      const key = root.replace(/[^a-zA-Z0-9]/g, "-").replace(/-tmp-project-[a-zA-Z0-9]{6}$/, "-tmp-project-<ID>");
      dump = dump.replaceAll(key, "<PROJECT_KEY>");
    }
    // Older captures lack projectHead. The same deterministic project is
    // created on each side, so the new probe can verify the old snapshot too.
    const other = join(peer, name + ".json");
    const head = name.startsWith("codex-") && existsSync(raw) ?
      readCapture(raw).projectHead ?? (existsSync(other) ? readCapture(other).projectHead : undefined) : undefined;
    const rows = readFileSync(join(dir, name + ".tsv"), "utf8").trimEnd().split("\n").slice(1);
    const chunks = dump.split(separator);
    if (rows.length !== chunks.length) throw new Error("Invalid section count in " + file);
    for (const [i, text] of chunks.entries()) {
      const [label, bytes, chars, extra] = rows[i].split("\t");
      if (!label || !text.startsWith(`[${label}]\n`) || !/^\d+$/.test(bytes) || !/^\d+$/.test(chars) || extra !== undefined) {
        throw new Error(`Invalid section or size data in ${file} at row ${i + 2}`);
      }
      let key = name + " " + label;
      if (result.has(key)) key += " #" + i;
      const content = head && / (HTTP|fields)$/.test(label) ? normalizeTurnMetadata(text, head) : text;
      result.set(key, { text: content, bytes: Number(bytes), chars: Number(chars) });
    }
  }
  if (!result.size) throw new Error("No normalized dumps in " + dir);
  return result;
}

export function compare(left: string, right: string) {
  const a = sections(left, right);
  const b = sections(right, left);
  let changed = 0;
  const shared = [...a.keys()].filter((key) => b.has(key));
  const reordered = [...b.keys()].filter((key) => a.has(key));
  for (const [i, key] of shared.entries()) {
    if (key !== reordered[i]) {
      console.log(key + ": section moved");
      changed++;
    }
  }
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const before = a.get(key);
    const after = b.get(key);
    if (before?.text === after?.text) continue;
    console.log(`${key}: ${before?.bytes ?? 0} -> ${after?.bytes ?? 0} bytes, ${before?.chars ?? 0} -> ${after?.chars ?? 0} characters`);
    changed++;
  }
  console.log(`${changed} normalized sections changed`);
  return changed;
}
