package bashtool

import (
	"bytes"
	"os"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestLiveOutputContinuationBytes(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "output")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	const size = 8193
	if _, err := file.Write(bytes.Repeat([]byte{0x80}, size)); err != nil {
		t.Fatal(err)
	}
	out := liveOutput("fg", file)
	if out.GetTotalBytes() != size || !out.Truncated || out.Output == "" || len(out.Output) > 8192 || !utf8.ValidString(out.Output) {
		t.Fatalf("got %d bytes of %d, truncated %t", len(out.GetOutput()), out.GetTotalBytes(), out.GetTruncated())
	}
}

func TestLiveOutputCutsFourByteRune(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "output")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	tail := strings.Repeat("x", 8189)
	if _, err := file.WriteString("🌍" + tail); err != nil {
		t.Fatal(err)
	}
	out := liveOutput("fg", file)
	if out.GetTotalBytes() != 8193 || !out.Truncated || out.Output != tail {
		t.Fatalf("split rune in %d-byte tail", len(out.GetOutput()))
	}
}
