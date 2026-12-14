import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Block = { type: string; text?: string; name?: string };
type Item = { role: string; type?: string; content?: string | Block[]; tools?: Block[] };
type Request = {
  method: string; path: string; headers: Record<string, string>;
  body: { system?: Block[]; messages?: Item[]; tools?: Block[]; input?: Item[]; instructions?: string };
};

export function readCapture(path: string): { root: string; requests: Request[] } {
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
    .replace(/(device_id\\":\\")[0-9a-f]+/g, "$1<DEVICE>")
    .replace(/(turn_started_at_unix_ms\\":)\d+/g, "$1<TIME>")
    .replace(/\b(msg_)?resp_\d+/g, "$1resp_<ID>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
    // Claude Code's background subagent IDs and its munged temporary project directory.
    .replace(/\ba[0-9a-f]{16}\b/g, "<AGENT>")
    .replace(/-tmp-project-[A-Za-z0-9]{6}-project/g, "-tmp-project-<ID>-project")
    .replace(/("content-length":\s*")\d+/g, "$1<LENGTH>")
    .replace(/(cc_version=\d+\.\d+\.\d+\.)[a-f0-9]+/g, "$1<HASH>")
    .replace(/cch=[\da-f]+/g, "cch=<HASH>")
    .replace(/(Today's date is |<current_date>)\d{4}-\d\d-\d\d/g, "$1<DATE>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<TIME>");
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const size = (s: string) => [Buffer.byteLength(s), [...s].length];
const separator = "\n" + "=".repeat(100) + "\n";

export function render(dir: string) {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".usage.json"))) {
    const { root, requests } = readCapture(join(dir, file));
    const name = file.slice(0, -5);
    const twoTurns = name.endsWith("-switch") || name.endsWith("-resume");
    let labels = twoTurns ? ["first", "second"] : ["first", "fork", "second"];
    if (name === "claude-subagent") {
      // The main thread's two requests, then each subagent's first request,
      // in a fixed order: the subagents run concurrently.
      const label = ({ body }: Request) => {
        const raw = JSON.stringify(body);
        return raw.match(/SUBAGENT-PROMPT ([\w-]+)/)?.[1] && !raw.includes("tool_result")
          ? "subagent " + raw.match(/SUBAGENT-PROMPT ([\w-]+)/)![1]
          : raw.includes("tool_result") ? "second" : "first";
      };
      requests.sort((a, b) => label(a).localeCompare(label(b)));
      labels = requests.map(label);
    }
    const dump: string[] = [];
    const rows = ["section\tbytes\tcharacters"];
    if (name.startsWith("claude-keepalive")) {
      console.log(name);
      const match = prefix(requests[1]) === prefix(requests[2]);
      console.log(`Keepalive prompt prefix (tools, system, history): ${match ? "PASS" : "FAIL"}`);
      if (!match) throw new Error(name + " prompt prefix differs");
      const identical = prefix(requests[1], true) === prefix(requests[2], true);
      console.log(`Keepalive request body including metadata: ${identical ? "PASS" : "FAIL"}`);
    }
    if (twoTurns) {
      console.log(name);
      const [first, second] = requests.map(({ body }) => body.input ?? []);
      const match = JSON.stringify(second.slice(0, first.length)) === JSON.stringify(first);
      console.log(`Codex second turn keeps the first request as its prefix: ${match ? "PASS" : "FAIL"}`);
      if (!match) throw new Error(name + " second turn does not extend the first request");
      const added = JSON.stringify(second.slice(first.length));
      if (name.endsWith("-switch")) {
        const appended = added.includes("<circus_004>") && !added.includes("<circus_001>");
        console.log(`Codex switch appends only the changed circus entry: ${appended ? "PASS" : "FAIL"}`);
      } else {
        // Known: a resumed thread starts with an empty additionalContext store.
        console.log(`Codex resume appends the circus entries again: ${added.includes("<circus_001>") ? "yes" : "no"}`);
      }
    }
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
      section("fields", pretty(fields));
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

function sections(dir: string) {
  const result = new Map<string, { text: string; bytes: number; chars: number }>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".txt")).sort()) {
    const name = file.slice(0, -4);
    const dump = readFileSync(join(dir, file), "utf8");
    const rows = readFileSync(join(dir, name + ".tsv"), "utf8").trimEnd().split("\n").slice(1);
    const chunks = dump.split(separator);
    if (rows.length !== chunks.length) throw new Error("Invalid section count in " + file);
    for (const [i, text] of chunks.entries()) {
      const [label, bytes, chars] = rows[i].split("\t");
      let key = name + " " + label;
      if (result.has(key)) key += " #" + i;
      result.set(key, { text, bytes: Number(bytes), chars: Number(chars) });
    }
  }
  if (!result.size) throw new Error("No normalized dumps in " + dir);
  return result;
}

export function compare(left: string, right: string) {
  const a = sections(left);
  const b = sections(right);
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
