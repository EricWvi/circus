// Writes worker/sdk-surface.generated.md: the API surface of the pinned
// Claude Agent SDK, read from its sdk.d.ts and sdk-tools.d.ts with the
// TypeScript compiler API (and, for which Query method sends which control
// request, from sdk.mjs), so that an SDK bump shows what the SDK newly
// supports (message types, control requests, Query methods, options, tools)
// as a reviewable diff. Doc comments carry most of the semantics and are
// recorded with every item.
//
// Names are resolved with the checker, through aliases, intersections,
// extended interfaces and merged declarations of the SDK's own files, so an
// equivalent refactor of the declarations keeps the snapshot's content.
// Sections expected to be large fail the run when they come out small.
//
// Usage: node worker/scripts/sdk-surface.mjs (npm -w @circus/worker run
// sdk-surface) writes the file; with --stdout it prints it instead.
// test/sdk-surface.test.ts fails while the committed file is stale. The
// output is deterministic: no timestamps, no absolute paths, LF only.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { API, SymbolFlags } from "typescript/unstable/sync";

const worker = join(dirname(fileURLToPath(import.meta.url)), "..");
const sdkName = "@anthropic-ai/claude-agent-sdk";
export const SURFACE_FILE = join(worker, "sdk-surface.generated.md");
export const REGENERATE = "npm -w @circus/worker run sdk-surface";

/** Inline object types nested deeper than this are kept as type text. */
const MAX_DEPTH = 3;
/** Type text longer than this is cut, with its length and digest so that any change still shows. */
const MAX_TYPE_TEXT = 600;
/** Fewer items than this in a section means the declarations were not read right. */
const MINIMUM = { messages: 20, requests: 20, sentRequests: 30, responses: 20, queryMethods: 10, options: 50, toolInputs: 20, toolFields: 100, builtinTools: 10 };

function fail(message) {
  throw new Error(`sdk-surface: ${message}`);
}

/** Comment-free, whitespace-collapsed source text. */
function normalize(text) {
  // Code and string literals alternate; whitespace is collapsed in code only.
  const parts = [""];
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      parts[parts.length - 1] += " ";
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      parts[parts.length - 1] += " ";
    } else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      parts.push(text.slice(i, j + 1), "");
      i = j + 1;
    } else {
      parts[parts.length - 1] += c;
      i++;
    }
  }
  const squeeze = (s) => s.replace(/\s+/g, " ").replace(/([{[(<]) /g, "$1").replace(/ ([}\])>,;])/g, "$1").replace(/;}/g, "}");
  // json-schema-to-typescript writes unions with a leading |.
  return parts.map((p, i) => (i % 2 ? p : squeeze(p))).join("").trim().replace(/^\| /, "");
}

function clip(text) {
  if (text.length <= MAX_TYPE_TEXT) return text;
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return `${text.slice(0, MAX_TYPE_TEXT / 2)} … (${text.length} chars, sha256 ${digest})`;
}

/** Backtick code span that survives backticks in the text. */
function code(text) {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  return fence.length > 1 || text.startsWith(" ") || text.endsWith(" ") ? `${fence} ${text} ${fence}` : `\`${text}\``;
}

function indent(text, prefix) {
  return text.split("\n").map((line) => (line ? prefix + line : "")).join("\n");
}

const byName = (a, b) => a.localeCompare(b, "en");

/** A node's source text (positions index the file's own text, CRLF or not). */
function src(node) {
  const sf = node.getSourceFile();
  return sf.text.slice(node.getStart(sf), node.getEnd());
}

/** The last JSDoc block before the node, its lines without the comment markup. */
function doc(node) {
  const sf = node.getSourceFile();
  const trivia = sf.text.slice(node.getFullStart(), node.getStart(sf)).replace(/\r\n/g, "\n");
  const start = trivia.lastIndexOf("/**");
  if (start < 0) return "";
  const end = trivia.indexOf("*/", start);
  if (end < 0) return "";
  const lines = trivia.slice(start + 3, end).split("\n").map((line) => line.replace(/^\s*\*? ?/, "").trimEnd());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.join("\n");
}

const unwrap = (t) => (t?.kind === SyntaxKind.ParenthesizedType ? unwrap(t.type) : t);

