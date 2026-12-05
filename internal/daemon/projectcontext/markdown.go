package projectcontext

import (
	"context"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/textutil"
)

type memoryScan struct {
	ctx       context.Context
	content   strings.Builder
	imports   []string
	doImports bool
	inComment bool
}

type fence struct {
	marker                byte
	width, quotes, indent int
}

func scanMemory(ctx context.Context, source string, budget int, imports bool) *memoryScan {
	m := &memoryScan{ctx: ctx, doImports: imports}
	m.content.Grow(min(len(source), budget))
	var code fence
	for len(source) != 0 && ctx.Err() == nil {
		line := source[:lineEnd(source)]
		body, quotes := quotePrefix(line)
		if !m.inComment && code.line(body, quotes) {
			m.content.WriteString(line)
			source = source[len(line):]
			continue
		}
		if m.inComment || strings.HasPrefix(strings.TrimLeft(body, " "), "<!--") && !indentedCode(body) {
			end := strings.Index(source, "-->")
			if end < 0 {
				break
			}
			end += len("-->")
			if tail := source[end:]; !m.inComment && strings.TrimSpace(tail[:lineEnd(tail)]) == "" {
				end += lineEnd(tail)
			}
			m.inComment = false
			source = source[end:]
			continue
		}
		if indentedCode(body) || strings.TrimSpace(body) == "" {
			m.content.WriteString(line)
			source = source[len(line):]
			continue
		}

		// Code spans can cross lines in a paragraph. Blank lines, a new
		// fenced block and a block comment end the paragraph.
		end := len(line)
		for end < len(source) && ctx.Err() == nil {
			next := source[end:]
			width := lineEnd(next)
			body, nextQuotes := quotePrefix(next[:width])
			marker, _, _ := openingFence(body)
			if nextQuotes != quotes || strings.TrimSpace(body) == "" || marker != 0 ||
				strings.HasPrefix(strings.TrimLeft(body, " "), "<!--") && !indentedCode(body) {
				break
			}
			end += width
		}
		m.paragraph(source[:end], max(0, budget-m.content.Len()))
		source = source[end:]
	}
	return m
}

func lineEnd(text string) int {
	end := strings.IndexAny(text, "\r\n")
	if end < 0 {
		return len(text)
	}
	if text[end] == '\r' && end+1 < len(text) && text[end+1] == '\n' {
		return end + 2
	}
	return end + 1
}

func indentedCode(line string) bool {
	spaces := leadingSpaces(line)
	return spaces >= 4 || spaces < len(line) && line[spaces] == '\t'
}

func (f *fence) line(body string, quotes int) bool {
	if f.marker != 0 {
		if quotes < f.quotes || quotes == f.quotes && leadingSpaces(body) < f.indent && strings.TrimSpace(body) != "" {
			f.marker = 0
		} else {
			if quotes == f.quotes {
				marker, width, tail := fenceMarker(body, f.indent+3)
				if marker == f.marker && width >= f.width && strings.TrimSpace(tail) == "" {
					f.marker = 0
				}
			}
			return true
		}
	}
	marker, width, indent := openingFence(body)
	if marker == 0 {
		return false
	}
	*f = fence{marker: marker, width: width, quotes: quotes, indent: indent}
	return true
}

func (m *memoryScan) paragraph(text string, budget int) {
	ends := codeEnds(m.ctx, text, budget)
	start := 0
	var tokens strings.Builder
	separate := func(end int) {
		plain := text[start:end]
		m.content.WriteString(plain)
		if m.doImports {
			tokens.WriteString(plain)
			// Keep delimiters around a code span or comment available for
			// link and emphasis parsing while preserving a text boundary.
			tokens.WriteByte('\t')
		}
	}
	for i := 0; i < len(text) && m.ctx.Err() == nil; {
		j := strings.IndexAny(text[i:], "\x60<")
		if j < 0 {
			break
		}
		i += j
		switch {
		case text[i] == '\x60':
			end := i + 1
			for end < len(text) && text[end] == '\x60' && m.ctx.Err() == nil {
				end++
			}
			open := i
			if escaped(text, open) {
				open++
			}
			if open < len(ends) && ends[open] != 0 {
				separate(open)
				end = int(ends[open])
				m.content.WriteString(text[open:end])
				start = end
			}
			i = end
		case strings.HasPrefix(text[i:], "<!--") && !escaped(text, i):
			separate(i)
			end := strings.Index(text[i+4:], "-->")
			if end < 0 {
				m.inComment = true
				start = len(text)
				break
			}
			i += 4 + end + 3
			start = i
		default:
			i++
		}
		if m.inComment {
			break
		}
	}
	tail := text[start:]
	m.content.WriteString(tail)
	if m.doImports {
		if tokens.Len() != 0 {
			tokens.WriteString(tail)
			tail = tokens.String()
		}
		if strings.ContainsRune(tail, '@') {
			m.textTokens(tail)
		}
	}
}

