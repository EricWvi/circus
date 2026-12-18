package fstools

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func TestPDFPages(t *testing.T) {
	for raw, want := range map[string][]pageRange{
		"": nil, "  ": nil, "2": {{2, 2}}, "01 - 03, 5,6-6": {{1, 3}, {5, 5}, {6, 6}}, "2-21": {{2, 21}}, "999999999": {{999999999, 999999999}},
	} {
		got, err := parsePDFPages(raw)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("%q: got %v, %v", raw, got, err)
		}
	}
	for _, raw := range []string{"-1", "0", "+1", "1.2", "3-2", "1,1", "1-,2", "2,,3", "0000000001", "1-21,1", "1-2,2-3"} {
		_, err := parsePDFPages(raw)
		if err == nil || !strings.Contains(err.Output.Content[0].GetText(), "Invalid pages parameter") {
			t.Errorf("expected invalid %q", raw)
		}
	}
	for _, raw := range []string{"1-21", "2-", "1-10,12-22"} {
		_, err := parsePDFPages(raw)
		if err == nil || !strings.Contains(err.Output.Content[0].GetText(), "exceeds maximum") {
			t.Errorf("expected oversized %q", raw)
		}
	}
}

func fakePDF(t *testing.T, renderer, extractor string) (string, *pb.DeviceCall) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("TMPDIR", dir)
	for name, body := range map[string]string{"pdfinfo": "echo 'Pages: 1'; echo 'Page 1 CropBox: 0 0 612 792'", "pdftoppm": renderer, "pdftotext": extractor} {
		if body != "" {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0700); err != nil {
				t.Fatal(err)
			}
		}
	}
	path := filepath.Join(dir, "test.pdf")
	if err := os.WriteFile(path, []byte("%PDF-1.4"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		files, err := filepath.Glob(filepath.Join(dir, "circus-pdf-*"))
		if err != nil || len(files) > 0 {
			t.Errorf("temporary files left: %v, %v", files, err)
		}
	})
	return dir, &pb.DeviceCall{Tool: &pb.DeviceCall_Read{Read: &pb.ReadRequest{Path: path, Cwd: dir, Pages: "1"}}}
}

// pdfDeadline lets the renderer signal when it is safe to expire the request.
// readPDF derives doc.ctx from the caller and returns the caller's Err();
// the derived context alone would report context.Canceled.
type pdfDeadline struct{ context.Context }

func (c pdfDeadline) Err() error { return context.Cause(c.Context) }

func TestPDFTimeoutAndCleanup(t *testing.T) {
	// The grandchild holds the status pipe open while blocked on release.
	// A survivor reports itself before closing the pipe.
	dir, call := fakePDF(t, `(
  echo ready
  read -r line < "$PATH/release"
  echo survived
) > "$PATH/status" &
wait`, "")
	openFIFO := func(name string, flags int) *os.File {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := syscall.Mkfifo(path, 0600); err != nil {
			t.Fatal(err)
		}
		f, err := os.OpenFile(path, flags|syscall.O_NONBLOCK, 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { f.Close() })
		return f
	}
	release := openFIFO("release", os.O_RDWR)
	status := openFIFO("status", os.O_RDONLY)
	// Keep the read from seeing EOF before the renderer opens its writer.
	keeper, err := os.OpenFile(status.Name(), os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Darwin does not poll FIFOs opened with os.OpenFile. Block until ready.
	if err := syscall.SetNonblock(int(status.Fd()), false); err != nil {
		keeper.Close()
		t.Fatal(err)
	}
	ctx, expire := context.WithCancelCause(t.Context())
	defer expire(context.Canceled)
	ready := make(chan error, 1)
	go func() {
		const signal = "ready\n"
		var buf [len(signal)]byte
		_, err := io.ReadFull(status, buf[:])
		if err == nil && string(buf[:]) != signal {
			err = errors.New("invalid renderer signal")
		}
		ready <- err
		expire(context.DeadlineExceeded)
	}()
	_, err = NewRead().Run(pdfDeadline{ctx}, call)
	keeper.Close()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout: %v", err)
	}
	if err := <-ready; err != nil {
		t.Fatal(err)
	}
	if _, err := release.WriteString("go\n"); err != nil {
		t.Fatal(err)
	}
	if marker, err := io.ReadAll(status); err != nil || len(marker) != 0 {
		t.Fatalf("renderer child survived timeout: %q, %v", marker, err)
	}
}

const fakeJPEG = `while [ "$#" -gt 0 ]; do
 case "$1" in
 -jpeg) jpeg=yes ;;
 -cropbox) crop=yes ;;
 -r) dpi=$2 ;;
 -f) first=$2 ;;
 -l) last=$2 ;;
 */page) prefix=$1 ;;
 esac
 shift
done
[ "$jpeg $crop $dpi $first $last" = "yes yes 100 1 1" ] && [ -n "$prefix" ] || exit 1
printf '\377\330\377X' > "$prefix-$first.jpg"`

func TestPDFBounds(t *testing.T) {
	for _, n := range []string{"500001", "1600000"} {
		t.Run(n, func(t *testing.T) {
			_, call := fakePDF(t, fakeJPEG, "/usr/bin/head -c "+n+" /dev/zero")
			got, err := NewRead().Run(t.Context(), call)
			if err != nil {
				t.Fatal(err)
			}
			text := got.Output.Content[0].GetText()
			if n == "500001" {
				if got.Output.IsError || got.GetRead() == nil || len(text) < 500001 {
					t.Fatal("expected full text for worker to check")
				}
			} else if !got.Output.IsError || got.GetRead() != nil || text != pdfTextLarge {
				t.Fatal("expected pdftotext resource limit")
			}
		})
	}
}

