package codextunnel

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/EricWvi/circus/internal/clock"
)

func tinyArchive(t *testing.T, entries ...tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, entry := range entries {
		if err := tw.WriteHeader(&entry); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(bytes.Repeat([]byte{'x'}, int(entry.Size))); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func tarballArtifact(data []byte) artifact {
	a := fakeArtifact()
	hash := sha512.Sum512(data)
	a.Integrity = "sha512-" + base64.StdEncoding.EncodeToString(hash[:])
	return a
}

func TestInstallSharingLimitsAndCollection(t *testing.T) {
	entry := tar.Header{Name: "package/bin/codex", Typeflag: tar.TypeReg, Size: 1}
	archive := tinyArchive(t, entry)
	started := make(chan struct{}, 2)
	resume := make(chan struct{})
	var release sync.Once
	var requests atomic.Int32
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		started <- struct{}{}
		select {
		case <-resume:
			_, _ = w.Write(archive)
		case <-r.Context().Done():
		}
	}))
	defer registry.Close()
	defer release.Do(func() { close(resume) })
	i, err := newInstaller(worktreeTemp(t), registry.URL)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	a := tarballArtifact(archive)
	open := func(version string) <-chan rejectCode {
		result := make(chan rejectCode, 1)
		go func() {
			_, code := i.binary(ctx, ctx, version, a)
			result <- code
		}()
		return result
	}
	first := open("1.0.0")
	take(t, started)
	second := open("2.0.0")
	take(t, started)
	waiter := open("1.0.0")
	if _, code := i.binary(ctx, ctx, "3.0.0", a); code != limit {
		t.Fatalf("third concurrent version returned %v", code)
	}
	conflict := a
	conflict.Tarball = "/different.tgz"
	if _, code := i.binary(ctx, ctx, "1.0.0", conflict); code != invalid {
		t.Fatalf("conflicting install returned %v", code)
	}
	release.Do(func() { close(resume) })
	for _, result := range []<-chan rejectCode{first, second, waiter} {
		if code := take(t, result); code != 0 {
			t.Fatalf("shared install failed: %v", code)
		}
	}
	if requests.Load() != 2 {
		t.Fatalf("wanted two downloads, got %d", requests.Load())
	}
	if _, code := i.binary(ctx, ctx, "1.0.0", conflict); code != invalid {
		t.Fatalf("conflicting cached artifact returned %v", code)
	}
	now := time.Now()
	old := now.Add(-installLifetime)
	i.keep("1.0.0")
	for _, version := range []string{"1.0.0", "2.0.0"} {
		if err := os.Chtimes(filepath.Join(i.root, version), old, old); err != nil {
			t.Fatal(err)
		}
	}
	i.collect(now)
	if _, err := os.Stat(filepath.Join(i.root, "1.0.0", "codex")); err != nil {
		t.Fatalf("evicted version still in use: %v", err)
	}
	if _, err := os.Stat(filepath.Join(i.root, "2.0.0")); !os.IsNotExist(err) {
		t.Fatalf("unused installation was not evicted: %v", err)
	}
	i.release("1.0.0")
	i.collect(now)
	if _, err := os.Stat(filepath.Join(i.root, "1.0.0", "codex")); err != nil {
		t.Fatalf("evicted just-released version: %v", err)
	}
}

