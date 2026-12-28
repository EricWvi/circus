package fstools

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
)

// nativeReadSizeLimitBytes is the inclusive raw-byte limit for a full-file Read.
const nativeReadSizeLimitBytes = 262144

// Inferred: 3200000 is the selected-payload boundary measured in fresh native
// sessions with a full context budget; other context budgets were not tested.
const nativeReadRangeLimitBytes = 3200000

const nativeReadRangeSizeError = "The requested line range contains over 3.1MB of text, more than a read can return. Use a smaller limit — or, if a single line is this large, no limit will fit it: search for specific content instead. Even with allow_large, this is more than fits in the context you have left this turn (other large reads in the same turn share that room)."

const maxFormattedRangeBytes = 2 * nativeReadRangeLimitBytes

const streamContextCheckLines = 4096
const streamContextCheckFragments = 4096
const streamReadBufferSize = 4096

// Read is a file-reading tool.
type Read struct {
	// MaxMessageBytes returns the link's current message limit. A nil
	// function or a zero limit means no link limit applies.
	MaxMessageBytes func() int
}

// NewRead returns a stateless Read tool.
func NewRead() *Read { return &Read{} }

// Name returns the device call tool name.
func (*Read) Name() string { return "read" }

func readFailure(path, cwd string, err error) *circusv1.DeviceResult {
	if os.IsNotExist(err) {
		return output(missing(cwd), true)
	}
	var special *specialFileError
	if errors.As(err, &special) {
		return toolError(special.Error())
	}
	// Inferred: uncaptured filesystem errors retain the OS error text.
	return output(err.Error(), true)
}

// Run reads text, images, notebooks or PDFs and returns metadata for the whole file.
func (reader *Read) Run(ctx context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	r := call.GetRead()
	pages, invalid := parsePDFPages(r.GetPages())
	if invalid != nil {
		return invalid, nil
	}
	path, cwd, err := resolve(r.GetPath(), r.GetCwd())
	if err != nil {
		return nil, err
	}
	target, err := targetFile(path, r.GetPath(), r.GetAllowedRoot(), false)
	if err != nil {
		return output(err.Error(), true), nil
	}
	defer target.close()
	info, err := target.files.inspectFile(target.name)
	if err != nil {
		return readFailure(path, cwd, err), nil
	}
	if info.IsDir() {
		return readFailure(path, cwd, directoryError(path)), nil
	}
	if strings.HasSuffix(strings.ToLower(path), ".pdf") {
		return reader.readPDF(ctx, target, path, cwd, pages)
	}
	if imageExtension(path) {
		return reader.readImage(ctx, target, path, cwd, info)
	}
	// Inferred: the extension check follows the existence and directory checks
	// and precedes the size guard.
	if ext, binary := binaryExtension(path); binary {
		return binaryReadError(ext), nil
	}

	// A positive limit or allow_large bypasses the raw-byte guard; offset alone does not.
	notebook := strings.HasSuffix(strings.ToLower(path), ".ipynb") && info.Mode().IsRegular()
	guarded := !notebook && !r.AllowLarge && r.GetLimit() == 0
	if guarded && info.Size() > nativeReadSizeLimitBytes {
		return output(readSizeError(info.Size()), true), nil
	}
	f, err := target.files.openFile(target.name, os.O_RDONLY, 0)
	if err != nil {
		return readFailure(path, cwd, err), nil
	}
	defer f.Close()
	if notebook {
		return readNotebook(ctx, f, info, r)
	}

	var data []byte
	if info.Mode()&os.ModeCharDevice != 0 {
		data, err = readDevice(ctx, f)
		// A character device may never reach EOF. Do not treat the bounded
		// probe as a complete file when allow_large skips the text guard.
		if err == nil && r.AllowLarge && len(data) > nativeReadSizeLimitBytes {
			return output("The device stream is too large to read. Use Bash to select a bounded portion.", true), nil
		}
	} else {
		ranged := r.AllowLarge || r.Offset != nil || r.GetLimit() > 0
		if ranged {
			var prefix [nulWindowBytes]byte
			n, readErr := f.ReadAt(prefix[:], 0)
			if readErr != nil && !errors.Is(readErr, io.EOF) {
				return readFailure(path, cwd, readErr), nil
			}
			return streamReadRange(ctx, f, info, r, prefix[:n])
		}
		data, err = io.ReadAll(io.LimitReader(f, nativeReadSizeLimitBytes+1))
	}
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return readFailure(path, cwd, err), nil
	}
	if guarded && len(data) > nativeReadSizeLimitBytes {
		size := info.Size()
		if int64(len(data)) > size {
			size = int64(len(data))
		}
		return output(readSizeError(size), true), nil
	}
	return readComplete(data, info, r), nil
}

