package fstools_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/fstools"
)

func readImageFile(t *testing.T, read *fstools.Read, cwd, path string) *circusv1.DeviceResult {
	t.Helper()
	offset := uint64(999)
	result, err := read.Run(t.Context(), &circusv1.DeviceCall{
		Tool: &circusv1.DeviceCall_Read{Read: &circusv1.ReadRequest{Path: path, Cwd: cwd, Offset: &offset, Limit: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.GetOutput().GetContent()) != 1 {
		t.Fatalf("expected one content block: %v", result)
	}
	return result
}

func TestReadImageBytesAndMetadata(t *testing.T) {
	tests := []struct {
		name, data, mime string
	}{
		{"mismatch.JPG", "\x89PNG\r\n\x1a\ncorrupt body", "image/png"},
		{"photo.JpEg", "\xff\xd8\xff\xe0corrupt body", "image/jpeg"},
		{"animated.gif", "GIF89acorrupt body", "image/gif"},
		{"old.gif", "GIF87acorrupt body", "image/gif"},
		{"picture.WebP", "RIFF\x00\x00\x00\x00WEBPcorrupt body", "image/webp"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			dir := tempDir(t)
			path := filepath.Join(dir, test.name)
			putFile(t, path, []byte(test.data))
			mtime := time.Unix(1712345678, 123000000)
			if err := os.Chtimes(path, mtime, mtime); err != nil {
				t.Fatal(err)
			}
			result := readImageFile(t, fstools.NewRead(), dir, test.name)
			image := result.Output.Content[0].GetImage()
			record := result.GetRead()
			if result.Output.IsError || image.GetMediaType() != test.mime || !bytes.Equal(image.GetData(), []byte(test.data)) {
				t.Fatalf("unexpected image output: %v", result.Output)
			}
			if record == nil || record.Sha256 != fmt.Sprintf("%x", sha256.Sum256([]byte(test.data))) || record.MtimeUnixMs != mtime.UnixMilli() {
				t.Fatalf("unexpected read record: %v", record)
			}
		})
	}
}

func TestReadImageErrors(t *testing.T) {
	dir := tempDir(t)
	for _, test := range []struct {
		name, content, want string
	}{
		{"img.bmp", "BM\x00", "<tool_use_error>This tool cannot read binary files. The file appears to be a binary .bmp file. Use a skill for this file type if one is available, or a shell command or script that can read the format.</tool_use_error>"},
		{"fake.png", "this is not an image", invalidImageError(dir, "fake.png", "unrecognized bytes (hex: 74 68 69 73 20 69 73 20)")},
		{"short.png", "aBz", invalidImageError(dir, "short.png", "unrecognized bytes (hex: 61 42 7a)")},
		{"login.png", "\t<HTML>012345678901234567890", invalidImageError(dir, "login.png", `HTML document (starts with ".<HTML>01234567890123456")`)},
		{"bom.png", "\xef\xbb\xbf<!DOCTYPE html>", invalidImageError(dir, "bom.png", `HTML document (starts with "...<!DOCTYPE html>")`)},
		{"html.png", "<!-- x --><html>", invalidImageError(dir, "html.png", `HTML document (starts with "<!-- x --><html>")`)},
		{"html-pdf.png", "%pdf\n<html>", invalidImageError(dir, "html-pdf.png", `HTML document (starts with "%pdf.<html>")`)},
		{"html-zip.png", "PK\x03\x04<!doctype html>", invalidImageError(dir, "html-zip.png", `HTML document (starts with "PK..<!doctype html>")`)},
		{"html-late.png", strings.Repeat(" ", 32) + "<html>", invalidImageError(dir, "html-late.png", "unrecognized bytes (hex: 20 20 20 20 20 20 20 20)")},
		{"pdf.png", "%pdf", invalidImageError(dir, "pdf.png", "PDF document")},
		{"zip.png", "PK\x03\x04", invalidImageError(dir, "zip.png", "ZIP archive (Office documents such as .pptx/.docx/.xlsx are ZIPs)")},
		{"xml.png", "<?XML", invalidImageError(dir, "xml.png", `XML/SVG document (starts with "<?XML")`)},
		{"json.png", "[1]", invalidImageError(dir, "json.png", `JSON/text (starts with "[1]")`)},
		{"json-spaced.png", "  {\"error\":1}", invalidImageError(dir, "json-spaced.png", "unrecognized bytes (hex: 20 20 7b 22 65 72 72 6f)")},
		{"pdf-spaced.png", " %pdf", invalidImageError(dir, "pdf-spaced.png", "unrecognized bytes (hex: 20 25 70 64 66)")},
		{"empty.png", "", "Image file is empty: " + filepath.Join(dir, "empty.png")},
	} {
		t.Run(test.name, func(t *testing.T) {
			putFile(t, filepath.Join(dir, test.name), []byte(test.content))
			result := readImageFile(t, fstools.NewRead(), dir, test.name)
			if !result.Output.IsError || result.GetRead() != nil || result.Output.Content[0].GetText() != test.want {
				t.Fatalf("wanted %q, got %v", test.want, result)
			}
		})
	}
}

func invalidImageError(dir, name, signature string) string {
	return fmt.Sprintf("File has an image extension but its content is not a valid PNG/JPEG/GIF/WebP. Detected: %s. This usually means a download saved an error/login page instead of the image. Use `file \"%s\"` to confirm, or read it as text with Bash (e.g. `head -c 500`).", signature, filepath.Join(dir, name))
}

func imageLimitFixture(t *testing.T) (int, string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repoRoot(t), "tests/parity/fixtures/read-image-limit.json"))
	if err != nil {
		t.Fatal(err)
	}
	var limit struct {
		Bytes       int
		DaemonLimit string
	}
	if err := json.Unmarshal(data, &limit); err != nil {
		t.Fatal(err)
	}
	return limit.Bytes, limit.DaemonLimit
}

