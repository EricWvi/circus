package fstools

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/gitexec"
	"github.com/EricWvi/circus/internal/textutil"
)

const (
	pdfMissing     = "pdftoppm is not installed. Install poppler-utils (e.g. `brew install poppler` or `apt-get install poppler-utils`) to enable PDF page rendering."
	pdfTooBig      = "PDF file exceeds maximum allowed size for text extraction (100MB)."
	pdfInvalid     = "PDF file is corrupted or invalid."
	pdfLarge       = "The device result exceeds 500,000 characters. Use the pages parameter to read fewer pages."
	pdfImagesLarge = "PDF page images are too large. Use the pages parameter to read fewer pages."
	pdfPageLimit   = 20 // Also below the 87-image request cap.
	pdfTextLimit   = 500_000
	// At 100 dpi, pdftoppm used about 89 MB RSS for ARCH E (17.28 MP)
	// and 232 MB for 60 x 90 inches (54 MP). Allow ARCH E while staying
	// below the larger sample, even on devices without an address-space cap.
	pdfPixelLimit = 50_000_000
	pdfMemory     = "Poppler ran out of memory rendering this PDF. Try a smaller page or a lower-resolution copy."
)

type pageRange struct{ first, last int }

func pageNumber(s string) int {
	s = textutil.TrimJS(s)
	if len(s) > 9 {
		return 0
	}
	n, err := strconv.ParseUint(s, 10, 32)
	if err != nil {
		return 0
	}
	return int(n)
}

// Native validates even on non-PDF paths. Despite the diagnostic, ordered,
// non-overlapping lists work. A trailing open range counts as unbounded.
func parsePDFPages(raw string) ([]pageRange, *pb.DeviceResult) {
	s := textutil.TrimJS(raw)
	if s == "" {
		return nil, nil
	}
	var ranges []pageRange
	total, previous := 0, 0
	for part := range strings.SplitSeq(s, ",") {
		left, right, span := strings.Cut(part, "-")
		first := pageNumber(left)
		last := first
		if span {
			last = pageNumber(right)
			if textutil.TrimJS(right) == "" {
				last = 1_000_000_000
				total = pdfPageLimit
			}
		}
		if first <= previous || last < first {
			return nil, toolError(fmt.Sprintf(`Invalid pages parameter: "%s". Give one page ("3") or one range ("1-5"), not a list. To read several pages or ranges, read each one separately. Pages are 1-indexed.`, raw))
		}
		previous = last
		total += last - first + 1
		if total <= pdfPageLimit {
			ranges = append(ranges, pageRange{first, last})
		}
	}
	if total > pdfPageLimit {
		return nil, toolError(fmt.Sprintf(`Page range "%s" exceeds maximum of 20 pages per request. Please use a smaller range.`, raw))
	}
	return ranges, nil
}

func (p pageRange) outside(count int) string {
	requested := fmt.Sprintf("page %d", p.first)
	if p.first != p.last {
		requested = fmt.Sprintf("pages %d-%d", p.first, p.last)
	}
	unit := "pages"
	if count == 1 {
		unit = "page"
	}
	return fmt.Sprintf(`Requested %s is outside the document (PDF has %d %s). Use a range within 1-%d, maximum 20 pages per request (e.g. pages: "1-%d").`, requested, count, unit, count, min(count, pdfPageLimit))
}

// Share slots across all sessions, including snapshots and temporary JPEGs.
var pdfSlots = make(chan struct{}, 2)

func copyPDF(ctx context.Context, dst io.Writer, src io.Reader, size int64) error {
	buf := make([]byte, 64<<10)
	for size > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		chunk := buf[:min(int64(len(buf)), size)]
		if _, err := io.ReadFull(src, chunk); err != nil {
			return err
		}
		if _, err := dst.Write(chunk); err != nil {
			return err
		}
		size -= int64(len(chunk))
	}
	return ctx.Err()
}

var pageCount = regexp.MustCompile(`(?m)^Pages:[ \t]+([0-9]+)$`)