const invalidUTF8Notice = "\n\n[This file is not valid UTF-8: it uses a legacy encoding such as Windows-1252, Shift-JIS or GBK, it is UTF-8 with damaged or cut-off characters, or it is binary. Its undecodable bytes show above as U+FFFD. Edit and Write will refuse it: to change it, use a shell command that keeps its encoding and other bytes, or ask the user whether to convert it to UTF-8 or repair it.]"

// readNotice returns the note appended to a Read of non-UTF-8 text. NUL bytes
// in the first 8000 raw bytes take precedence over malformed UTF-8. A noted
// file also shows a Tab after the number of its final empty line.
func readNotice(nul, invalidUTF8 bool) string {
	switch {
	case nul:
		return nulReadNotice
	case invalidUTF8:
		return invalidUTF8Notice
	}
	return ""
}

// readBody appends the notice and removes trailing JavaScript whitespace from
// the whole body: the last displayed line loses trailing spaces and Tabs, and
// a final empty line shows only its number, unless a notice follows it.
func readBody(lines, notice string) string {
	return textutil.TrimJSRight(strings.ReplaceAll(lines, "\x00", " ") + notice)
}

const oddUTF16Notice = "\n\n[This file starts with the UTF-16LE byte-order mark (FF FE) but has an odd number of bytes. Its last byte is not shown above. Edit will refuse it until its length is fixed; Write can replace it.]"

// Infer unmarked little-endian text from a NUL high byte and text-like pairs.
// This only changes presentation. The raw NUL warning and write guard remain.
func unmarkedLE(data []byte) bool {
	if len(data) < 2 || len(data)%2 != 0 {
		return false
	}
	if data[1] != 0 {
		return false
	}
	sample := data[:min(len(data), nulWindowBytes)]
	for i := 0; i < len(sample); i += 2 {
		// A surrogate pair can appear between ASCII runs.
		if data[i+1] >= 0xd8 && data[i+1] <= 0xdb && i+3 < len(sample) && data[i+3] >= 0xdc && data[i+3] <= 0xdf {
			i += 2
			continue
		}
		// Inferred from Latin, Greek, Cyrillic and binary probes. A high
		// byte in the control range often indicates UTF-16 text.
		high := data[i+1]
		if data[i] == 0 && high == 0 || high >= 9 && !(high == 10 && data[i] >= 0xc0) {
			return false
		}
	}
	return true
}

// Native treats a positive limit equal to the line count as partial,
// even if the last line is empty and all text was returned.
func readVisibility(r *circusv1.ReadRequest, lines uint64) circusv1.FileVisibility {
	if r.GetOffset() > 1 || (r.GetLimit() > 0 && uint64(r.GetLimit()) <= max(1, lines)) {
		return circusv1.FileVisibility_FILE_VISIBILITY_PARTIAL
	}
	return circusv1.FileVisibility_FILE_VISIBILITY_FULL
}