func TestReadImageSizeLimits(t *testing.T) {
	limit, label := imageLimitFixture(t)
	dir := tempDir(t)
	path := filepath.Join(dir, "image.png")
	tests := []struct {
		name       string
		prefix     string
		maxMessage int
		size       int64
		wantLimit  string
	}{
		{"native limit before magic or link", "not image", 1 << 20, (128 << 20) + 1, "128MB"},
		{"daemon cap before larger link", "\x89PNG", 63 << 20, int64(limit) + 1, label},
		{"daemon cap without a link", "\x89PNG", 0, int64(limit) + 1, label},
		{"MB formatting", "\x89PNG", (2 << 20) + (64 << 10) + (512 << 10), (2 << 20) + (512 << 10) + 1, "2.5MB"},
		{"KB formatting", "\x89PNG", 1 << 20, (1 << 20) - (64 << 10) + 1, "960KB"},
		{"below reserve", "\x89PNG", 32 << 10, 8, "0KB"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			putFile(t, path, []byte(test.prefix))
			if err := os.Truncate(path, test.size); err != nil {
				t.Fatal(err)
			}
			read := &fstools.Read{MaxMessageBytes: func() int { return test.maxMessage }}
			result := readImageFile(t, read, dir, filepath.Base(path))
			want := fmt.Sprintf("File is too large to read as an image (the limit is %s): %s. If it is an image, resize it or export a smaller copy, then read that.", test.wantLimit, path)
			if !result.Output.IsError || result.GetRead() != nil || result.Output.Content[0].GetText() != want {
				t.Fatalf("wanted %q, got %v", want, result)
			}
		})
	}

	putFile(t, path, []byte("\x89PNG\r\n\x1a\n"))
	const messageSize = 128 << 10
	const payloadSize = messageSize - (64 << 10)
	if err := os.Truncate(path, payloadSize); err != nil {
		t.Fatal(err)
	}
	result := readImageFile(t, &fstools.Read{MaxMessageBytes: func() int { return messageSize }}, dir, filepath.Base(path))
	if result.Output.IsError || len(result.Output.Content[0].GetImage().GetData()) != payloadSize {
		t.Fatalf("expected a successful read of %d bytes", payloadSize)
	}
}

