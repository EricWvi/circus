package fstools

import (
	"context"
	"fmt"
	"os"
	"strings"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
)

// Edit is a stateless file-editing tool.
type Edit struct{}

// NewEdit returns a stateless Edit tool.
func NewEdit() *Edit { return &Edit{} }

// Name returns the device call tool name.
func (*Edit) Name() string { return "edit" }

// Run replaces matching file text and returns its resulting hash.
func (*Edit) Run(ctx context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	r := call.GetEdit()
	if r.GetOldString() == r.GetNewString() {
		return toolError("No changes to make: old_string and new_string are exactly the same."), nil
	}
	path, cwd, err := resolve(r.GetPath(), r.GetCwd())
	if err != nil {
		return nil, err
	}
	target, err := targetFile(path, r.GetPath(), r.GetAllowedRoot(), true)
	if err != nil {
		return output(err.Error(), true), nil
	}
	defer target.close()
	unlock := lockPath(path)
	defer unlock()
	if rejection, err := target.files.symlinkRejection(target.name, path); err != nil {
		return toolError(err.Error()), nil
	} else if rejection != nil {
		return rejection, nil
	}
	data, info, err := target.files.load(target.name, path)
	created := os.IsNotExist(err)
	if created && r.GetOldString() != "" {
		return toolError(missing(cwd)), nil
	}
	if err != nil && !created {
		// Inferred: uncaptured Edit filesystem errors use tool-use-error with OS text.
		return toolError(err.Error()), nil
	}
	// An empty old_string on a non-empty file fails before any encoding check.
	// Byte-order marks do not count: a UTF-8 or UTF-16LE BOM-only file is empty.
	decoded := textutil.Decode(data)
	if r.GetOldString() == "" && len(decoded.Text) != 0 {
		return toolError("Cannot create new file - file already exists."), nil
	}
	// The NUL window counts raw bytes, a UTF-8 byte-order mark included.
	if decoded.Encoding != textutil.EncodingUTF16LE && hasNULPrefix(data) {
		return toolError(nulError), nil
	}
	if decoded.Encoding == textutil.EncodingUTF16LE && len(data)%2 != 0 {
		return toolError("File starts with the UTF-16LE byte-order mark (FF FE) but has an odd number of bytes. Saving it would drop its last byte, so nothing was written. Fix its length with a shell command, or ask the user, then Read it again."), nil
	}
	// Inferred: Edit refuses malformed UTF-16LE because re-encoding would
	// rewrite invalid code units; native captured valid UTF-16 and invalid UTF-8.
	if decoded.InvalidUTF8 || decoded.InvalidUTF16 {
		return toolError(encodingError), nil
	}
	modified := changed(r.ExpectedSha256, data)
	newString := r.GetNewString()
	if len(decoded.Text) > 0 {
		// Filling a missing or empty file preserves whitespace.
		newString = stripForWrite(r.GetPath(), newString)
	}
	// The file is normalized to LF for matching, but old_string and new_string
	// are used as given: an old_string with CRLF does not match, and CRLF in
	// new_string survives in an LF file. Unchanged lines keep their endings.
	old, replacement := r.GetOldString(), newString
	shownOld := textutil.NodeUTF8([]byte(r.GetOldString()))
	text := strings.ReplaceAll(decoded.Text, "\r\n", "\n")
	// The line-ending window counts a UTF-8 byte-order mark as one code unit,
	// though matching and the written text exclude it; Encode writes it back.
	window := decoded.Text
	if decoded.Encoding == textutil.EncodingUTF8BOM {
		window = textutil.UTF8BOM + window
	}
	eol := lineEnding(window)
	var content string
	var resultSize int64
	if old == "" {
		if modified {
			return toolError(modifiedError), nil
		}
		content = replacement
		resultSize = int64(len(replacement))
	} else {
		var count int
		content, count, resultSize, old, err = replaceText(ctx, decoded.Text, text, old, replacement, r.GetReplaceAll(), eol)
		if err != nil {
			return nil, err
		}
		if count == 0 {
			if modified {
				return toolError(modifiedError), nil
			}
			return toolError("String to replace not found in file.\nString: " + shownOld), nil
		}
		if count > 1 && !r.GetReplaceAll() {
			return toolError(fmt.Sprintf("Found %d matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: %s", count, shownOld)), nil
		}
	}
	// Inferred: reject an expanded result before allocating it, using the same
	// whole-file limit as the input. With replace_all=false only one match counts.
	if resultSize > wholeFileSizeLimitBytes || editDiskSize(content, decoded.Encoding) > wholeFileSizeLimitBytes {
		return toolError(wholeFileSizeError), nil
	}
	raw := decoded.Encode(content)
	if err := target.files.writeFile(ctx, target.name, raw, info); err != nil {
		return toolError(err.Error()), nil
	}
	body := fmt.Sprintf("The file %s has been updated successfully.", r.GetPath())
	if r.GetReplaceAll() {
		body = fmt.Sprintf("The file %s has been updated. All occurrences were successfully replaced.", r.GetPath())
	}
	// An Edit can preserve full context or create it for a new file.
	// A partial Read suppresses the excerpt only for the first Edit.
	var visibility circusv1.FileVisibility
	switch {
	case modified:
		body += modifiedContext
	case created || r.ExpectedSha256 != nil && r.Visibility == circusv1.FileVisibility_FILE_VISIBILITY_FULL:
		visibility = circusv1.FileVisibility_FILE_VISIBILITY_FULL
		body += currentContext
	case r.ExpectedSha256 == nil || r.Visibility != circusv1.FileVisibility_FILE_VISIBILITY_PARTIAL:
		body += editPreview(text, content, old, replacement)
	}
	result := output(body, false)
	result.Detail = &circusv1.DeviceResult_Edit{Edit: &circusv1.EditResult{
		Sha256: hash(raw), ModifiedSinceRead: modified, Created: created, Visibility: visibility,
	}}
	return result, nil
}