func readComplete(data []byte, info os.FileInfo, r *circusv1.ReadRequest) *circusv1.DeviceResult {
	decoded := textutil.Decode(data)
	// The NUL window counts raw bytes, a UTF-8 byte-order mark included.
	notice := readNotice(decoded.Encoding != textutil.EncodingUTF16LE && hasNULPrefix(data), decoded.InvalidUTF8)
	if decoded.Encoding == textutil.EncodingUTF16LE && len(data)%2 != 0 {
		notice = oddUTF16Notice
		decoded = textutil.Decode(data[:len(data)-1])
	} else if unmarkedLE(data) {
		decoded = textutil.Decode(append([]byte{0xff, 0xfe}, data...))
	}
	// Lines end at LF or CRLF; one further CR before that ending is not shown,
	// nor are up to two CRs ending the last line: a\r\r\r\nb\r\r\r displays as
	// "a\r" and "b\r".
	// A UTF-8 byte-order mark is an encoding marker and not displayed.
	lines := strings.Split(strings.ReplaceAll(decoded.Text, "\r\n", "\n"), "\n")
	for i, line := range lines {
		lines[i] = strings.TrimSuffix(line, "\r")
	}
	lines[len(lines)-1] = strings.TrimSuffix(lines[len(lines)-1], "\r")

	total := len(lines)
	// A file holding only a UTF-8 or UTF-16LE byte-order mark is empty too.
	empty := len(data) == 0 || decoded.Encoding != textutil.EncodingUTF8 && decoded.Text == ""
	if empty {
		total = 0
	}
	start := max(uint64(1), r.GetOffset())
	first := start - 1
	var body string
	switch {
	case start > uint64(max(total, 1)):
		// The offset check comes first and counts an empty file as one line.
		// Regular files with an offset or limit use streamReadRange; only a
		// character device such as /dev/null reaches this case with an offset.
		body = fmt.Sprintf("<system-reminder>Warning: the file exists but is shorter than the provided offset (%d). The file has %d lines.</system-reminder>", start, max(total, 1))
	case empty:
		body = "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>"
	default:
		end := uint64(total)
		if r.GetLimit() > 0 && first+uint64(r.GetLimit()) < end {
			end = first + uint64(r.GetLimit())
		}
		var b strings.Builder
		for i := first; i < end; i++ {
			if i > first {
				b.WriteByte('\n')
			}
			fmt.Fprint(&b, start+i-first)
			if i != uint64(total-1) || lines[i] != "" || notice != "" {
				b.WriteByte('\t')
				b.WriteString(lines[i])
			}
		}
		body = b.String()
	}
	result := output(readBody(body, notice), false)
	result.Detail = &circusv1.DeviceResult_Read{Read: &circusv1.ReadResult{
		Visibility: readVisibility(r, uint64(total)), Sha256: hash(data), MtimeUnixMs: info.ModTime().UnixMilli(),
	}}
	return result
}

func readDevice(ctx context.Context, f *os.File) ([]byte, error) {
	type readResult struct {
		data []byte
		err  error
	}
	done := make(chan readResult, 1)
	go func() {
		data, err := io.ReadAll(io.LimitReader(f, nativeReadSizeLimitBytes+1))
		select {
		case done <- readResult{data: data, err: err}:
		case <-ctx.Done():
		}
	}()
	select {
	case result := <-done:
		return result.data, result.err
	case <-ctx.Done():
		_ = f.Close()
		return nil, ctx.Err()
	}
}

// streamingUTF8 validates raw bytes without retaining unrequested content.
type streamingUTF8 struct {
	pending []byte
	invalid bool
}

func (v *streamingUTF8) Write(p []byte) (int, error) {
	n := len(p)
	data := p
	if len(v.pending) > 0 {
		data = make([]byte, 0, len(v.pending)+len(p))
		data = append(data, v.pending...)
		data = append(data, p...)
		v.pending = nil
	}
	for len(data) > 0 {
		r, size := utf8.DecodeRune(data)
		if r == utf8.RuneError && size == 1 {
			if !utf8.FullRune(data) {
				v.pending = append(v.pending, data...)
				break
			}
			v.invalid = true
			data = data[1:]
			continue
		}
		data = data[size:]
	}
	return n, nil
}

func (v *streamingUTF8) finish() {
	if len(v.pending) > 0 {
		v.invalid = true
	}
}