func TestPDFImagesOnly(t *testing.T) {
	_, call := fakePDF(t, fakeJPEG, "")
	r := NewRead()
	got, err := r.Run(t.Context(), call)
	if err != nil || got.Output.IsError || len(got.Output.Content) != 2 || got.Output.Content[1].GetImage() == nil {
		t.Fatalf("missing pdftotext: %v %v", got, err)
	}
	r.MaxMessageBytes = func() int { return imageLinkReserve + 3 }
	got, err = r.Run(t.Context(), call)
	if err != nil || !got.Output.IsError || got.GetRead() != nil || got.Output.Content[0].GetText() != pdfImagesLarge {
		t.Fatalf("link limit: %v %v", got, err)
	}
}

func TestPDFDiagnostics(t *testing.T) {
	var d pdfDiagnostics
	for _, s := range []string{strings.Repeat("Syntax Error\n", 10000), "Out of me", "mory", "Incorrect pass", "word"} {
		if n, err := d.Write([]byte(s)); err != nil || n != len(s) {
			t.Fatalf("stderr not drained: %d, %v", n, err)
		}
	}
	if d.prefix.Buffer.Len() != 64<<10 || !d.oom || !d.password {
		t.Fatal("expected bounded prefix and both diagnostics")
	}
}

func TestPDFRendererStatus(t *testing.T) {

	const flood = `/usr/bin/head -c 131072 /dev/zero >&2
`
	for _, tc := range []struct{ name, script, want string }{
		{"warnings", flood + fakeJPEG, ""},
		{"allocation", flood + "echo 'Out of memory' >&2\n" + fakeJPEG, pdfMemory},
		{"file limit", "kill -XFSZ $$", pdfImagesLarge},
		{"unlinked snapshot", `for f in input-*.pdf; do [ ! -e "$f" ] || exit 1; done
` + fakeJPEG, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, call := fakePDF(t, tc.script, "")
			result, err := NewRead().Run(t.Context(), call)
			if err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				if result.Output.IsError || result.GetRead() == nil || len(result.Output.Content) != 2 {
					t.Fatalf("expected rendered page: %v", result)
				}
			} else if !result.Output.IsError || result.GetRead() != nil || result.Output.Content[0].GetText() != tc.want {
				t.Fatalf("want %q, got %v", tc.want, result)
			}
		})
	}
}

func TestPDFPixelLimit(t *testing.T) {
	// At 100 dpi, 3600 by 7200 points yields exactly 5000 by 10000 pixels.
	const first = "Page    4 CropBox: -10.00 10 3590 7210\n"
	if err := checkCropBoxes(first, 4, 4); err != nil {
		t.Fatal(err)
	}
	for _, row := range []string{"", "Page 5 CropBox: 0 0 NaN 4", "Page 5 CropBox: 0 0 3600.01 7200"} {
		if checkCropBoxes(first+row, 4, 5) == nil {
			t.Errorf("accepted missing or unsafe page %q", row)
		}
	}
	dir, call := fakePDF(t, `echo rendered > "$PATH/rendered"`, "")
	call.GetRead().Pages = "1-2"
	meta := `#!/bin/sh
echo 'Pages: 2'
echo 'Page 1 CropBox: 0 0 612 792'
echo 'Page 2 CropBox: 0 0 14400 14400'
`
	if err := os.WriteFile(filepath.Join(dir, "pdfinfo"), []byte(meta), 0700); err != nil {
		t.Fatal(err)
	}
	result, err := NewRead().Run(t.Context(), call)
	if err != nil || !result.Output.IsError || result.GetRead() != nil || !strings.Contains(result.Output.Content[0].GetText(), "page 2 exceeds") {
		t.Fatalf("oversized page: %v, %v", result, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "rendered")); !os.IsNotExist(err) {
		t.Fatal("renderer ran before checking all pages")
	}
}

type cancelPDFWriter struct {
	cancel context.CancelFunc
	copied int
}

func (w *cancelPDFWriter) Write(p []byte) (int, error) {
	w.copied += len(p)
	w.cancel()
	return len(p), nil
}

func TestPDFCopyCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	dst := &cancelPDFWriter{cancel: cancel}
	data := strings.Repeat("x", 1<<20)
	err := copyPDF(ctx, dst, strings.NewReader(data), int64(len(data)))
	if !errors.Is(err, context.Canceled) || dst.copied == 0 || dst.copied >= len(data) {
		t.Fatalf("copied %d bytes: %v", dst.copied, err)
	}
}

func TestPDFSlotCancellation(t *testing.T) {
	_, call := fakePDF(t, "exit 1", "")
	synctest.Test(t, func(t *testing.T) {
		// A channel created inside the bubble lets virtual time advance while blocked.
		original := pdfSlots
		pdfSlots = make(chan struct{}, cap(original))
		defer func() { pdfSlots = original }()
		for range cap(pdfSlots) {
			pdfSlots <- struct{}{}
			defer func() { <-pdfSlots }()
		}
		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer cancel()
		if _, err := NewRead().Run(ctx, call); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected to time out waiting for a slot: %v", err)
		}
	})
}