/** The SDK's declarations, read through the checker. */
class Sdk {
  constructor(project, files, mjs) {
    this.project = project;
    this.checker = project.checker;
    this.files = files.map((file) => project.program.getSourceFile(file) ?? fail(`cannot parse ${file}`));
    this.own = new Set(this.files.map((sf) => sf.fileName));
    this.mjs = mjs;
  }

  #target(symbol) {
    return symbol && symbol.flags & SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol;
  }

  /** A named type (or value) of a file, resolved through imports. */
  symbol(name, file, meaning = SymbolFlags.Type) {
    return this.#target(this.checker.resolveName(name, meaning, file)) ?? fail(`${name} is not declared`);
  }

  /** The symbol a type reference or heritage expression names. */
  symbolAt(node) {
    return this.#target(this.checker.getSymbolAtLocation(node));
  }

  /** Every declaration of a symbol (merged interfaces have several). */
  declarations(symbol) {
    const nodes = symbol.declarations.map((h) => h.resolve(this.project)).filter(Boolean);
    if (!nodes.length) fail(`${symbol.name} has no declaration`);
    return nodes;
  }

  isOwn(symbol) {
    return !!symbol?.declarations.length && this.declarations(symbol).every((n) => this.own.has(n.getSourceFile().fileName));
  }

  /**
   * The members of a type: of every declaration, through aliases,
   * intersections and extended types declared in the SDK; anything else
   * (an external type, a generic) is kept as text in extra.
   */
  shape(symbol, seen = new Set()) {
    const out = { docs: [], members: [], extra: [] };
    if (seen.has(symbol.id)) return out;
    seen.add(symbol.id);
    const merge = (inner) => {
      out.docs.push(...inner.docs);
      out.members.push(...inner.members);
      out.extra.push(...inner.extra);
    };
    for (const node of this.declarations(symbol)) {
      const d = doc(node);
      if (d && !out.docs.includes(d)) out.docs.push(d);
      if (node.kind === SyntaxKind.InterfaceDeclaration) {
        out.members.push(...node.members);
        for (const clause of node.heritageClauses ?? []) {
          for (const type of clause.types) {
            const base = this.symbolAt(type.expression);
            if (!type.typeArguments?.length && this.isOwn(base)) merge({ ...this.shape(base, seen), docs: [] });
            else out.extra.push(`extends ${normalize(src(type))}`);
          }
        }
      } else if (node.kind === SyntaxKind.TypeAliasDeclaration) {
        this.#typeShape(node.type, out, seen, merge, "=");
      } else {
        fail(`${symbol.name} is not a type`);
      }
    }
    return out;
  }

  #typeShape(node, out, seen, merge, joiner) {
    const t = unwrap(node);
    if (t.kind === SyntaxKind.TypeLiteral) out.members.push(...t.members);
    else if (t.kind === SyntaxKind.IntersectionType) for (const part of t.types) this.#typeShape(part, out, seen, merge, "&");
    else if (t.kind === SyntaxKind.TypeReference && !t.typeArguments?.length && this.isOwn(this.symbolAt(t.typeName))) {
      merge(this.shape(this.symbolAt(t.typeName), seen));
    } else out.extra.push(`${joiner} ${normalize(src(t))}`);
  }

  /**
   * The members of a union of type references, flattened through aliases
   * of unions (and plain aliases), with each alias passed on the way and
   * its doc.
   */
  union(symbol) {
    const members = [];
    const aliases = [];
    const walk = (sym, via) => {
      const nodes = this.declarations(sym);
      if (nodes.length !== 1 || nodes[0].kind !== SyntaxKind.TypeAliasDeclaration) return false;
      const t = unwrap(nodes[0].type);
      const refs = t.kind === SyntaxKind.UnionType ? [...t.types].map(unwrap) : t.kind === SyntaxKind.TypeReference ? [t] : undefined;
      const plain = (ref) => ref.kind === SyntaxKind.TypeReference && !ref.typeArguments?.length;
      if (!refs || !refs.every(plain)) {
        // A member that is a union of other types is listed as itself.
        if (via.length) return false;
        fail(`${sym.name} is not a union of plain type references`);
      }
      // Listed by name: reordering a union is no change.
      const listed = refs.map((ref) => normalize(src(ref))).sort(byName).join(" | ");
      if (via.length) aliases.push({ name: sym.name, text: listed, doc: doc(nodes[0]), via });
      for (const ref of refs) {
        const member = this.symbolAt(ref.typeName) ?? fail(`${normalize(src(ref))} is not declared`);
        if (!this.isOwn(member) || !walk(member, [...via, sym.name])) members.push({ symbol: member, via: [...via, sym.name] });
      }
      return true;
    };
    if (!walk(symbol, [])) fail(`${symbol.name} is not a union of type references`);
    return { members, aliases };
  }

  /** The docs of a symbol's own declarations. */
  docs(symbol) {
    return this.declarations(symbol).map(doc).filter(Boolean);
  }

  /** The literal value of a member's type ('system' → system; a union joins with |). */
  literal(members, key) {
    const member = members.find((m) => m.name && src(m.name) === key);
    if (!member?.type) return undefined;
    const t = unwrap(member.type);
    const types = t.kind === SyntaxKind.UnionType ? [...t.types].map(unwrap) : [t];
    if (!types.every((x) => x.kind === SyntaxKind.LiteralType)) return undefined;
    return types.map((x) => src(x).slice(1, -1)).join("|");
  }

  /**
   * The Query methods sdk.mjs implements by sending a control request, by
   * subtype: the method around each request({subtype:"..."}) call. A
   * heuristic over bundled code; a subtype no method sends is absent.
   */
  requestMethods() {
    const keywords = new Set(["if", "for", "while", "switch", "catch", "function", "with", "return"]);
    const sent = new Map();
    for (const match of this.mjs.matchAll(/request\(\{subtype:"([\w-]+)"/g)) {
      const before = this.mjs.slice(Math.max(0, match.index - 3000), match.index);
      const defs = [...before.matchAll(/(?:^|[;{}),\s])(?:async\s+)?([A-Za-z_$][\w$]*)\(([\w$,]*)\)\{/g)].filter((d) => !keywords.has(d[1]));
      const method = defs.at(-1)?.[1];
      if (!method) continue;
      if (!sent.has(match[1])) sent.set(match[1], new Set());
      sent.get(match[1]).add(method);
    }
    return new Map([...sent].map(([subtype, methods]) => [subtype, [...methods].sort(byName)]));
  }
}

/** Inline object types inside a type, not crossing into one another. */
function literalsIn(node) {
  const found = [];
  const visit = (n) => {
    if (n.kind === SyntaxKind.TypeLiteral && n.members.length) found.push(n);
    else n.forEachChild(visit);
  };
  visit(node);
  return found;
}

/**
 * A type as text, with each inline object type (to MAX_DEPTH) shown as {…}
 * and listed after it; identical ones once.
 */
function typeOf(node, depth) {
  if (!node) return { text: "", groups: [] };
  const literals = depth < MAX_DEPTH ? literalsIn(node) : [];
  if (!literals.length) return { text: clip(normalize(src(node))), groups: [] };
  const sf = node.getSourceFile();
  let text = "";
  let at = node.getStart(sf);
  const seen = new Map();
  for (const literal of literals) {
    text += sf.text.slice(at, literal.getStart(sf)) + "{…}";
    at = literal.getEnd();
    const key = normalize(src(literal));
    if (!seen.has(key)) seen.set(key, literal);
  }
  text += sf.text.slice(at, node.getEnd());
  return { text: clip(normalize(text)), groups: [...seen.values()].map((l) => [...l.members]) };
}

/** Markdown bullets of members: name, optionality, type and doc, inline object types nested. */
function renderMembers(members, depth = 0) {
  const pad = "  ".repeat(depth);
  const lines = [];
  for (const member of members) {
    let head;
    let type = { text: "", groups: [] };
    switch (member.kind) {
      case SyntaxKind.PropertySignature:
        head = code(`${src(member.name)}${member.postfixToken?.kind === SyntaxKind.QuestionToken ? "?" : ""}`);
        type = typeOf(member.type, depth);
        head += type.text ? `: ${code(type.text)}` : "";
        if (member.modifiers?.length) head = `${normalize([...member.modifiers].map(src).join(" "))} ${head}`;
        break;
      case SyntaxKind.IndexSignature:
        head = code(`[${normalize([...member.parameters].map(src).join(", "))}]`);
        type = typeOf(member.type, depth);
        head += `: ${code(type.text)}`;
        break;
      default:
        // Methods and call signatures: their signature as text.
        head = code(clip(normalize(src(member)).replace(/;$/, "")));
    }
    lines.push(`${pad}- ${head}`);
    const d = doc(member);
    if (d) lines.push(indent(d, `${pad}  `));
    if (type.groups.length === 1) lines.push(...renderMembers(type.groups[0], depth + 1));
    else {
      type.groups.forEach((group, i) => {
        lines.push(`${pad}  - {…} ${i + 1}:`);
        lines.push(...renderMembers(group, depth + 2));
      });
    }
  }
  return lines;
}

function renderShape(shape, heading, lines, notes = []) {
  lines.push(heading, "");
  for (const d of shape.docs) lines.push(d, "");
  for (const note of notes) lines.push(note, "");
  for (const e of shape.extra) lines.push(code(e), "");
  const body = renderMembers(shape.members);
  if (body.length) lines.push(...body, "");
}

/** A union's own doc and the aliases its members are reached through. */
function renderUnion(sdk, symbol, union, lines) {
  for (const d of sdk.docs(symbol)) lines.push(d, "");
  if (!union.aliases.length) return;
  lines.push("Members reached through these aliases:", "");
  for (const alias of [...union.aliases].sort((a, b) => byName(a.name, b.name))) {
    lines.push(`- ${code(alias.name)} = ${code(clip(alias.text))}`);
    if (alias.doc) lines.push(indent(alias.doc, "  "));
  }
  lines.push("");
}

function atLeast(what, count, minimum) {
  if (count < minimum) fail(`${what}: ${count}, expected at least ${minimum}; are the declarations still read right?`);
}

function load() {
  const require = createRequire(join(worker, "package.json"));
  const dir = dirname(require.resolve(sdkName));
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const mjs = readFileSync(join(dir, "sdk.mjs"), "utf8");
  const files = ["sdk.d.ts", "sdk-tools.d.ts"].map((f) => join(dir, f));
  const api = new API({ cwd: worker });
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    const project = snapshot.getDefaultProjectForFile(files[0]);
    if (!project || snapshot.getDefaultProjectForFile(files[1]) !== project) fail("the SDK's declaration files are not in one project");
    return { pkg, sdk: new Sdk(project, files, mjs), close: () => api.close() };
  } catch (error) {
    api.close();
    throw error;
  }
}