// Index matching backtick runs in one reverse pass. Neither an unclosed run
// nor a succession of different widths can trigger repeated look-ahead.
func codeEnds(ctx context.Context, text string, budget int) []int32 {
	end := min(len(text), budget)
	if !strings.ContainsRune(text[:end], '\x60') {
		return nil
	}
	if end < len(text) && text[end] == '\x60' {
		for end > 0 && text[end-1] == '\x60' && ctx.Err() == nil {
			end--
		}
	}
	ends := make([]int32, end)
	next := make(map[int]int32)
	for end > 0 && ctx.Err() == nil {
		if text[end-1] != '\x60' {
			end--
			continue
		}
		start := end - 1
		for start > 0 && text[start-1] == '\x60' && ctx.Err() == nil {
			start--
		}
		width := end - start
		ends[start] = next[width]
		if width > 1 && escaped(text, start) {
			ends[start+1] = next[width-1]
		}
		next[width] = int32(end)
		end = start
	}
	return ends
}

// Inline markup separates text tokens from formatting and link destinations.
// The source spelling is preserved in content.
var inlineMarkup = regexp.MustCompile(`\*\*\*([^\n]+?)\*\*\*|\*\*([^\n]+?)\*\*|__([^\n]+?)__|\*([^*\n]+)\*|_([^_\n]+)_|~~([^~\n]+)~~|\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)|<[^<>\s@]+:[^<>\s]+>|</?[a-zA-Z][^<>]*>`)

func (m *memoryScan) textTokens(text string) {
	start := 0
	for search := 0; search < len(text) && m.ctx.Err() == nil; {
		ix := inlineMarkup.FindStringSubmatchIndex(text[search:])
		if ix == nil {
			break
		}
		open, end := search+ix[0], search+ix[1]
		if escaped(text, open) || text[open] == '_' && open > 0 && precedingWord(text[:open]) {
			search = open + 1
			continue
		}
		m.importTokens(text[start:open])
		for i := 2; i < len(ix); i += 2 {
			if ix[i] >= 0 {
				m.textTokens(text[search+ix[i] : search+ix[i+1]])
				break
			}
		}
		start, search = end, end
	}
	m.importTokens(text[start:])
}

func precedingWord(text string) bool {
	r, _ := utf8.DecodeLastRuneInString(text)
	return unicode.IsLetter(r) || unicode.IsNumber(r)
}

func (m *memoryScan) importTokens(text string) {
	for pos := 0; pos < len(text) && m.ctx.Err() == nil; {
		at := strings.IndexByte(text[pos:], '@')
		if at < 0 {
			return
		}
		at += pos
		pos = at + 1
		if at != 0 {
			before, _ := utf8.DecodeLastRuneInString(text[:at])
			if !textutil.IsJSSpace(before) {
				continue
			}
		}
		for pos < len(text) && m.ctx.Err() == nil {
			if text[pos] == '\\' {
				if !strings.HasPrefix(text[pos:], "\\ ") {
					break
				}
				pos += 2
				continue
			}
			r, n := utf8.DecodeRuneInString(text[pos:])
			if textutil.IsJSSpace(r) {
				break
			}
			pos += n
		}
		raw := text[at+1 : pos]
		if len(raw) > maxPathBytes {
			continue
		}
		path, _, _ := strings.Cut(raw, "#")
		if validImportStart(path) {
			m.imports = append(m.imports, strings.ReplaceAll(path, "\\ ", " "))
		}
	}
}

func validImportStart(path string) bool {
	if path == "" || path == "/" {
		return false
	}
	ch := path[0]
	return ch == '/' || strings.HasPrefix(path, "~/") || ch == '.' || ch == '_' || ch == '-' ||
		ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9'
}

func quotePrefix(line string) (string, int) {
	quotes := 0
	for {
		body := line[min(leadingSpaces(line), 3):]
		if !strings.HasPrefix(body, ">") {
			return line, quotes
		}
		line = strings.TrimPrefix(body[1:], " ")
		quotes++
	}
}

func leadingSpaces(line string) int {
	return len(line) - len(strings.TrimLeft(line, " "))
}

func fenceMarker(line string, maxIndent int) (byte, int, string) {
	line = line[min(leadingSpaces(line), maxIndent):]
	if len(line) < 3 || (line[0] != '`' && line[0] != '~') {
		return 0, 0, ""
	}
	width := 1
	for width < len(line) && line[width] == line[0] {
		width++
	}
	if width < 3 {
		return 0, 0, ""
	}
	return line[0], width, line[width:]
}

func openingFence(line string) (byte, int, int) {
	indent := listPrefix(line)
	marker, width, tail := fenceMarker(line[indent:], 3)
	if marker == '`' && strings.ContainsRune(tail, '`') {
		return 0, 0, 0
	}
	return marker, width, indent
}

// listPrefix recognizes a fence opened on the same line as a list marker.
func listPrefix(line string) int {
	start := leadingSpaces(line)
	if start > 3 || start == len(line) {
		return 0
	}
	end := start
	for end < len(line) && end-start < 9 && line[end] >= '0' && line[end] <= '9' {
		end++
	}
	if end+1 >= len(line) || line[end+1] != ' ' {
		return 0
	}
	if end == start && !strings.ContainsRune("-+*", rune(line[end])) ||
		end > start && !strings.ContainsRune(".)", rune(line[end])) {
		return 0
	}
	space := leadingSpaces(line[end+1:])
	if space > 4 {
		return 0
	}
	return end + 1 + space
}

func escaped(line string, at int) bool {
	start := at
	for start > 0 && line[start-1] == '\\' {
		start--
	}
	return (at-start)%2 != 0
}