func (r *Read) readPDF(parent context.Context, target fileTarget, path, cwd string, pages []pageRange) (*pb.DeviceResult, error) {
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	f, err := target.files.openImage(target.name)
	if err != nil {
		return readFailure(path, cwd, err), nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return readFailure(path, cwd, err), nil
	}
	if !info.Mode().IsRegular() {
		return output(pdfInvalid, true), nil
	}
	size := info.Size()
	if size == 0 {
		return output("PDF file is empty: "+path, true), nil
	}
	if len(pages) > 0 && size > 100<<20 {
		return output(pdfTooBig, true), nil
	}
	if len(pages) == 0 {
		var prefix [5]byte
		if _, err := f.ReadAt(prefix[:], 0); err != nil || string(prefix[:]) != "%PDF-" {
			return output("File is not a valid PDF (missing %PDF- header): "+path, true), nil
		}
	}
	if _, err := exec.LookPath("pdftoppm"); err != nil {
		return output(pdfMissing, true), nil
	}
	failure := func(err error) (*pb.DeviceResult, error) {
		if parent.Err() != nil {
			return nil, parent.Err()
		}
		if ctx.Err() != nil {
			return output("PDF processing timed out. Try reading fewer pages.", true), nil
		}
		return output(err.Error(), true), nil
	}
	select {
	case pdfSlots <- struct{}{}:
		defer func() { <-pdfSlots }()
	case <-ctx.Done():
		return failure(ctx.Err())
	}
	dir, err := os.MkdirTemp("", "circus-pdf-")
	if err != nil {
		return output(err.Error(), true), nil
	}
	defer os.RemoveAll(dir)
	// Pass the already checked descriptor, never reopen the requested path.
	input := "/proc/self/fd/3"
	if runtime.GOOS != "linux" {
		input = "/dev/fd/3"
	}
	// Keep the digest, text and rendered images on the same bytes even if
	// another process writes the original in place during the read.
	digest := sha256.New()
	if size <= 100<<20 {
		snapshot, err := os.CreateTemp(dir, "input-*.pdf")
		if err != nil {
			return output(err.Error(), true), nil
		}
		defer snapshot.Close()
		// Poppler opens the inherited descriptor. Remove the directory entry
		// now so a daemon crash normally leaves no copy of the document.
		_ = os.Remove(snapshot.Name())
		if err := copyPDF(ctx, io.MultiWriter(snapshot, digest), f, size); err != nil {
			if ctx.Err() != nil {
				return failure(err)
			}
			return readFailure(path, cwd, err), nil
		}
		f = snapshot
	}
	doc := pdfDocument{ctx: ctx, dir: dir, file: f, input: input}
	meta, err := doc.run("pdfinfo", 64<<10, input)
	if err != nil {
		return failure(err)
	}
	match := pageCount.FindStringSubmatch(meta)
	if match == nil {
		return output(pdfInvalid, true), nil
	}
	count := pageNumber(match[1])
	if count == 0 {
		return output(pdfInvalid, true), nil
	}
	whole := len(pages) == 0 && count <= 10
	if whole && size > 20<<20 {
		return output("PDF file exceeds maximum allowed size of 20MB.", true), nil
	}
	if size > 100<<20 {
		return output(pdfTooBig, true), nil
	}
	var header, notice string
	if whole {
		header = fmt.Sprintf("PDF file read: %s (%s)", path, textutil.FormatSize(size))
	}
	if len(pages) == 0 {
		pages = []pageRange{{1, min(count, 10)}}
		if !whole {
			notice = fmt.Sprintf(`. This PDF has %d pages. These are pages 1-10. Use the pages parameter to read other pages (e.g., pages: "11-%d").`, count, min(count, 20))
		}
	}
	budget := int64(pdfPageLimit * daemonImageLimit)
	if r.MaxMessageBytes != nil {
		if limit := r.MaxMessageBytes(); limit > 0 {
			budget = min(budget, int64(limit)-imageLinkReserve)
		}
	}
	images, body, remaining, err := doc.render(pages, count, budget)
	if err != nil {
		return failure(err)
	}
	if !whole {
		header = fmt.Sprintf("PDF pages extracted: %d page(s) from %s (%s)%s", len(images), path, textutil.FormatSize(size), notice)
	}
	if body != "" {
		header += "\n\n" + body
	}
	units := 0
	for _, ch := range header {
		units += utf16.RuneLen(ch)
	}
	if units > pdfTextLimit {
		return output(pdfLarge, true), nil
	}
	if int64(len(header)) > remaining {
		return output(pdfImagesLarge, true), nil
	}
	if ctx.Err() != nil {
		return failure(ctx.Err())
	}
	result := output(header, false)
	result.Output.Content = append(result.Output.Content, images...)
	result.Detail = &pb.DeviceResult_Read{Read: &pb.ReadResult{Sha256: fmt.Sprintf("%x", digest.Sum(nil)), MtimeUnixMs: info.ModTime().UnixMilli()}}
	return result, nil
}

