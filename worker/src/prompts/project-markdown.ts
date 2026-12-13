// Keep this scanner in step with internal/daemon/projectcontext/markdown.go.
export const maxPathBytes = 4096;

function escaped(text: string, at: number): boolean {
  let start = at;
  while (text[start - 1] === "\\") start--;
  return (at - start) % 2 === 1;
}

function importTokens(text: string, imports: string[]) {
  for (const match of text.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])*)/gu)) {
    const raw = match[1];
    if (Buffer.byteLength(raw) > maxPathBytes) continue;
    const path = raw.split("#", 1)[0];
    if (path !== "/" && /^(?:[./_a-zA-Z0-9-]|~\/)/.test(path)) imports.push(path.replaceAll("\\ ", " "));
  }
}

// A label ends at its first ']', and a destination permits one level of
// balanced parentheses. Scan backwards so every '(' can reuse the result
// after the next ')', even for thousands of overlapping incomplete links.
function linkEnds(text: string) {
  if (!text.includes("](")) return;
  const ends = new Int32Array(text.length);
  let end = 0, afterClose = 0, bracket = -1, destination = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    switch (text[i]) {
      case "\n":
        end = afterClose = destination = 0;
        break;
      case ")":
        afterClose = end;
        end = i + 1;
        break;
      case "(":
        if (text[i - 1] === "]") ends[i] = end;
        end = afterClose;
        afterClose = 0;
        break;
      case "]":
        bracket = i;
        destination = text[i + 1] === "(" ? ends[i + 1] : 0;
        break;
      case "[":
        if (destination && bracket > i + 1) ends[i] = bracket;
        break;
    }
  }
  return ends;
}

// Read emphasis and link labels as separate tokens, ignoring link targets and tags.
function textTokens(text: string, imports: string[]) {
  if (!text.includes("@")) return;
  const links = linkEnds(text);
  const markup = /\*\*\*([^\n]+?)\*\*\*|\*\*([^\n]+?)\*\*|__([^\n]+?)__|\*([^*\n]+)\*|_([^_\n]+)_|~~([^~\n]+)~~|\[|<[^<>]*>/gu;
  let start = 0;
  for (let m; (m = markup.exec(text));) {
    const marker = m[0][0];
    if (escaped(text, m.index) || (marker === "_" && /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, m.index - 2), m.index)))) {
      markup.lastIndex = m.index + 1;
      continue;
    }
    let label;
    if (marker === "[") {
      const bracket = links?.[m.index];
      if (!bracket) continue;
      label = text.slice(m.index + 1, bracket);
      markup.lastIndex = links![bracket + 1];
    } else if (marker === "<") {
      if (!/^<\/?[a-zA-Z]|^<[^<>\s@][^<>\s@:]*:[^<>\s]+>$/u.test(m[0])) {
        markup.lastIndex = m.index + 1;
        continue;
      }
    } else {
      label = m.slice(1).find(Boolean);
    }
    importTokens(text.slice(start, m.index), imports);
    if (label) textTokens(label, imports);
    start = markup.lastIndex;
  }
  importTokens(text.slice(start), imports);
}

function paragraph(text: string, budget: number, imports?: string[]) {
  // Pair equal-width backtick runs in reverse, within the remaining byte budget.
  const ends = new Map<number, number>();
  const next = new Map<number, number>();
  const limit = Buffer.byteLength(text) <= budget ? text.length : Buffer.from(text).subarray(0, budget).toString().length;
  for (const run of [...text.slice(0, limit).matchAll(/`+/g)].reverse()) {
    const width = run[0].length;
    const end = run.index + width;
    if (text[end] === "`") continue;
    const offset = escaped(text, run.index) ? 1 : 0;
    const close = next.get(width - offset);
    if (close) ends.set(run.index + offset, close);
    next.set(width, end);
  }
  let content = "", tokens = "", start = 0, inComment = false;
  const markers = /`+|<!--/g;
  for (let m; (m = markers.exec(text));) {
    const comment = m[0] === "<!--";
    const offset = escaped(text, m.index) ? 1 : 0;
    const open = m.index + offset;
    const close = ends.get(open);
    if ((comment && offset) || (!comment && !close)) continue;
    const plain = text.slice(start, open);
    content += plain;
    tokens += plain + "\t";
    if (comment) {
      const end = text.indexOf("-->", markers.lastIndex);
      inComment = end < 0;
      start = inComment ? text.length : end + 3;
    } else if (close) {
      content += text.slice(open, close);
      start = close;
    }
    markers.lastIndex = start;
  }
  const tail = text.slice(start);
  if (imports) textTokens(tokens + tail, imports);
  return { content: content + tail, inComment };
}

function lineAt(source: string, start: number) {
  const line = /[^\r\n]*(?:\r\n?|\n|$)/y;
  line.lastIndex = start;
  const raw = line.exec(source)![0];
  const quoted = /^(?: {0,3}> ?)*/.exec(raw)![0];
  const quotes = quoted.split(">").length - 1;
  const body = raw.slice(quoted.length);
  const spaces = /^ */.exec(body)![0].length;
  const indented = spaces >= 4 || body[spaces] === "\t";
  const comment = !indented && body.startsWith("<!--", spaces);
  const indent = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?! )/.exec(body)?.[0].length ?? 0;
  const marker = /^ {0,3}(`{3,}|~{3,})/.exec(body.slice(indent));
  const fence = marker && !(marker[1][0] === "`" && body.includes("`", indent + marker[0].length))
    ? { quotes, indent, marker: marker[1] } : undefined;
  return { raw, body, quotes, spaces, indented, comment, fence, blank: !body.trim() };
}

export function scanMarkdown(source: string, budget: number, collect: boolean) {
  let content = "", used = 0, inComment = false;
  const imports: string[] = [];
  let fence: ReturnType<typeof lineAt>["fence"];
  for (let pos = 0; pos < source.length;) {
    const line = lineAt(source, pos);
    if (fence && (line.quotes < fence.quotes ||
        (line.quotes === fence.quotes && line.spaces < fence.indent && !line.blank))) fence = undefined;
    if (inComment || (!fence && line.comment)) {
      const end = source.indexOf("-->", pos);
      if (end < 0) break;
      pos = end + 3;
      const tail = lineAt(source, pos).raw;
      if (!inComment && !tail.trim()) pos += tail.length;
      inComment = false;
      continue;
    }
    const part = line.raw;
    if (fence) {
      const closing = line.body.slice(line.spaces).trimEnd();
      if (line.quotes === fence.quotes && line.spaces <= fence.indent + 3 &&
          closing.startsWith(fence.marker) && /^(?:`+|~+)$/.test(closing)) fence = undefined;
    } else if (line.fence) {
      fence = line.fence;
    } else if (!line.indented && !line.blank) {
      let end = pos + part.length;
      while (end < source.length) {
        const next = lineAt(source, end);
        if (next.quotes !== line.quotes || next.blank || next.fence || next.comment) break;
        end += next.raw.length;
      }
      const parsed = paragraph(source.slice(pos, end), Math.max(0, budget - used), collect ? imports : undefined);
      inComment = parsed.inComment;
      content += parsed.content;
      used += Buffer.byteLength(parsed.content);
      pos = end;
      continue;
    }
    content += part;
    used += Buffer.byteLength(part);
    pos += part.length;
  }
  return { content, imports };
}
