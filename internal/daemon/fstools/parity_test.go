package fstools_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/bashtool"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/testutil/paritypath"
	"golang.org/x/sys/unix"
)

type fixtureInput struct {
	AllowLarge bool    `json:"allow_large"`
	Path       string  `json:"file_path"`
	Content    string  `json:"content"`
	Old        string  `json:"old_string"`
	New        string  `json:"new_string"`
	ReplaceAll bool    `json:"replace_all"`
	Offset     *uint64 `json:"offset"`
	Pages      string  `json:"pages"`
	Limit      uint32  `json:"limit"`
}

type fixture struct {
	InterruptRead bool   `json:"interrupt_read"`
	Case          string `json:"case"`
	Meta          struct {
		TokenSuffix *bool `json:"token_suffix"`
	} `json:"meta"`
	Setup struct {
		Files     map[string]json.RawMessage `json:"files"`
		Sparse    map[string]int64           `json:"sparse"`
		Dirs      []string                   `json:"dirs"`
		Symlinks  map[string]string          `json:"symlinks"`
		Hardlinks map[string]string          `json:"hardlinks"`
		Modes     map[string]string          `json:"modes"`
		Fifos     []string                   `json:"fifos"`
		Generate  *generatedFile             `json:"generate"`
	} `json:"setup"`
	Steps []struct {
		Tool   string       `json:"tool"`
		Input  fixtureInput `json:"input"`
		Before *struct {
			Write struct {
				Path    string          `json:"path"`
				Content json.RawMessage `json:"content"`
			} `json:"write"`
		} `json:"before"`
		Result *struct {
			IsError bool            `json:"is_error"`
			Content json.RawMessage `json:"content"`
		} `json:"result"`
	} `json:"steps"`
	FilesAfter map[string]json.RawMessage `json:"files_after"`
	FSAfter    map[string]struct {
		Type        string  `json:"type"`
		LinkTarget  string  `json:"link_target"`
		Mode        string  `json:"mode"`
		SameInodeAs *string `json:"same_inode_as"`
	} `json:"fs_after"`
}

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("cannot locate repository go.mod")
		}
		dir = parent
	}
}

func tempDir(t *testing.T) string {
	t.Helper()
	base := filepath.Join(repoRoot(t), ".tmp")
	if override := os.Getenv("CIRCUS_PARITY_TMPDIR"); override != "" {
		base = override
	}
	if err := os.MkdirAll(base, 0755); err != nil {
		t.Fatal(err)
	}
	dir, err := paritypath.Mkdir(base, "fstools-test-", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	})
	// Runs before the removal above and after cleanups registered later.
	leakcheck.Track(t, dir)
	return dir
}

func fixtureBytes(t *testing.T, raw json.RawMessage) []byte {
	t.Helper()
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return []byte(text)
	}
	var binary struct {
		Base64 *string `json:"base64"`
	}
	if err := json.Unmarshal(raw, &binary); err != nil || binary.Base64 == nil {
		t.Fatalf("invalid file content: %s", raw)
	}
	data, err := base64.StdEncoding.DecodeString(*binary.Base64)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func putFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o666); err != nil {
		t.Fatal(err)
	}
}

type generatedFile struct {
	Fragments []string `json:"fragments"`
	Path      string   `json:"path"`
	Byte      string   `json:"byte"`
	Size      int64    `json:"size"`
	LineBytes int64    `json:"line_bytes"`
	Newline   bool     `json:"newline"`
	Prefix    string   `json:"prefix"`
}