/** The surface file's text, for the installed SDK. */
export function renderSurface() {
  const { pkg, sdk, close } = load();
  try {
    const [main, toolsFile] = sdk.files;
    const lines = [
      "# Claude Agent SDK API surface",
      "",
      `Generated by \`${REGENERATE}\` (worker/scripts/sdk-surface.mjs) from the`,
      "installed SDK's `sdk.d.ts`, `sdk-tools.d.ts` and `sdk.mjs`; do not edit. See",
      "docs/agents/sdk-upgrade.md for how to read its diff.",
      "",
      `- SDK: \`${sdkName}\` ${pkg.version}`,
      `- Claude Code: ${pkg.claudeCodeVersion}`,
      "",
      "Fields are listed as declared (through aliases, intersections, extended",
      "and merged declarations): `name?` is optional; inline object types",
      `are shown as \`{…}\` with their fields nested below (to depth ${MAX_DEPTH}); type text`,
      `over ${MAX_TYPE_TEXT} characters is cut and ends with its length and digest.`,
      "",
    ];

    // SDKMessage: by discriminant, type or type/subtype.
    const messageUnion = sdk.symbol("SDKMessage", main);
    const union = sdk.union(messageUnion);
    const messages = union.members.map(({ symbol }) => {
      const shape = sdk.shape(symbol);
      const type = sdk.literal(shape.members, "type") ?? fail(`${symbol.name} has no literal type`);
      const subtype = sdk.literal(shape.members, "subtype");
      return { name: symbol.name, shape, key: subtype ? `${type}/${subtype}` : type };
    }).sort((a, b) => byName(a.key, b.key) || byName(a.name, b.name));
    atLeast("SDKMessage members", messages.length, MINIMUM.messages);
    lines.push("## SDKMessage", "", "The members of the `SDKMessage` union, by `type` (and `subtype` where they have one).", "");
    renderUnion(sdk, messageUnion, union, lines);
    for (const { name, shape, key } of messages) renderShape(shape, `### ${code(key)} — ${name}`, lines);

    // Query, read first: its methods name the responses of control requests.
    const query = sdk.shape(sdk.symbol("Query", main));
    const methods = new Map(query.members.filter((m) => m.kind === SyntaxKind.MethodSignature).map((m) => [src(m.name), m]));
    atLeast("Query methods", methods.size, MINIMUM.queryMethods);
    const sent = sdk.requestMethods();
    atLeast("control request subtypes sent by sdk.mjs (request({subtype:\"...\"}) calls)", sent.size, MINIMUM.sentRequests);
    // Declared response and result types, listed on their own below.
    const responseNames = new Set(sdk.files[0].statements
      .filter((st) => st.kind === SyntaxKind.TypeAliasDeclaration || st.kind === SyntaxKind.InterfaceDeclaration)
      .map((st) => st.name.text).filter((n) => /(?:Response|Result)$/.test(n)));
    atLeast("Response and Result types", responseNames.size, MINIMUM.responses);

    /** The type a Query method resolves to, when it is one declared in the SDK. */
    const returned = (method) => {
      let t = unwrap(method?.type);
      if (t?.kind !== SyntaxKind.TypeReference || src(t.typeName) !== "Promise" || t.typeArguments?.length !== 1) return undefined;
      t = unwrap(t.typeArguments[0]);
      if (t.kind === SyntaxKind.UnionType) {
        const defined = [...t.types].map(unwrap).filter((x) => !(x.kind === SyntaxKind.UndefinedKeyword || src(x) === "undefined"));
        t = defined.length === 1 ? defined[0] : undefined;
      }
      if (t?.kind !== SyntaxKind.TypeReference || t.typeArguments?.length) return undefined;
      const symbol = sdk.symbolAt(t.typeName);
      return sdk.isOwn(symbol) ? symbol : undefined;
    };

    // Control requests: by subtype, with the method that sends each and its response.
    const requestUnion = sdk.symbol("SDKControlRequestInner", main);
    const requestMembers = sdk.union(requestUnion);
    const requests = requestMembers.members.map(({ symbol }) => {
      const shape = sdk.shape(symbol);
      const subtype = sdk.literal(shape.members, "subtype") ?? fail(`${symbol.name} has no literal subtype`);
      return { name: symbol.name, shape, subtype };
    }).sort((a, b) => byName(a.subtype, b.subtype));
    atLeast("control requests", requests.length, MINIMUM.requests);
    lines.push("## Control requests", "",
      "The members of `SDKControlRequestInner`, by `subtype`. For each: the Query method that sends it",
      "(found in `sdk.mjs`; not every such method is declared on `Query`), and its response type: the",
      "one named after it (`SDKControl<Name>Response`), else what that method resolves to.", "");
    renderUnion(sdk, requestUnion, requestMembers, lines);
    for (const { name, shape, subtype } of requests) {
      const senders = sent.get(subtype) ?? [];
      const sentBy = senders.length
        ? `Sent by ${senders.map((m) => `\`${m}\`${methods.has(m) ? "" : " (not declared on `Query`)"}`).join(", ")}.`
        : "Sent by no Query method in `sdk.mjs` (a request from the CLI, or one the SDK does not send).";
      const named = name.endsWith("Request") ? sdk.checker.resolveName(name.replace(/Request$/, "Response"), SymbolFlags.Type, main) : undefined;
      const response = named ?? senders.map((m) => returned(methods.get(m))).find(Boolean);
      // Without a declared type, what the declared method resolves to, as text.
      const resolves = senders.filter((m) => methods.get(m)?.type).map((m) => `\`${m}\` resolves to ${code(clip(normalize(src(methods.get(m).type))))}.`);
      const notes = [sentBy, ...(response ? [] : resolves.length ? resolves : ["Response: not declared."])];
      renderShape(shape, `### ${code(subtype)} — ${name}`, lines, notes);
      if (response && responseNames.has(response.name)) lines.push(`Response: \`${response.name}\` (under "Responses and results").`, "");
      else if (response) renderShape(sdk.shape(response), `#### Response — ${response.name}`, lines);
    }
    const declared = new Set(requests.map((r) => r.subtype));
    const undeclared = [...sent].filter(([subtype]) => !declared.has(subtype)).sort(([a], [b]) => byName(a, b));
    lines.push("## Control requests not in SDKControlRequestInner", "",
      "Subtypes `sdk.mjs` sends that `SDKControlRequestInner` does not list, with the method that sends each.", "");
    for (const [subtype, senders] of undeclared) {
      lines.push(`- ${code(subtype)}: ${senders.map((m) => `\`${m}\`${methods.has(m) ? "" : " (not declared on `Query`)"}`).join(", ")}`);
    }
    lines.push("");

    lines.push("## Responses and results", "",
      "Every type declared in `sdk.d.ts` whose name ends in `Response` or `Result`, whether or not a request above names it.", "");
    for (const name of [...responseNames].sort(byName)) renderShape(sdk.shape(sdk.symbol(name, main)), `### ${name}`, lines);

    renderShape(query, "## Query", lines);
    const options = sdk.shape(sdk.symbol("Options", main));
    atLeast("Options keys", options.members.length, MINIMUM.options);
    renderShape(options, "## Options", lines);

    const builtinSymbol = sdk.symbol("BUILTIN_TOOL_NAMES", main, SymbolFlags.Value);
    const builtin = sdk.declarations(builtinSymbol)[0];
    let names = unwrap(builtin.type);
    if (names?.kind === SyntaxKind.TypeOperator) names = unwrap(names.type);
    if (names?.kind !== SyntaxKind.TupleType) fail("BUILTIN_TOOL_NAMES is not a tuple type");
    atLeast("BUILTIN_TOOL_NAMES", names.elements.length, MINIMUM.builtinTools);
    lines.push("## BUILTIN_TOOL_NAMES", "");
    const builtinDoc = doc(builtin.parent?.parent ?? builtin) || doc(builtin);
    if (builtinDoc) lines.push(builtinDoc, "");
    lines.push(...[...names.elements].map((e) => `- ${code(src(e).slice(1, -1))}`), "");

    // Tool input schemas of sdk-tools.d.ts (ToolInputSchemas also lists ToolOutputSchemas).
    const toolUnion = sdk.symbol("ToolInputSchemas", toolsFile);
    const toolMembers = sdk.union(toolUnion);
    const inputs = toolMembers.members.filter((m) => !m.via.includes("ToolOutputSchemas"))
      .map(({ symbol }) => ({ name: symbol.name, shape: sdk.shape(symbol) })).sort((a, b) => byName(a.name, b.name));
    atLeast("tool input schemas", inputs.length, MINIMUM.toolInputs);
    atLeast("tool input fields", inputs.reduce((n, i) => n + i.shape.members.length, 0), MINIMUM.toolFields);
    lines.push("## Tool input schemas", "", "The members of `ToolInputSchemas` in `sdk-tools.d.ts`, without `ToolOutputSchemas`.", "");
    renderUnion(sdk, toolUnion, { ...toolMembers, aliases: toolMembers.aliases.filter((a) => a.name !== "ToolOutputSchemas" && !a.via.includes("ToolOutputSchemas")) }, lines);
    for (const { name, shape } of inputs) renderShape(shape, `### ${name}`, lines);

    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  } finally {
    close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = renderSurface();
  if (process.argv.includes("--stdout")) {
    process.stdout.write(text);
  } else {
    let old = "";
    try {
      old = readFileSync(SURFACE_FILE, "utf8");
    } catch {
      // Not generated yet.
    }
    if (old !== text) writeFileSync(SURFACE_FILE, text);
    console.log(`sdk-surface: ${old === text ? "unchanged" : "wrote"} worker/sdk-surface.generated.md (${Buffer.byteLength(text)} bytes)`);
  }
}
