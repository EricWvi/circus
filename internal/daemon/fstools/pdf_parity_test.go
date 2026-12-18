package fstools_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
)

func requirePoppler(t *testing.T) {
	t.Helper()
	for _, name := range []string{"pdfinfo", "pdftotext", "pdftoppm"} {
		if _, err := exec.LookPath(name); err != nil {
			t.Skipf("PDF parity needs Poppler (%s)", name)
		}
	}
}

func TestPDFArchE(t *testing.T) {
	requirePoppler(t)
	// One 36 by 48 inch page, in PDF points (72 per inch).
	const header = "%PDF-1.4\n"
	const catalog = header + "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n"
	const pages = catalog + "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n"
	const body = pages + "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 2592 3456] /Resources << >> >> endobj\n"
	pdf := body + fmt.Sprintf("xref\n0 4\n0000000000 65535 f \n%010d 00000 n \n%010d 00000 n \n%010d 00000 n \n"+
		"trailer << /Size 4 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(header), len(catalog), len(pages), len(body))
	dir := tempDir(t)
	path := filepath.Join(dir, "arch-e.pdf")
	putFile(t, path, []byte(pdf))
	result := newWorker(t, dir).call(t, "Read", fixtureInput{Path: path, Pages: "1"})
	if result.Output.IsError || len(result.Output.Content) != 2 {
		t.Fatalf("expected a rendered ARCH E page, got %q", result.Output.Content[0].GetText())
	}
	config, err := jpeg.DecodeConfig(bytes.NewReader(result.Output.Content[1].GetImage().GetData()))
	if err != nil || config.Width != 3600 || config.Height != 4800 {
		t.Fatalf("expected 3600 x 4800 JPEG, got %d x %d: %v", config.Width, config.Height, err)
	}
}

// The native document cannot cross MCP. Check its wrapper and bytes before
// comparing the replacement text and JPEGs. Poppler fonts vary by platform.
func comparePDF(t *testing.T, name string, input fixtureInput, raw json.RawMessage, result *pb.DeviceResult) {
	t.Helper()
	var blocks []struct {
		Type, Text string
		Source     struct {
			Type  string
			Media string `json:"media_type"`
			Data  json.RawMessage
		}
	}
	if err := json.Unmarshal(raw, &blocks); err != nil || len(blocks) < 3 || blocks[0].Type != "text" || blocks[len(blocks)-1].Text != capturedTokenSuffix[2:] {
		t.Fatalf("invalid native PDF blocks: %v", err)
	}
	data, err := os.ReadFile(input.Path)
	if err != nil {
		t.Fatal(err)
	}
	media := blocks[1 : len(blocks)-1]
	if media[0].Type == "document" {
		if len(media) != 1 || media[0].Source.Media != "application/pdf" || media[0].Source.Type != "base64" {
			t.Fatal("invalid document")
		}
		compareText(t, "native PDF wrapper", fmt.Sprintf("PDF file read: %s (%s)", input.Path, textutil.FormatSize(int64(len(data)))), blocks[0].Text)
		source := media[0].Source.Data
		if source[0] == '{' {
			compareDigest(t, "document", source, bytes.NewReader(data))
		} else {
			var decoded []byte
			if json.Unmarshal(source, &decoded) != nil || !bytes.Equal(data, decoded) {
				t.Fatal("document bytes differ")
			}
		}
		if filepath.Base(input.Path) == "locked.pdf" || name == "Read/read-pdf-corrupt" {
			want := "PDF file is corrupted or invalid."
			if filepath.Base(input.Path) == "locked.pdf" {
				want = "PDF is password-protected. Please provide an unprotected version."
			}
			if !result.Output.IsError || result.GetRead() != nil {
				t.Fatal("expected rendering error")
			}
			compareText(t, "unrenderable document", want, result.Output.Content[0].GetText())
			return
		}
	}
	var numbers []int
	switch name {
	case "Read/read-pdf-size-20-0":
		numbers = []int{1, 2, 3}
	case "Read/read-pdf-pages":
		numbers = map[string][]int{
			"": {1, 2, 3}, "2": {2}, "1-2": {1, 2}, "01 - 1, 3": {1, 3}, "2-6": {2, 3}, "1-20": {1, 2, 3},
		}[strings.TrimSpace(input.Pages)]
		if numbers == nil {
			t.Fatalf("missing page expectations for %q", input.Pages)
		}
	case "Read/read-pdf-count":
		numbers = []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}
		if input.Pages == "21" {
			numbers = []int{21}
		}
	default:
		numbers = []int{1}
	}
	got := result.Output.Content
	if result.Output.IsError || len(got) != len(numbers)+1 || result.GetRead().GetSha256() != fmt.Sprintf("%x", sha256.Sum256(data)) {
		t.Fatalf("unexpected PDF result: %d blocks, %q", len(got), got[0].GetText())
	}
	seen := make(map[[32]byte]int)
	var lines []string
	for i, n := range numbers {
		lines = append(lines, fmt.Sprintf("Page %d", n))
		image := got[i+1].GetImage()
		config, err := jpeg.DecodeConfig(bytes.NewReader(image.GetData()))
		if err != nil || config.Width != 100 || config.Height != 100 || image.GetMediaType() != "image/jpeg" {
			t.Fatalf("invalid rendered page %d", n)
		}
		// Each generated page prints its own number. Render it independently
		// with the local fonts so duplicates and reordered JPEGs fail on any host.
		page := strconv.Itoa(n)
		want, err := exec.CommandContext(t.Context(), "pdftoppm", "-jpeg", "-r", "100", "-cropbox", "-f", page, "-l", page, "-singlefile", input.Path).Output()
		if err != nil || !bytes.Equal(want, image.Data) {
			t.Fatalf("image %d does not match page %d: %v", i, n, err)
		}
		hash := sha256.Sum256(image.Data)
		if prev := seen[hash]; prev != 0 {
			t.Fatalf("indistinguishable pages %d and %d", prev, n)
		}
		seen[hash] = n
		if media[0].Type != "document" && (len(media) != len(numbers) || media[i].Type != "image" || media[i].Source.Media != "image/jpeg") {
			t.Fatal("unexpected native page shape")
		}
	}
	compareText(t, "PDF wrapper and text", blocks[0].Text+"\n\n"+strings.Join(lines, "\n\n"), got[0].GetText())
}