func generateFile(t *testing.T, cwd string, setup generatedFile) {
	t.Helper()
	if setup.Path == "" || len(setup.Byte) != 1 || setup.Size < 0 {
		t.Fatalf("invalid generate descriptor: %+v", setup)
	}
	path := filepath.Join(cwd, setup.Path)
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o666)
	if err != nil {
		t.Fatal(err)
	}
	if len(setup.Fragments) > 0 {
		defer f.Close()
		fill := bytes.Repeat([]byte(setup.Byte), int(setup.Size))
		for i, fragment := range setup.Fragments {
			if i > 0 {
				if _, err := f.Write(fill); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := io.WriteString(f, fragment); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
	if _, err := io.WriteString(f, setup.Prefix); err != nil {
		f.Close()
		t.Fatal(err)
	}
	chunkSize := int64(1 << 20)
	if n := setup.LineBytes; n != 0 {
		if n < 2 || n > chunkSize {
			t.Fatalf("invalid line size %d", n)
		}
		chunkSize -= chunkSize % n
	}
	chunkSize = min(setup.Size, chunkSize)
	chunk := bytes.Repeat([]byte{setup.Byte[0]}, int(chunkSize))
	if n := setup.LineBytes; n > 0 {
		for i := n - 1; i < chunkSize; i += n {
			chunk[i] = '\n'
		}
	}
	remaining := setup.Size
	for remaining > 0 {
		n := min(remaining, int64(len(chunk)))
		if _, err := f.Write(chunk[:n]); err != nil {
			f.Close()
			t.Fatal(err)
		}
		remaining -= n
	}
	if setup.Newline {
		if _, err := f.Write([]byte{'\n'}); err != nil {
			f.Close()
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	wantSize := int64(len(setup.Prefix)) + setup.Size
	if setup.Newline {
		wantSize++
	}
	if info.Size() != wantSize {
		t.Fatalf("generated %s has %d bytes, expected %d", setup.Path, info.Size(), wantSize)
	}
}

type digestDescriptor struct {
	Format      string `json:"format"`
	LengthBytes int64  `json:"length_bytes"`
	SHA256      string `json:"sha256"`
	HeadBase64  string `json:"head_base64"`
	TailBase64  string `json:"tail_base64"`
}

func isDigest(raw json.RawMessage) bool {
	var descriptor struct {
		Format string `json:"format"`
	}
	return json.Unmarshal(raw, &descriptor) == nil && descriptor.Format == "sha256-bytes"
}

func compareDigest(t *testing.T, label string, raw json.RawMessage, source io.Reader) {
	t.Helper()
	var want digestDescriptor
	if err := json.Unmarshal(raw, &want); err != nil || want.Format != "sha256-bytes" {
		t.Fatalf("%s has an invalid digest descriptor: %s (%v)", label, raw, err)
	}
	wantHead, err := base64.StdEncoding.DecodeString(want.HeadBase64)
	if err != nil {
		t.Fatal(err)
	}
	wantTail, err := base64.StdEncoding.DecodeString(want.TailBase64)
	if err != nil {
		t.Fatal(err)
	}

	hasher := sha256.New()
	head := make([]byte, 0, 200)
	tail := make([]byte, 0, 200)
	var length int64
	buffer := make([]byte, 128*1024)
	for {
		n, readErr := source.Read(buffer)
		chunk := buffer[:n]
		if len(chunk) > 0 {
			hasher.Write(chunk)
			length += int64(len(chunk))
			if len(head) < 200 {
				head = append(head, chunk[:min(len(chunk), 200-len(head))]...)
			}
			if len(chunk) >= 200 {
				tail = append(tail[:0], chunk[len(chunk)-200:]...)
			} else {
				keep := min(200-len(chunk), len(tail))
				copy(tail, tail[len(tail)-keep:])
				tail = append(tail[:keep], chunk...)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			t.Fatal(readErr)
		}
	}
	if length != want.LengthBytes {
		t.Errorf("%s length: expected %d, got %d", label, want.LengthBytes, length)
	}
	compareText(t, label+" SHA-256", want.SHA256, fmt.Sprintf("%x", hasher.Sum(nil)))
	if !bytes.Equal(head, wantHead) {
		t.Errorf("%s head differs", label)
	}
	if !bytes.Equal(tail, wantTail) {
		t.Errorf("%s tail differs", label)
	}
}

func parseMode(t *testing.T, text string) os.FileMode {
	t.Helper()
	bits, err := strconv.ParseUint(text, 8, 12)
	if err != nil || len(text) != 4 {
		t.Fatalf("invalid fixture mode %q: %v", text, err)
	}
	mode := os.FileMode(bits & 0o777)
	for _, special := range []struct {
		bit  uint64
		mode os.FileMode
	}{{0o4000, os.ModeSetuid}, {0o2000, os.ModeSetgid}, {0o1000, os.ModeSticky}} {
		if bits&special.bit != 0 {
			mode |= special.mode
		}
	}
	return mode
}

func verifyFSAfter(t *testing.T, cwd string, f fixture) {
	t.Helper()
	// same_inode_as refers to the first other final path from the setup keys,
	// including keys not explicitly observed in fs_after.
	setupPaths := make(map[string]bool)
	for name := range f.Setup.Files {
		setupPaths[name] = true
	}
	for _, name := range f.Setup.Dirs {
		setupPaths[name] = true
	}
	for name := range f.Setup.Symlinks {
		setupPaths[name] = true
	}
	for name := range f.Setup.Hardlinks {
		setupPaths[name] = true
	}
	for name := range f.Setup.Modes {
		setupPaths[name] = true
	}
	if f.Setup.Generate != nil {
		setupPaths[f.Setup.Generate.Path] = true
	}
	names := make([]string, 0, len(setupPaths))
	for name := range setupPaths {
		names = append(names, name)
	}
	slices.Sort(names)
	final := make(map[string]os.FileInfo)
	for _, name := range names {
		info, err := os.Lstat(filepath.Join(cwd, name))
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		final[name] = info
	}
	for name, want := range f.FSAfter {
		info, err := os.Lstat(filepath.Join(cwd, name))
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		kind := "missing"
		if err == nil {
			switch {
			case info.Mode()&os.ModeSymlink != 0:
				kind = "symlink"
			case info.IsDir():
				kind = "dir"
			case info.Mode().IsRegular():
				kind = "file"
			default:
				t.Fatalf("unsupported file type at %s: %v", name, info.Mode())
			}
		}
		compareText(t, "fs_after/"+name+" type", want.Type, kind)
		if info != nil {
			got := info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
			if want.Mode == "" || got != parseMode(t, want.Mode) {
				t.Errorf("fs_after/%s mode: expected %s, got %v", name, want.Mode, got)
			}
		} else if want.Mode != "" {
			t.Errorf("fs_after/%s: missing file has expected mode %s", name, want.Mode)
		}
		if kind == "symlink" {
			target, err := os.Readlink(filepath.Join(cwd, name))
			if err != nil {
				t.Fatal(err)
			}
			compareText(t, "fs_after/"+name+" link_target", want.LinkTarget, target)
		}
		same := ""
		if info != nil {
			for _, other := range names {
				if other != name && final[other] != nil && os.SameFile(info, final[other]) {
					same = other
					break
				}
			}
		}
		expected := ""
		if want.SameInodeAs != nil {
			expected = *want.SameInodeAs
		}
		compareText(t, "fs_after/"+name+" same_inode_as (empty means null)", expected, same)
	}
}

// simulatedWorker owns session read state; the production dispatcher and tools
// never retain it. Paths are resolved before using them as read-state keys.
type simulatedWorker struct {
	d              *daemon.Dispatcher
	cwd            string
	reads          map[string]string
	next           int
	trackMutations bool
}

func newWorker(t *testing.T, cwd string) *simulatedWorker {
	t.Helper()
	d, err := daemon.NewDispatcher(daemon.Options{Tools: leakcheck.AuditTools(t, nil, daemon.DefaultTools(nil, bashtool.Options{}))})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := d.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	})
	return &simulatedWorker{d: d, cwd: cwd, reads: make(map[string]string)}
}

func (w *simulatedWorker) call(t *testing.T, tool string, input fixtureInput) *circusv1.DeviceResult {
	t.Helper()
	path := input.Path
	if !filepath.IsAbs(path) {
		path = filepath.Join(w.cwd, path)
	}
	var expected *string
	if sha, ok := w.reads[filepath.Clean(path)]; ok {
		expected = &sha
	}
	w.next++
	call := &circusv1.DeviceCall{CallId: fmt.Sprintf("fixture-%d", w.next), SessionId: "fixture-session"}
	switch tool {
	case "Read":
		call.Tool = &circusv1.DeviceCall_Read{Read: &circusv1.ReadRequest{Path: input.Path, Cwd: w.cwd, Offset: input.Offset, Limit: input.Limit, Pages: input.Pages, AllowLarge: input.AllowLarge}}
	case "Write":
		call.Tool = &circusv1.DeviceCall_Write{Write: &circusv1.WriteRequest{Path: input.Path, Cwd: w.cwd, Content: input.Content, ExpectedSha256: expected}}
	case "Edit":
		call.Tool = &circusv1.DeviceCall_Edit{Edit: &circusv1.EditRequest{Path: input.Path, Cwd: w.cwd, OldString: input.Old, NewString: input.New, ReplaceAll: input.ReplaceAll, ExpectedSha256: expected}}
	default:
		t.Fatalf("unsupported fixture tool %q", tool)
	}
	if _, err := w.d.Submit(call); err != nil {
		t.Fatal(err)
	}
	// The 300 MB fixtures take about 3 s alone under -race; the daemon's own
	// two-minute default timeout still bounds the call.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	status, err := w.d.Wait(ctx, call.CallId)
	if err != nil {
		t.Fatal(err)
	}
	if status.GetState() != circusv1.CallStatus_STATE_COMPLETED || status.GetResult() == nil {
		t.Fatalf("call did not complete: %v", status)
	}
	result := status.Result
	n := len(result.GetOutput().GetContent())
	if result.GetCallId() != call.CallId || n == 0 || (n != 1 && (tool != "Read" || !(strings.HasSuffix(path, ".ipynb") || strings.EqualFold(filepath.Ext(path), ".pdf")) || result.GetRead() == nil || result.Output.IsError)) {
		t.Fatalf("invalid result envelope: %v", result)
	}
	image := result.Output.Content[0].GetImage() != nil
	if _, ok := result.Output.Content[0].Block.(*circusv1.ContentBlock_Text); !ok && !(tool == "Read" && image && result.GetRead() != nil && !result.Output.IsError) {
		t.Fatalf("expected one text block or a successful image Read: %v", result)
	}
	if !result.Output.IsError {
		key := filepath.Clean(path)
		switch {
		case result.GetRead() != nil:
			want := circusv1.ReadResult_KIND_UNSPECIFIED
			switch strings.ToLower(filepath.Ext(path)) {
			case ".ipynb":
				want = circusv1.ReadResult_KIND_NOTEBOOK
			case ".pdf":
				want = circusv1.ReadResult_KIND_PDF
				if strings.TrimSpace(input.Pages) != "" {
					want = circusv1.ReadResult_KIND_PDF_PAGES
				}
			}
			if got := result.GetRead().Kind; got != want {
				t.Fatalf("Read kind = %v, want %v", got, want)
			}
			if image || !w.trackMutations || paritypath.FullRead(t, path, call.GetRead().GetOffset(), input.Limit) {
				w.reads[key] = result.GetRead().Sha256
			} else {
				delete(w.reads, key)
			}
		case w.trackMutations && result.GetWrite() != nil:
			w.reads[key] = result.GetWrite().Sha256
		case w.trackMutations && result.GetEdit() != nil && (expected != nil || result.GetEdit().Created):
			w.reads[key] = result.GetEdit().Sha256
		}
	}
	return result
}

var tokenSuffix = regexp.MustCompile(`\n\n<system-reminder>\n<total_tokens>[0-9]+ tokens left</total_tokens>\n</system-reminder>$`)

const capturedTokenSuffix = "\n\n<system-reminder>\n<total_tokens>14999965 tokens left</total_tokens>\n</system-reminder>"

func compareText(t *testing.T, label, want, got string) {
	t.Helper()
	if want == got {
		return
	}
	// Quoted strings make tabs, CRLF and trailing newlines visible. The first
	// differing byte locates small errors even in the long-file fixtures.
	i := 0
	for i < len(want) && i < len(got) && want[i] == got[i] {
		i++
	}
	if os.Getenv("CIRCUS_PARITY_DIR") != "" {
		start := max(0, i-80)
		t.Errorf("%s differs at byte %d; expected len=%d got len=%d\nexpected: %q\n     got: %q", label, i, len(want), len(got), want[start:min(len(want), i+240)], got[start:min(len(got), i+240)])
		return
	}
	t.Errorf("%s differs at byte %d\nexpected: %q\n     got: %q", label, i, want, got)
}

func compareNativeBlocks(t *testing.T, step int, raw json.RawMessage, blocks []*circusv1.ContentBlock) {
	t.Helper()
	var want []struct {
		Text   string `json:"text"`
		Type   string `json:"type"`
		Source struct {
			Type      string `json:"type"`
			MediaType string `json:"media_type"`
			Data      []byte `json:"data"`
		} `json:"source"`
	}
	if err := json.Unmarshal(raw, &want); err != nil || len(want) != len(blocks)+1 || want[len(blocks)].Type != "text" || want[len(blocks)].Text != capturedTokenSuffix[2:] {
		t.Fatalf("step %d invalid native blocks: %v (%d expected, got %d)", step, err, len(want)-1, len(blocks))
	}
	for i, block := range blocks {
		if want[i].Type == "text" {
			if _, ok := block.Block.(*circusv1.ContentBlock_Text); !ok {
				t.Fatalf("step %d expected text", step)
			}
			compareText(t, fmt.Sprintf("step %d block %d", step, i), want[i].Text, block.GetText())
			continue
		}
		if want[i].Type != "image" || want[i].Source.Type != "base64" {
			t.Fatalf("step %d invalid image", step)
		}
		image := block.GetImage()
		if image == nil {
			t.Fatalf("step %d expected an image block, got %v", step, block)
		}
		compareText(t, fmt.Sprintf("step %d image media type", step), want[i].Source.MediaType, image.MediaType)
		if !bytes.Equal(want[i].Source.Data, image.Data) {
			t.Errorf("step %d image bytes: expected %d bytes, got %d different bytes", step, len(want[i].Source.Data), len(image.Data))
		}
	}
}

// These named misses differ only in native escape processing. Verify
// the captured diagnostic too, so a future CLI change requires attention.
func literalEditMiss(t *testing.T, name, old, captured string) string {
	t.Helper()
	nativeOld := old
	switch name {
	case "edit-unicode-missing", "probe-f-notfound-cjk", "probe-f-notfound-emoji", "probe-f-notfound-latin1":
	case "probe-f-notfound-escape":
		nativeOld = "文"
	default:
		return captured
	}
	const prefix = "<tool_use_error>String to replace not found in file.\nString: "
	const note = `
(note: Edit also tried swapping \uXXXX escapes and their characters; neither form matched, so the mismatch is likely elsewhere in old_string. Re-read the file and copy the exact surrounding text.)`
	const suffix = "</tool_use_error>"
	compareText(t, "native Edit miss", prefix+nativeOld+note+suffix, captured)
	t.Logf("DEVIATION %s: Edit preserves the literal search text and omits the escape retry note", name)
	return prefix + old + suffix
}

func TestNativeParity(t *testing.T) {
	root := filepath.Join(repoRoot(t), "tests", "parity", "fixtures", "native")
	external := os.Getenv("CIRCUS_PARITY_DIR") != ""
	if external {
		root = os.Getenv("CIRCUS_PARITY_DIR")
		if !filepath.IsAbs(root) {
			root = filepath.Join(repoRoot(t), root)
		}
	}
	count, steps := 0, 0
	for _, tool := range []string{"Read", "Write", "Edit"} {
		paths, err := filepath.Glob(filepath.Join(root, tool, "*.json"))
		if err != nil || (!external && len(paths) == 0) {
			t.Fatalf("no %s fixtures: %v", tool, err)
		}
		// These native validation cases also exercise the daemon's offset text.
		if tool == "Read" && !external {
			for _, suffix := range []string{"max", "huge"} {
				paths = append(paths, filepath.Join(root, "Validation", "validation-numeric-existing-"+suffix+".json"))
			}
		}
		for _, path := range paths {
			count++
			name := tool + "/" + strings.TrimSuffix(filepath.Base(path), ".json")
			t.Run(name, func(t *testing.T) {
				if name == "Read/read-pdf-missing" {
					t.Setenv("PATH", t.TempDir())
				} else if strings.HasPrefix(name, "Read/read-pdf-") {
					requirePoppler(t)
				}
				if testing.Short() && strings.HasPrefix(filepath.Base(path), "read-huge-line-") {
					t.Skip("skipping generated huge-file Read parity fixture in short mode")
				}
				cwd := tempDir(t)
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				// Substitute inside JSON strings so escaping remains valid on every path.
				encodedCwd, _ := json.Marshal(cwd)
				raw = []byte(strings.ReplaceAll(string(raw), "{{CWD}}", string(encodedCwd[1:len(encodedCwd)-1])))
				var f fixture
				if err := json.Unmarshal(raw, &f); err != nil {
					t.Fatal(err)
				}
				if external {
					for _, step := range f.Steps {
						if step.Tool == "Bash" || step.Tool == "TaskStop" {
							t.Skip("shell case is replayed by bashtool")
						}
					}
				}
				for _, dir := range f.Setup.Dirs {
					if err := os.MkdirAll(filepath.Join(cwd, dir), 0o777); err != nil {
						t.Fatal(err)
					}
				}
				for name, raw := range f.Setup.Files {
					putFile(t, filepath.Join(cwd, name), fixtureBytes(t, raw))
				}
				for name, size := range f.Setup.Sparse {
					if err := os.Truncate(filepath.Join(cwd, name), size); err != nil {
						t.Fatal(err)
					}
				}
				if f.Setup.Generate != nil {
					generateFile(t, cwd, *f.Setup.Generate)
				}
				for _, name := range f.Setup.Fifos {
					if err := syscall.Mkfifo(filepath.Join(cwd, name), 0o644); err != nil {
						t.Fatal(err)
					}
				}
				for name, target := range f.Setup.Symlinks {
					if err := os.MkdirAll(filepath.Dir(filepath.Join(cwd, name)), 0o777); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(target, filepath.Join(cwd, name)); err != nil {
						t.Fatal(err)
					}
					// The fixtures were captured on Linux, where a symlink's
					// own mode is always 0777; macOS gives it the umask's.
					if runtime.GOOS == "darwin" {
						if err := unix.Fchmodat(unix.AT_FDCWD, filepath.Join(cwd, name), 0o777, unix.AT_SYMLINK_NOFOLLOW); err != nil {
							t.Fatal(err)
						}
					}
				}
				for name, target := range f.Setup.Hardlinks {
					if err := os.MkdirAll(filepath.Dir(filepath.Join(cwd, name)), 0o777); err != nil {
						t.Fatal(err)
					}
					if err := os.Link(filepath.Join(cwd, target), filepath.Join(cwd, name)); err != nil {
						t.Fatal(err)
					}
				}
				for name, mode := range f.Setup.Modes {
					if err := os.Chmod(filepath.Join(cwd, name), parseMode(t, mode)); err != nil {
						t.Fatal(err)
					}
				}
				w := newWorker(t, cwd)
				w.trackMutations = external
				for i, step := range f.Steps {
					steps++
					if step.Before != nil {
						putFile(t, step.Before.Write.Path, fixtureBytes(t, step.Before.Write.Content))
					}
					if f.InterruptRead && i == 0 {
						// The CLI interrupted delivery at PostToolUse. No Read reached model context.
						if step.Tool != "Read" || step.Result == nil || !step.Result.IsError || !bytes.Contains(step.Result.Content, []byte("this call was stopped while running")) {
							t.Fatal("expected an interrupted Read")
						}
						// Execute the disk read but discard its context update like the interrupted CLI.
						if read := newWorker(t, cwd).call(t, step.Tool, step.Input); read.Output.IsError || read.GetRead() == nil {
							t.Fatal("expected a successful disk read before interruption")
						}
						continue
					}
					if step.Result == nil {
						// Deliberate deviation: native blocks forever on this FIFO;
						// circus rejects the special file without opening it.
						fifo := false
						path := step.Input.Path
						if !filepath.IsAbs(path) {
							path = filepath.Join(cwd, path)
						}
						for _, name := range f.Setup.Fifos {
							fifo = fifo || filepath.Clean(path) == filepath.Join(cwd, name)
						}
						if step.Tool != "Read" || !fifo {
							t.Fatalf("step %d unexpectedly has no native result", i+1)
						}
						if external {
							t.Logf("DEVIATION step %d: native blocks on FIFO; daemon rejects special files", i+1)
						}
						r := w.call(t, step.Tool, step.Input)
						if !r.Output.IsError {
							t.Errorf("step %d should reject the FIFO: %v", i+1, r)
						}
						compareText(t, fmt.Sprintf("step %d special-file error", i+1), "<tool_use_error>This tool cannot read special files. The file is a FIFO.</tool_use_error>", r.Output.Content[0].GetText())
						continue
					}
					r := w.call(t, step.Tool, step.Input)
					if strings.HasPrefix(name, "Read/read-pdf-") && bytes.HasPrefix(step.Result.Content, []byte("[")) {
						comparePDF(t, name, step.Input, step.Result.Content, r)
						continue
					}
					if r.Output.IsError != step.Result.IsError {
						t.Errorf("step %d is_error: expected %v, got %v", i+1, step.Result.IsError, r.Output.IsError)
					}
					block := r.Output.Content[0]
					if strings.HasPrefix(name, "Read/read-imgsize-") {
						// The daemon forwards the file unchanged. The real CLI test in
						// worker/test/runner/remote.test.ts compares resized bytes with native Read.
						original, err := os.ReadFile(step.Input.Path)
						if err != nil {
							t.Fatal(err)
						}
						image := block.GetImage()
						if len(r.Output.Content) != 1 || image == nil || image.MediaType != http.DetectContentType(original) || !bytes.Equal(image.Data, original) {
							t.Errorf("step %d expected one image with the original media type and bytes", i+1)
						}
						continue
					}
					if bytes.HasPrefix(bytes.TrimSpace(step.Result.Content), []byte("[")) {
						compareNativeBlocks(t, i+1, step.Result.Content, r.Output.Content)
						continue
					}
					if _, ok := block.Block.(*circusv1.ContentBlock_Text); !ok {
						t.Fatalf("step %d expected a text block, got %T", i+1, block.Block)
					}
					got := block.GetText()
					if isDigest(step.Result.Content) {
						compareDigest(t, fmt.Sprintf("step %d body", i+1), step.Result.Content, strings.NewReader(got+capturedTokenSuffix))
					} else {
						var captured string
						if err := json.Unmarshal(step.Result.Content, &captured); err != nil {
							t.Fatalf("step %d has invalid result content: %v", i+1, err)
						}
						if f.Meta.TokenSuffix == nil || *f.Meta.TokenSuffix {
							if !tokenSuffix.MatchString(captured) {
								t.Fatalf("step %d has no exact CLI token suffix", i+1)
							}
							captured = tokenSuffix.ReplaceAllString(captured, "")
						}
						if step.Tool == "Edit" {
							captured = literalEditMiss(t, f.Case, step.Input.Old, captured)
						}
						compareText(t, fmt.Sprintf("step %d body", i+1), captured, got)
					}
				}
				seen := make(map[string]bool)
				err = filepath.WalkDir(cwd, func(path string, entry fs.DirEntry, err error) error {
					if err != nil || entry.IsDir() {
						return err
					}
					// files_after records regular files without following symlinks
					// or attempting to read special files.
					if entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() {
						return nil
					}
					name, err := filepath.Rel(cwd, path)
					if err != nil {
						return err
					}
					name = filepath.ToSlash(name)
					expected, ok := f.FilesAfter[name]
					if !ok {
						t.Errorf("unexpected file after steps: %s", name)
						return nil
					}
					seen[name] = true
					if isDigest(expected) {
						file, err := os.Open(path)
						if err != nil {
							return err
						}
						compareDigest(t, "files_after/"+name, expected, file)
						return file.Close()
					}
					got, err := os.ReadFile(path)
					if err != nil {
						return err
					}
					compareText(t, "files_after/"+name, string(fixtureBytes(t, expected)), string(got))
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
				for name := range f.FilesAfter {
					if !seen[name] {
						t.Errorf("missing file after steps: %s", name)
					}
				}
				verifyFSAfter(t, cwd, f)
			})
		}
	}
	t.Logf("Native fixtures discovered: %d fixtures, %d tool steps", count, steps)
}