func TestInstallFailures(t *testing.T) {
	executable := tar.Header{Name: "package/bin/codex", Typeflag: tar.TypeReg, Size: 1}
	valid := tinyArchive(t, executable)
	gz, err := gzip.NewReader(bytes.NewReader(valid))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(gz)
	gz.Close()
	if err != nil {
		t.Fatal(err)
	}
	var noEnd bytes.Buffer
	writer := gzip.NewWriter(&noEnd)
	if _, err := writer.Write(raw[:len(raw)-1024]); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	link := tar.Header{Name: executable.Name, Typeflag: tar.TypeSymlink, Linkname: "another"}
	entry := tar.Header{Name: "package/unrelated", Typeflag: tar.TypeReg}
	tooMany := make([]tar.Header, maxEntries+1)
	for idx := range tooMany {
		tooMany[idx] = entry
	}
	tooMany[0] = executable
	for _, tc := range []struct {
		name             string
		archive          []byte
		code             rejectCode
		corruptIntegrity bool
		response         string
	}{
		{"integrity before parsing", []byte("bad gzip"), integrityError, true, ""},
		{"invalid archive", []byte("bad gzip"), downloadError, false, ""},
		{"missing end records", noEnd.Bytes(), downloadError, false, ""},
		{"missing binary", tinyArchive(t, entry), downloadError, false, ""},
		{"linked binary", tinyArchive(t, link), downloadError, false, ""},
		{"duplicate binary", tinyArchive(t, executable, executable), downloadError, false, ""},
		{"entry cap", tinyArchive(t, tooMany...), limit, false, ""},
		{"download cap", nil, limit, false, "oversize"},
		{"cross-origin redirect", nil, downloadError, false, "redirect"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch tc.response {
				case "oversize":
					w.Header().Set("Content-Length", "536870913")
					w.WriteHeader(http.StatusOK)
				case "redirect":
					http.Redirect(w, r, "http://127.0.0.1:1/codex.tgz", http.StatusFound)
				default:
					_, _ = w.Write(tc.archive)
				}
			}))
			defer registry.Close()
			i, err := newInstaller(worktreeTemp(t), registry.URL)
			if err != nil {
				t.Fatal(err)
			}
			a := tarballArtifact(tc.archive)
			if tc.corruptIntegrity {
				a = fakeArtifact()
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, code := i.binary(ctx, ctx, "1.0.0", a); code != tc.code {
				t.Fatalf("install returned %v, want %v", code, tc.code)
			}
			files, err := os.ReadDir(i.root)
			if err != nil || len(files) != 0 {
				t.Fatalf("failed install left staging files: %v, %v", files, err)
			}
		})
	}
}

func TestDownloadProxy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "proxy-http.example:8080")
	t.Setenv("http_proxy", "http://unused.example:8080")
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("https_proxy", "http://proxy-https.example:8080")
	t.Setenv("NO_PROXY", ".suffix.example,example.net:8000,198.51.100.0/24,[2001:db8::1]:8080")
	t.Setenv("no_proxy", "*")
	for _, tc := range []struct{ input, proxy string }{
		{"https://registry.example", "proxy-https.example:8080"},
		{"http://registry.example", "proxy-http.example:8080"},
		{"http://localhost:3333", ""},
		{"http://127.10.0.1", ""},
		{"https://[::ffff:127.0.0.1]", ""},
		{"https://[::1]", ""},
		{"http://suffix.example", "proxy-http.example:8080"},
		{"http://registry.suffix.example", ""},
		{"http://registry.example.net:8000", ""},
		{"http://registry.example.net", "proxy-http.example:8080"},
		{"http://198.51.100.36", ""},
		{"http://[2001:db8::1]:8080", ""},
		{"http://[2001:db8::1]:4321", "proxy-http.example:8080"},
	} {
		r, err := http.NewRequest(http.MethodGet, tc.input, nil)
		if err != nil {
			t.Fatal(err)
		}
		p, err := downloadProxy(r)
		got := ""
		if p != nil {
			got = p.Host
		}
		if err != nil || got != tc.proxy {
			t.Errorf("proxy for %s = %q, %v, want %q", tc.input, got, err, tc.proxy)
		}
	}
	t.Setenv("HTTPS_PROXY", "https://secret:password@proxy.example")
	r, _ := http.NewRequest(http.MethodGet, "https://registry.example", nil)
	if p, err := downloadProxy(r); p != nil || err == nil || !errors.Is(err, errInvalidProxy) {
		t.Fatalf("unsupported HTTPS proxy returned %v, %v", p, err)
	}
}

func TestInstallStartupAndRepair(t *testing.T) {
	state := worktreeTemp(t)
	root := filepath.Join(state, "codex")
	if err := os.MkdirAll(filepath.Join(root, ".install-debris"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".tarball-debris", ".gc-debris", "keep"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("test"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	a := tinyArchive(t, tar.Header{Name: "package/bin/codex", Typeflag: tar.TypeReg, Size: 1})
	var fetches atomic.Int32
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetches.Add(1)
		_, _ = w.Write(a)
	}))
	defer registry.Close()
	m, err := New(state, registry.URL, clock.New(), slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := m.Shutdown(ctx, false); err != nil {
			t.Error(err)
		}
	})
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || entries[0].Name() != "keep" {
		t.Fatalf("startup left wrong cache entries: %v, %v", entries, err)
	}
	const version = "1.0.0"
	i := m.install
	file, code := i.binary(t.Context(), m.ctx, version, tarballArtifact(a))
	if code != 0 {
		t.Fatalf("first install: %v", code)
	}
	identity := filepath.Join(filepath.Dir(file), "artifact.json")
	for _, repair := range []struct {
		name       string
		breakCache func() error
	}{
		{"removed binary", func() error { return os.Remove(file) }},
		{"non-executable", func() error { return os.Chmod(file, 0o600) }},
		{"symlink", func() error {
			if err := os.Remove(file); err != nil {
				return err
			}
			return os.Symlink(filepath.Join(root, "keep"), file)
		}},
		{"missing identity", func() error { return os.Remove(identity) }},
		{"broken identity", func() error { return os.WriteFile(identity, []byte("{"), 0o600) }},
	} {
		t.Run(repair.name, func(t *testing.T) {
			before := fetches.Load()
			if err := repair.breakCache(); err != nil {
				t.Fatal(err)
			}
			if got, code := i.binary(t.Context(), m.ctx, version, tarballArtifact(a)); code != 0 || got != file || !executableFile(file) || fetches.Load() != before+1 {
				t.Fatalf("cache repair returned %s, %v, requests %d", got, code, fetches.Load()-before)
			}
		})
	}
}