// lineEndingWindowUnits is the decoded prefix, in UTF-16 code units, whose
// line endings decide Edit's output ending: an LF at code unit 4095 counts,
// one at 4096 does not. A CJK character is one unit and an emoji two; a
// UTF-16LE file counts its decoded text without the byte-order mark.
const lineEndingWindowUnits = 4096

// lineEnding returns CRLF when CRLF endings outnumber lone LF endings in the
// first 4096 UTF-16 code units of the decoded text, and LF otherwise, ties
// included.
func lineEnding(text string) string {
	crlf, lf, units := 0, 0, 0
	previous := rune(0)
	for _, r := range text {
		units++
		if r > 0xffff {
			units++
		}
		if units > lineEndingWindowUnits {
			break
		}
		if r == '\n' {
			if previous == '\r' {
				crlf++
			} else {
				lf++
			}
		}
		previous = r
	}
	if crlf > lf {
		return "\r\n"
	}
	return "\n"
}

func editDiskSize(content string, encoding textutil.Encoding) int64 {
	if encoding == textutil.EncodingUTF8BOM {
		return int64(len(content)) + 3
	}
	if encoding != textutil.EncodingUTF16LE {
		return int64(len(content))
	}
	size := int64(2)
	for _, r := range content {
		size += 2
		if r > 0xffff {
			size += 2
		}
	}
	return size
}

func editedSize(contentLength, oldLength, replacementLength, count int, replaceAll bool) int64 {
	replacements := 1
	if replaceAll {
		replacements = count
	}
	return int64(contentLength) + int64(replacements)*(int64(replacementLength)-int64(oldLength))
}

// deletionPattern extends a deleted old_string with its following LF: when
// the replacement is empty, old_string does not end in LF and the content holds
// old_string followed by LF, that longer text is what gets replaced, so a
// deleted line takes its line ending along. Matching and the match count still
// use old_string alone; with replace_all, occurrences without a following LF
// are then left in place.
func deletionPattern(content, old, replacement string) string {
	if replacement == "" && !strings.HasSuffix(old, "\n") && strings.Contains(content, old+"\n") {
		return old + "\n"
	}
	return old
}

