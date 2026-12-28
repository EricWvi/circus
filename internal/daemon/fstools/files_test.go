package fstools_test

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"
)

func digest(content string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(content))) }

func TestRelativePathsAndResultMetadata(t *testing.T) {
	cwd := tempDir(t)
	w := newWorker(t, cwd)
	path := "nested/a.txt"
	content := "alpha\r\nbeta\r\n"
	r := w.call(t, "Write", fixtureInput{Path: path, Content: content})
	if r.Output.IsError || r.GetWrite() == nil || !r.GetWrite().Created || r.GetWrite().Sha256 != digest(content) {
		t.Fatalf("write create metadata: %v", r)
	}
	r = w.call(t, "Read", fixtureInput{Path: path, Offset: proto.Uint64(2), Limit: 1})
	info, err := os.Stat(filepath.Join(cwd, path))
	if err != nil {
		t.Fatal(err)
	}
	if r.Output.IsError || r.GetRead() == nil || r.GetRead().Sha256 != digest(content) || r.GetRead().MtimeUnixMs != info.ModTime().UnixMilli() {
		t.Fatalf("whole-file metadata after ranged read: %v", r)
	}
	// Absolute and relative paths share the worker's read-state entry.
	putFile(t, filepath.Join(cwd, path), []byte(content+"external\r\n"))
	r = w.call(t, "Edit", fixtureInput{Path: filepath.Join(cwd, path), Old: "alpha\nbeta", New: "ALPHA\nBETA"})
	want := "ALPHA\r\nBETA\r\nexternal\r\n"
	if r.Output.IsError || r.GetEdit() == nil || r.GetEdit().Created || !r.GetEdit().ModifiedSinceRead || r.GetEdit().Sha256 != digest(want) {
		t.Fatalf("modified edit metadata: %v", r)
	}
	data, err := os.ReadFile(filepath.Join(cwd, path))
	if err != nil {
		t.Fatal(err)
	}
	compareText(t, "relative CRLF edit", want, string(data))
	// The successful Edit advanced the digest. Change the file again
	// to make the next Write stale even though the context is unread.
	putFile(t, filepath.Join(cwd, path), []byte(want+"later\r\n"))
	r = w.call(t, "Write", fixtureInput{Path: "./" + path, Content: "stale overwrite"})
	if !r.Output.IsError {
		t.Fatalf("worker did not share read state between path spellings: %v", r)
	}
	// A new read advances the expected hash, permitting an ordinary overwrite.
	w.call(t, "Read", fixtureInput{Path: path})
	r = w.call(t, "Write", fixtureInput{Path: path, Content: "current"})
	if r.Output.IsError || r.GetWrite() == nil || r.GetWrite().Created || r.GetWrite().Sha256 != digest("current") {
		t.Fatalf("write update metadata: %v", r)
	}
}

func TestEditCreationAndEmptyReadMetadata(t *testing.T) {
	cwd := tempDir(t)
	w := newWorker(t, cwd)
	r := w.call(t, "Edit", fixtureInput{Path: "new/file", New: "created"})
	if r.Output.IsError || r.GetEdit() == nil || !r.GetEdit().Created || r.GetEdit().ModifiedSinceRead || r.GetEdit().Sha256 != digest("created") {
		t.Fatalf("edit create metadata: %v", r)
	}
	r = w.call(t, "Edit", fixtureInput{Path: "new/file", Old: "created", New: ""})
	if r.Output.IsError || r.GetEdit() == nil || r.GetEdit().Created || r.GetEdit().ModifiedSinceRead || r.GetEdit().Sha256 != digest("") {
		t.Fatalf("edit update metadata: %v", r)
	}
	r = w.call(t, "Read", fixtureInput{Path: "new/file"})
	if r.Output.IsError || r.GetRead() == nil || r.GetRead().Sha256 != digest("") {
		t.Fatalf("empty read metadata: %v", r)
	}
}

func TestEditLiteralEscapeBytes(t *testing.T) {
	for _, tc := range []struct {
		name, before, old, replacement, want string
	}{
		{"literal quote escape", `{"a":"x\u0022y"}`, `x\u0022y`, `z\u0022y`, `{"a":"z\u0022y"}`},
		{"literal HTML", `{"html":"\u003cb\u003e"}`, `"\u003cb\u003e"`, `"\u003ci\u003e"`, `{"html":"\u003ci\u003e"}`},
		{"escaped replacement", `{"s":"\u003c"}`, `\u003c`, `\u0022`, `{"s":"\u0022"}`},
		{"escaped location", `{"a":"\u003c","b":"<"}`, `\u003c`, "X", `{"a":"X","b":"<"}`},
		{"escaped space", "abc", "abc", `x\u0020`, `x\u0020`},
		{"literal space", "abc", "abc", "x ", "x"},
		{"non-ASCII replacement", "abc", "abc", `\u2713`, `\u2713`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cwd := tempDir(t)
			path := filepath.Join(cwd, "file.json")
			putFile(t, path, []byte(tc.before))
			w := newWorker(t, cwd)
			w.call(t, "Read", fixtureInput{Path: path})
			r := w.call(t, "Edit", fixtureInput{Path: path, Old: tc.old, New: tc.replacement})
			if r.Output.IsError || r.GetEdit().GetSha256() != digest(tc.want) {
				t.Fatalf("unexpected Edit result: %v", r)
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			compareText(t, "written bytes", tc.want, string(data))
		})
	}
}

func TestAllowLarge(t *testing.T) {
	cwd := tempDir(t)
	w := newWorker(t, cwd)
	read := fixtureInput{Path: "large.txt"}
	content := strings.Repeat("x", 262145)
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(cwd, read.Path), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(content)
	if r := w.call(t, "Read", read); !r.Output.IsError || !strings.Contains(r.Output.Content[0].GetText(), "allow_large") {
		t.Fatal("missing size guard")
	}
	read.AllowLarge = true
	if r := w.call(t, "Read", read); r.Output.IsError || r.Output.Content[0].GetText() != "1\t"+content || r.GetRead().GetSha256() != digest(content) {
		t.Fatal("large read failed")
	}
	write(strings.Repeat("x", 3200001))
	if r := w.call(t, "Read", read); !r.Output.IsError || !strings.Contains(r.Output.Content[0].GetText(), "requested line range") {
		t.Fatal("missing range guard")
	}
}