type pdfDocument struct {
	ctx        context.Context
	dir, input string
	file       *os.File
}

// pdfinfo -box labels each page when -f and -l are explicit. Check the
// CropBox used by pdftoppm, including nonzero origins. Rotation preserves area.
func checkCropBoxes(meta string, first, last int) error {
	next := first
	for line := range strings.SplitSeq(meta, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 7 || fields[0] != "Page" || fields[2] != "CropBox:" {
			continue
		}
		if pageNumber(fields[1]) != next {
			return errors.New(pdfInvalid)
		}
		var box [4]float64
		for i, s := range fields[3:] {
			n, err := strconv.ParseFloat(s, 64)
			if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
				return errors.New(pdfInvalid)
			}
			box[i] = n
		}
		width := math.Ceil((box[2] - box[0]) * 100 / 72)
		height := math.Ceil((box[3] - box[1]) * 100 / 72)
		if width <= 0 || height <= 0 {
			return errors.New(pdfInvalid)
		}
		if width*height > pdfPixelLimit {
			return fmt.Errorf("PDF page %d exceeds the %d-pixel rendering limit at 100 dpi. Select other pages or make a smaller copy.", next, pdfPixelLimit)
		}
		next++
	}
	if next != last+1 {
		return errors.New(pdfInvalid)
	}
	return nil
}

func (doc pdfDocument) render(pages []pageRange, count int, budget int64) ([]*pb.ContentBlock, string, int64, error) {
	var images []*pb.ContentBlock
	var text strings.Builder
	_, textErr := exec.LookPath("pdftotext")
	for _, p := range pages {
		if p.first > count {
			return nil, "", 0, errors.New(p.outside(count))
		}
		end := min(p.last, count)
		meta, err := doc.run("pdfinfo", 64<<10, "-box", "-f", strconv.Itoa(p.first), "-l", strconv.Itoa(end), doc.input)
		if err != nil {
			return nil, "", 0, err
		}
		if err := checkCropBoxes(meta, p.first, end); err != nil {
			return nil, "", 0, err
		}
	}
	for _, p := range pages {
		first, last := strconv.Itoa(p.first), strconv.Itoa(p.last)
		if textErr == nil {
			body, err := doc.run("pdftotext", 3*pdfTextLimit-text.Len(), "-f", first, "-l", last, "-enc", "UTF-8", doc.input, "-")
			if err != nil {
				return nil, "", 0, err
			}
			text.WriteString(body)
		}
		prefix := filepath.Join(doc.dir, "page")
		if _, err := doc.run("pdftoppm", 64<<10, "-jpeg", "-r", "100", "-cropbox", "-f", first, "-l", last, doc.input, prefix); err != nil {
			return nil, "", 0, err
		}
		// Poppler pads page numbers to the width of the document's page count.
		for n := p.first; n <= min(p.last, count); n++ {
			file := fmt.Sprintf("%s-%0*d.jpg", prefix, len(strconv.Itoa(count)), n)
			img, err := os.Open(file)
			if err != nil {
				return nil, "", 0, errors.New(pdfInvalid)
			}
			data, err := io.ReadAll(io.LimitReader(img, min(budget, daemonImageLimit)+1))
			img.Close()
			if int64(len(data)) > budget || len(data) > daemonImageLimit {
				return nil, "", 0, errors.New(pdfImagesLarge)
			}
			if err != nil || imageMediaType(data) != "image/jpeg" {
				return nil, "", 0, errors.New(pdfInvalid)
			}
			budget -= int64(len(data))
			images = append(images, &pb.ContentBlock{Block: &pb.ContentBlock_Image{Image: &pb.ImageBlock{MediaType: "image/jpeg", Data: data}}})
		}
	}

	body := strings.ReplaceAll(text.String(), "\n\n\f", "\n\n")
	return images, strings.TrimSpace(strings.ReplaceAll(body, "\f", "\n")), budget, nil
}