func replaceLiteral(raw, content, pattern, replacement string, replaceAll bool, eol string) (string, int64) {
	count := 1
	if replaceAll {
		count = strings.Count(content, pattern)
	}
	resultSize := editedSize(len(content), len(pattern), len(replacement), count, true)
	if resultSize > wholeFileSizeLimitBytes {
		return "", resultSize
	}
	// A leading LF can pair with a CR just outside a match.
	extra := strings.Count(replacement, "\n") - strings.Count(replacement, "\r\n")
	if strings.HasPrefix(replacement, "\n") {
		extra--
	}
	if raw == content {
		return strings.Replace(content, pattern, replacement, count), resultSize
	}
	// An extra CR before CRLF survives normalization as a CRLF pair.
	// Native then falls back to its single-ending writer for the whole file.
	if strings.Contains(content, "\r\n") {
		if eol == "\r\n" {
			if minimum := resultSize + int64(count)*int64(extra); minimum > wholeFileSizeLimitBytes {
				return "", minimum
			}
		}
		updated := strings.Replace(content, pattern, replacement, count)
		if eol == "\r\n" {
			updated = strings.ReplaceAll(strings.ReplaceAll(updated, "\r\n", "\n"), "\n", eol)
		}
		return updated, resultSize
	}
	// Advance raw and LF-normalized cursors together. Splice whole affected
	// lines so unchanged lines outside the edit keep their original bytes.
	var out strings.Builder
	var previous string
	for count > 0 {
		start := strings.Index(content, pattern)
		first := strings.LastIndexByte(content[:start], '\n') + 1
		end := start + len(pattern)
		matches := 1
		// Adjacent changed lines form one replacement block. Count every
		// non-overlapping match in it, including matches spanning lines.
		for {
			if content[end-1] != '\n' {
				if n := strings.IndexByte(content[end:], '\n'); n >= 0 {
					end += n + 1
				} else {
					end = len(content)
				}
			}
			cursor := start + len(pattern)
			next := strings.Index(content[cursor:], pattern)
			if matches == count || next < 0 {
				break
			}
			start = cursor + next
			if start >= end && strings.Contains(content[end:start], "\n") {
				break
			}
			end = max(end, start+len(pattern))
			matches++
		}
		head, rest := takeLines(raw, content[:first])
		block, tail := takeLines(rest, content[first:end])
		out.WriteString(head)
		if head != "" {
			previous = head
		}
		crlf := eol == "\r\n" && changedCRLF(block, previous, tail)
		if crlf {
			// Reject a block that cannot fit even before allocating its LF
			// form and before materializing the extra carriage returns.
			minimum := int64(out.Len()) + editedSize(end-first, len(pattern), len(replacement)+extra, matches, true)
			if minimum > wholeFileSizeLimitBytes {
				return "", minimum
			}
		}
		updated := strings.Replace(content[first:end], pattern, replacement, matches)
		// An insertion can repeat the next untouched lines. Include them
		// in the alignment so the earlier copies inherit their raw endings.
		if added, ok := strings.CutPrefix(updated, content[first:end]); ok && added != "" {
			limit := len(content)
			if matches < count {
				limit = start
			}
			if extra := repeatedPrefix(content[first:end], updated, added, content[end:limit]); extra > 0 {
				updated += content[end : end+extra]
				end += extra
				block, tail = takeLines(rest, content[first:end])
			}
		}
		writeEditLines(&out, previous, block, content[first:end], updated, eol, crlf)
		previous = block
		count -= matches
		raw, content = tail, content[end:]
	}
	out.WriteString(raw)
	return out.String(), resultSize
}

func writeChanged(out *strings.Builder, text string, crlf bool) {
	if crlf {
		text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\n", "\r\n")
	}
	out.WriteString(text)
}

func takeLines(raw, normalized string) (string, string) {
	if normalized == "" {
		return "", raw
	}
	if normalized[len(normalized)-1] != '\n' {
		return raw, ""
	}
	end := 0
	for range strings.Count(normalized, "\n") {
		end += strings.IndexByte(raw[end:], '\n') + 1
	}
	return raw[:end], raw[end:]
}