func TestInstallLogsCause(t *testing.T) {
	reg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer reg.Close()
	i, err := newInstaller(worktreeTemp(t), reg.URL)
	if err != nil {
		t.Fatal(err)
	}
	var log bytes.Buffer
	i.logger = slog.New(slog.NewTextHandler(&log, nil))
	if _, code := i.binary(t.Context(), t.Context(), "1.1.0", fakeArtifact()); code != downloadError {
		t.Fatalf("got %v", code)
	}
	if !strings.Contains(log.String(), "registry returned HTTP 502") {
		t.Fatalf("log did not retain the download failure cause: %s", &log)
	}
}

func TestInstallStreamingBounds(t *testing.T) {
	if maxTar != 1<<30 || maxArchive != 512<<20 {
		t.Fatal("install limits differ from the wire contract")
	}
	reg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush() // Stream the response without Content-Length.
		_, _ = io.WriteString(w, "more than eight bytes")
	}))
	defer reg.Close()
	i, err := newInstaller(worktreeTemp(t), reg.URL)
	if err != nil {
		t.Fatal(err)
	}
	var received bytes.Buffer
	if code, _ := i.download(t.Context(), fakeArtifact(), &received, 8, time.Minute); code != limit || received.Len() != 9 {
		t.Fatalf("streaming compressed cap = %v after %d bytes, want LIMIT after 9", code, received.Len())
	}
	archive := tinyArchive(t, tar.Header{Name: "package/bin/codex", Typeflag: tar.TypeReg, Size: 1})
	if code, _ := extract(t.Context(), bytes.NewReader(archive), "package/bin/codex", filepath.Join(i.root, "codex"), 1536); code != limit {
		t.Fatalf("streaming decompressed cap = %v, want LIMIT", code)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

type readFunc func([]byte) (int, error)

func (f readFunc) Read(p []byte) (int, error) { return f(p) }

func TestInstallIdleTimeoutIsRenewedByProgress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		i, err := newInstaller(worktreeTemp(t), "")
		if err != nil {
			t.Fatal(err)
		}
		i.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
			sent := 0
			body := readFunc(func(p []byte) (int, error) {
				if sent == 3 {
					return 0, io.EOF
				}
				select {
				case <-time.After(40 * time.Millisecond):
					sent++
					p[0] = 'x'
					return 1, nil
				case <-req.Context().Done():
					return 0, req.Context().Err()
				}
			})
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(body), ContentLength: -1}, nil
		})
		var output bytes.Buffer
		if code, err := i.download(t.Context(), tarballArtifact([]byte("xxx")), &output, 512<<20, 60*time.Millisecond); code != 0 || output.String() != "xxx" {
			t.Fatalf("download made progress across its idle interval: code=%v error=%v output=%q", code, err, output.String())
		}
	})
}

func TestInstallRedirectCap(t *testing.T) {
	var requests atomic.Int32
	reg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := requests.Add(1)
		if n <= 6 {
			http.Redirect(w, r, fmt.Sprintf("/hop-%d.tgz", n), http.StatusFound)
		} else {
			_, _ = io.WriteString(w, "body")
		}
	}))
	defer reg.Close()
	i, err := newInstaller(worktreeTemp(t), reg.URL)
	if err != nil {
		t.Fatal(err)
	}
	if code, err := i.download(t.Context(), tarballArtifact([]byte("body")), io.Discard, 512<<20, time.Minute); code != downloadError || requests.Load() != 6 {
		t.Fatalf("redirect bound: code=%v error=%v requests=%d", code, err, requests.Load())
	}
}