type limitedBuffer struct {
	buf      bytes.Buffer
	limit    int
	cancel   context.CancelFunc
	exceeded bool
}

func (b *limitedBuffer) Write(data []byte) (int, error) {
	if len(data) > b.limit-b.buf.Len() {
		b.exceeded = true
		b.cancel()
		return 0, io.ErrShortWrite
	}
	return b.buf.Write(data)
}

// Keep only a diagnostic prefix, but recognize fatal messages even after a
// flood of recoverable syntax warnings or across pipe reads.
type pdfDiagnostics struct {
	prefix        gitexec.Output
	tail          string
	password, oom bool
}

func (d *pdfDiagnostics) Write(p []byte) (int, error) {
	const password = "Incorrect password"
	const oom = "Out of memory"
	chunk := d.tail + string(p)
	d.password = d.password || strings.Contains(chunk, password)
	d.oom = d.oom || strings.Contains(chunk, oom)
	d.tail = strings.Clone(chunk[max(0, len(chunk)-max(len(password), len(oom))+1):])
	return d.prefix.Write(p)
}

func (doc pdfDocument) run(name string, limit int, args ...string) (string, error) {
	path, err := exec.LookPath(name)
	if err != nil {
		return "", fmt.Errorf("%s is not installed. Install poppler-utils to read PDFs.", name)
	}
	ctx, cancel := context.WithCancel(doc.ctx)
	defer cancel()
	// POSIX sh uses 512-byte blocks for -f. Limit each JPEG before it
	// reaches disk. Linux also enforces an address-space limit per renderer.
	script := `ulimit -c 0 && ulimit -f 40960 && `
	if runtime.GOOS == "linux" {
		script += `ulimit -v 524288 && `
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", append([]string{"-c", script + `exec "$@"`, "poppler", path}, args...)...)
	// On Darwin /dev/fd/3 shares the open file offset with the parent.
	if _, err := doc.file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	cmd.Dir = doc.dir
	cmd.Env = append(os.Environ(), "LC_ALL=C", "TMPDIR="+doc.dir)
	cmd.ExtraFiles = []*os.File{doc.file}
	stdout := &limitedBuffer{limit: limit, cancel: cancel}
	stderr := &pdfDiagnostics{}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err = gitexec.Run(cmd)
	var exit *exec.ExitError
	switch {
	case doc.ctx.Err() != nil:
		return "", doc.ctx.Err()
	case stdout.exceeded && name == "pdftotext":
		return "", errors.New(pdfLarge)
	case errors.As(err, &exit) && exit.Sys().(syscall.WaitStatus).Signal() == syscall.SIGXFSZ:
		return "", errors.New(pdfImagesLarge)
	case stderr.oom:
		return "", errors.New(pdfMemory)
	case stderr.password:
		return "", errors.New("PDF is password-protected. Please provide an unprotected version.")
	case err != nil:
		return "", errors.New(pdfInvalid)
	}
	return stdout.buf.String(), nil
}