func TestReadImageInvalidLargeFileReadsOnlyThePrefix(t *testing.T) {
	dir := tempDir(t)
	path := filepath.Join(dir, "fake.png")
	putFile(t, path, []byte("this is not an image"))
	if err := os.Truncate(path, 128<<20); err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	result := readImageFile(t, &fstools.Read{MaxMessageBytes: func() int { return 1 << 20 }}, dir, filepath.Base(path))
	runtime.ReadMemStats(&after)
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 2<<20 {
		t.Fatalf("invalid image prefix check allocated %d bytes", allocated)
	}
	want := invalidImageError(dir, filepath.Base(path), "unrecognized bytes (hex: 74 68 69 73 20 69 73 20)")
	if !result.GetOutput().GetIsError() || result.GetRead() != nil || result.Output.Content[0].GetText() != want {
		t.Fatalf("expected signature error before link and daemon limits: %v", result)
	}
}

func TestReadImagePreallocatesItsFileSize(t *testing.T) {
	dir := tempDir(t)
	path := filepath.Join(dir, "image.png")
	putFile(t, path, []byte("\x89PNG\r\n\x1a\n"))
	size, _ := imageLimitFixture(t)
	if err := os.Truncate(path, int64(size)); err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	result := readImageFile(t, fstools.NewRead(), dir, filepath.Base(path))
	runtime.ReadMemStats(&after)
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > uint64(size)+(2<<20) {
		t.Fatalf("image of %d bytes allocated %d bytes", size, allocated)
	}
	if result.GetOutput().GetIsError() || len(result.Output.Content[0].GetImage().GetData()) != size {
		t.Fatal("an image exactly at the daemon cap should succeed")
	}
}

func TestReadImageRejectsCharacterDevice(t *testing.T) {
	dir := tempDir(t)
	path := filepath.Join(dir, "device.png")
	if err := os.Symlink("/dev/zero", path); err != nil {
		t.Fatal(err)
	}
	result := readImageFile(t, fstools.NewRead(), dir, filepath.Base(path))
	want := "Cannot read this as an image: " + path + " is a pipe or a device, not a regular file, and it sent more than 128MB without ending."
	if !result.GetOutput().GetIsError() || result.GetRead() != nil || result.Output.Content[0].GetText() != want {
		t.Fatalf("expected native device error: %v", result)
	}
}

func TestReadImageSuppliesStalenessHash(t *testing.T) {
	dir := tempDir(t)
	path := filepath.Join(dir, "file.gif")
	putFile(t, path, []byte("GIF89abody"))
	result := readImageFile(t, fstools.NewRead(), dir, filepath.Base(path))
	sha := result.GetRead().GetSha256()

	// Replace the image with editable text so the encoding check permits the
	// write and edit to reach their existing staleness checks.
	putFile(t, path, []byte("new text"))
	write := &circusv1.DeviceCall{Tool: &circusv1.DeviceCall_Write{Write: &circusv1.WriteRequest{
		Path: path, Content: "updated", ExpectedSha256: &sha,
	}}}
	edit := &circusv1.DeviceCall{Tool: &circusv1.DeviceCall_Edit{Edit: &circusv1.EditRequest{
		Path: path, OldString: "new", NewString: "updated", ExpectedSha256: &sha,
	}}}
	for _, test := range []struct {
		tool daemon.Tool
		call *circusv1.DeviceCall
	}{{fstools.NewWrite(), write}, {fstools.NewEdit(), edit}} {
		got, err := test.tool.Run(t.Context(), test.call)
		if err != nil {
			t.Fatal(err)
		}
		if test.call == write {
			if !got.GetOutput().GetIsError() || !strings.Contains(got.Output.Content[0].GetText(), "File has been modified since read") {
				t.Fatalf("expected Write to reject a stale hash: %v", got)
			}
		} else if got.GetOutput().GetIsError() || !got.GetEdit().GetModifiedSinceRead() {
			t.Fatalf("expected Edit to apply cleanly and report the stale hash: %v", got)
		}
	}
}