// streamReadRange hashes and counts the entire file while retaining only the
// requested lines. ReadSlice fragments prevent an unrequested long line from
// being accumulated. Selected payload is capped independently of file size.
func streamReadRange(ctx context.Context, f *os.File, info os.FileInfo, r *circusv1.ReadRequest, prefix []byte) (*circusv1.DeviceResult, error) {
	start := max(uint64(1), r.GetOffset())
	first := start - 1
	limit := uint64(r.GetLimit())
	selected := func(index uint64) bool {
		return index >= first && (limit == 0 || index-first < limit)
	}

	hasher := sha256.New()
	validity := &streamingUTF8{}
	nul := &nulWatcher{}
	var source io.Reader
	marked := textutil.HasUTF16LEBOM(prefix)
	unmarked := !marked && info.Size()%2 == 0 && unmarkedLE(prefix)
	odd := marked && info.Size()%2 != 0
	utf16le := marked || unmarked
	if utf16le {
		raw := io.TeeReader(f, hasher)
		if unmarked {
			nul.found = true
			raw = io.MultiReader(strings.NewReader("\xff\xfe"), raw)
		} else if odd {
			// Leave the last byte for hashing, outside the decoder.
			raw = io.LimitReader(raw, info.Size()-1)
		}
		source = textutil.NewUTF16LEDecoder(raw)
	} else {
		source = io.TeeReader(f, io.MultiWriter(hasher, validity, nul))
	}
	noted := func() bool { return odd || nul.found || validity.invalid }
	reader := bufio.NewReaderSize(source, streamReadBufferSize)
	if !utf16le {
		// Skip a UTF-8 byte-order mark; it is still hashed and counted by the
		// NUL window.
		if prefix, _ := reader.Peek(3); textutil.HasUTF8BOM(prefix) {
			_, _ = reader.Discard(3)
		}
	}
	body := &strings.Builder{}
	var total uint64
	var selectedBytes int64
	sawAny, lastNewline := false, false
	appendLine := func(index uint64, raw []byte, finalEmpty bool) bool {
		var numberBuffer [20]byte
		number := strconv.AppendUint(numberBuffer[:0], start+index-first, 10)
		extra := len(number)
		if body.Len() > 0 {
			extra++
		}
		text := ""
		if !finalEmpty {
			text = textutil.NodeUTF8(raw)
			extra += 1 + len(text)
		} else if noted() {
			extra++
		}
		// Deviation: native behavior for huge numbers of short lines was not
		// captured, so formatted output has this additional defensive bound.
		if body.Len()+extra > maxFormattedRangeBytes {
			return false
		}
		if need := body.Len() + extra; need > body.Cap() {
			// Double up to the bound: append's ~1.25x growth for large buffers
			// would allocate about five times the final size in total. An empty
			// Builder's Grow(n) allocates exactly n.
			grown := &strings.Builder{}
			grown.Grow(min(max(need, 2*body.Cap()), maxFormattedRangeBytes))
			grown.WriteString(body.String())
			body = grown
		}
		if body.Len() > 0 {
			body.WriteByte('\n')
		}
		body.Write(number)
		if !finalEmpty {
			body.WriteByte('\t')
			body.WriteString(text)
		} else if noted() {
			body.WriteByte('\t')
		}
		return true
	}

	for {
		if total%streamContextCheckLines == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		var raw []byte
		pendingCR := false
		hadData, endedNewline, eof := false, false, false
		for fragments := 0; ; fragments++ {
			if fragments > 0 && fragments%streamContextCheckFragments == 0 {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
			}
			fragment, err := reader.ReadSlice('\n')
			endedNewline = len(fragment) > 0 && fragment[len(fragment)-1] == '\n'
			finalFragment := !errors.Is(err, bufio.ErrBufferFull)
			if selected(total) && pendingCR {
				pendingCR = false
				pendingIsCRLF := finalFragment && endedNewline && len(fragment) == 1
				if !pendingIsCRLF {
					selectedBytes++
					if selectedBytes > nativeReadRangeLimitBytes {
						return output(nativeReadRangeSizeError, true), nil
					}
					raw = append(raw, '\r')
				}
			}
			if selected(total) && !finalFragment && len(fragment) > 0 && fragment[len(fragment)-1] == '\r' {
				// Hold a fragment-final CR until the next fragment distinguishes
				// a CRLF line ending from line content.
				pendingCR = true
				fragment = fragment[:len(fragment)-1]
			}
			if finalFragment && endedNewline {
				fragment = fragment[:len(fragment)-1]
				if len(fragment) > 0 && fragment[len(fragment)-1] == '\r' {
					fragment = fragment[:len(fragment)-1]
				}
			}
			if len(fragment) > 0 {
				hadData = true
				if selected(total) {
					// Inferred: the cap counts selected line-content bytes before Read
					// numbering (decoded UTF-8 bytes for UTF-16LE). Line numbers, Tabs,
					// separating LFs and line endings do not count.
					selectedBytes += int64(len(fragment))
					if selectedBytes > nativeReadRangeLimitBytes {
						return output(nativeReadRangeSizeError, true), nil
					}
					raw = append(raw, fragment...)
				}
			}
			if errors.Is(err, bufio.ErrBufferFull) {
				continue
			}
			if err != nil && !errors.Is(err, io.EOF) {
				return readFailure(f.Name(), "", err), nil
			}
			eof = errors.Is(err, io.EOF)
			break
		}
		if !hadData && eof {
			break
		}

		index := total
		total++
		sawAny, lastNewline = true, endedNewline
		// One CR before the line ending, or up to two CRs ending the last line,
		// are not shown; the selected-payload cap has already counted them.
		hidden := 1
		if eof && !endedNewline {
			hidden = 2
		}
		for ; hidden > 0 && len(raw) > 0 && raw[len(raw)-1] == '\r'; hidden-- {
			raw = raw[:len(raw)-1]
		}
		if selected(index) {
			// A last line holding only that CR displays like a final empty line.
			if !appendLine(index, raw, eof && !endedNewline && len(raw) == 0) {
				return output(nativeReadRangeSizeError, true), nil
			}
		}
		if eof {
			break
		}
	}
	validity.finish()
	if sawAny && lastNewline {
		index := total
		total++
		if selected(index) {
			if !appendLine(index, nil, true) {
				return output(nativeReadRangeSizeError, true), nil
			}
		}
	}

	var text string
	switch {
	case start > max(total, 1):
		// The offset check comes first and counts an empty file as one line.
		text = fmt.Sprintf("<system-reminder>Warning: the file exists but is shorter than the provided offset (%d). The file has %d lines.</system-reminder>", start, max(total, 1))
	case total == 0:
		text = "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>"
	default:
		text = body.String()
	}
	notice := readNotice(nul.found, validity.invalid)
	if odd {
		if _, err := io.CopyN(hasher, f, 1); err != nil {
			if errors.Is(err, io.EOF) {
				return output("The file became shorter while it was being read. Read it again to get its current contents.", true), nil
			}
			return readFailure(f.Name(), "", err), nil
		}
		notice = oddUTF16Notice
	}
	result := output(readBody(text, notice), false)
	result.Detail = &circusv1.DeviceResult_Read{Read: &circusv1.ReadResult{
		Visibility: readVisibility(r, total), Sha256: hex.EncodeToString(hasher.Sum(nil)), MtimeUnixMs: info.ModTime().UnixMilli(),
	}}
	return result, nil
}

func readSizeError(size int64) string {
	advice := "To read it anyway, up to what still fits in your context, call Read again with allow_large: true — only if you genuinely need all of it or the user asked for the whole file."
	// Approximate the variable context warning measured around 1,398,480 bytes.
	// The device call carries no live estimate of remaining context.
	if size > 1398480 {
		advice = "Even with allow_large, this is more than fits in the context you have left this turn (other large reads in the same turn share that room)."
	}
	return fmt.Sprintf("File content (%s) exceeds maximum allowed size (256KB). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file. %s", readSize(size), advice)
}

func readSize(size int64) string {
	// Bash's large-output marker uses the same format; a 262400-byte file
	// reports 256.3KB, rounding the exact half up.
	return textutil.FormatSize(size)
}