func replaceText(ctx context.Context, raw, content, old, replacement string, replaceAll bool, eol string) (string, int, int64, string, error) {
	if count := strings.Count(content, old); count > 0 {
		if count > 1 && !replaceAll {
			return "", count, editedSize(len(content), len(old), len(replacement), count, false), old, nil
		}
		result, resultSize := replaceLiteral(raw, content, deletionPattern(content, old, replacement), replacement, replaceAll, eol)
		return result, count, resultSize, old, nil
	}
	if !strings.ContainsAny(old, "\"'“”‘’") {
		return "", 0, 0, "", nil
	}
	// Inferred: quote tolerance is a fallback after literal matching, limited
	// to straight/curly double and single quotes; no other fuzzy matching is performed.
	pattern := strings.Map(normalizeQuote, old)
	failure, err := quoteFailureTable(ctx, pattern)
	if err != nil {
		return "", 0, 0, "", err
	}
	count := 0
	firstStart, firstEnd := 0, 0
	err = scanQuoteMatches(ctx, content, pattern, failure, func(start, end int) {
		count++
		if count == 1 {
			firstStart, firstEnd = start, end
		}
	})
	if err != nil || count == 0 {
		return "", count, int64(len(content)), "", err
	}
	// The edit uses the file's own text of the first match: only occurrences
	// identical to it count and are replaced, also with replace_all, so another
	// curly variant of the same words neither makes the match ambiguous nor
	// changes. A deletion extends that text by the following LF when the
	// content holds one after it.
	actual := content[firstStart:firstEnd]
	count = strings.Count(content, actual)
	if count > 1 && !replaceAll {
		return "", count, int64(len(content)), actual, nil
	}
	pattern, text := deletionPattern(content, actual, replacement), quoteReplacement(actual, replacement)
	result, resultSize := replaceLiteral(raw, content, pattern, text, replaceAll, eol)
	return result, count, resultSize, actual, nil
}

func normalizeQuote(r rune) rune {
	switch r {
	case '“', '”':
		return '"'
	case '‘', '’':
		return '\''
	default:
		return r
	}
}

func quoteFailureTable(ctx context.Context, pattern string) ([]int32, error) {
	failure := make([]int32, len(pattern))
	for i, j := 1, 0; i < len(pattern); i++ {
		if i%(64<<10) == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		for j > 0 && pattern[i] != pattern[j] {
			j = int(failure[j-1])
		}
		if pattern[i] == pattern[j] {
			j++
		}
		failure[i] = int32(j)
	}
	return failure, nil
}

// scanQuoteMatches applies KMP to quote-normalized UTF-8 bytes. The start
// offsets ring retains only pattern-sized state, not a rune copy of the file.
func scanQuoteMatches(ctx context.Context, content, pattern string, failure []int32, visit func(start, end int)) error {
	starts := make([]int32, len(pattern))
	matched, normalizedPosition, nextCheck := 0, 0, 64<<10
	consume := func(b byte, offset, end int) {
		starts[normalizedPosition%len(pattern)] = int32(offset)
		normalizedPosition++
		for matched > 0 && pattern[matched] != b {
			matched = int(failure[matched-1])
		}
		if pattern[matched] == b {
			matched++
		}
		if matched == len(pattern) {
			start := int(starts[(normalizedPosition-len(pattern))%len(pattern)])
			visit(start, end)
			// Replacements are non-overlapping, like strings.ReplaceAll.
			matched = 0
		}
	}
	for offset, r := range content {
		if offset >= nextCheck {
			if err := ctx.Err(); err != nil {
				return err
			}
			nextCheck = offset + 64<<10
		}
		normalized := normalizeQuote(r)
		if normalized != r {
			consume(byte(normalized), offset, offset+utf8.RuneLen(r))
			continue
		}
		for i := 0; i < utf8.RuneLen(r); i++ {
			consume(content[offset+i], offset+i, offset+i+1)
		}
	}
	return ctx.Err()
}

func quoteReplacement(matched, replacement string) string {
	next := replacement
	if strings.ContainsAny(matched, "“”") {
		// Inferred: double quotes in replacement text alternate opening
		// and closing curly quotes when the matched text uses curly quotes.
		opening := true
		next = strings.Map(func(r rune) rune {
			if r != '"' {
				return r
			}
			opening = !opening
			if !opening {
				return '“'
			}
			return '”'
		}, next)
	}
	if strings.ContainsAny(matched, "‘’") {
		// Inferred: straight apostrophes become right single quotation
		// marks when the matched text uses either curly single quote.
		next = strings.Map(func(r rune) rune {
			if r == '\'' {
				return '’'
			}
			return r
		}, next)
	}
	return next
}
