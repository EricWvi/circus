package codextunnel

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/google/uuid"
	"golang.org/x/net/http/httpproxy"
)

const (
	DefaultRegistry = "https://registry.npmjs.org"
	RegistryEnv     = "CIRCUS_NPM_REGISTRY"
	maxArchive      = 512 << 20
	maxTar          = 1 << 30
	maxEntries      = 4096
	installLifetime = 7 * 24 * time.Hour
	openTimeout     = 30 * time.Minute
	downloadIdle    = 60 * time.Second
)

type rejectCode = circusv1.CodexTunnelOpenResult_Rejected_Code

const (
	invalid        = circusv1.CodexTunnelOpenResult_Rejected_CODE_INVALID
	unsupported    = circusv1.CodexTunnelOpenResult_Rejected_CODE_UNSUPPORTED_PLATFORM
	downloadError  = circusv1.CodexTunnelOpenResult_Rejected_CODE_DOWNLOAD_FAILED
	integrityError = circusv1.CodexTunnelOpenResult_Rejected_CODE_INTEGRITY_MISMATCH
	spawnError     = circusv1.CodexTunnelOpenResult_Rejected_CODE_SPAWN_FAILED
	limit          = circusv1.CodexTunnelOpenResult_Rejected_CODE_LIMIT
	stateLost      = circusv1.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST
	timeout        = circusv1.CodexTunnelOpenResult_Rejected_CODE_TIMEOUT
)

var (
	errInvalidProxy  = errors.New("invalid or unsupported npm download proxy")
	versionPattern   = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	componentPattern = regexp.MustCompile(`^[A-Za-z0-9@._-]+$`)
	devicePattern    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

type artifact struct {
	Platform, Package, Tarball, Integrity, Binary string
}

type manifest struct {
	version   string
	artifacts map[string]artifact
}

func validUUID(s string, version uuid.Version) bool {
	id, err := uuid.Parse(s)
	return err == nil && id.Version() == version && id.Variant() == uuid.RFC4122 && id.String() == s
}

func validVersion(s string) bool { return len(s) <= 64 && versionPattern.MatchString(s) }

func validPath(s string) bool {
	if len(s) > 512 {
		return false
	}
	for p := range strings.SplitSeq(s, "/") {
		if p == "." || p == ".." || !componentPattern.MatchString(p) {
			return false
		}
	}
	return true
}

func parseManifest(order *circusv1.OpenCodexTunnel, device string) (manifest, rejectCode) {
	o := order.GetOpen()
	m := manifest{version: o.GetVersion(), artifacts: make(map[string]artifact)}
	if !validUUID(o.GetTunnelId(), 4) || !devicePattern.MatchString(o.GetDeviceId()) || o.GetDeviceId() != device ||
		device == "local" || device == "none" || len(order.GetWorkerId()) == 0 || len(order.GetWorkerId()) > 128 ||
		!validUUID(order.GetWorkerBootId(), 7) || !validVersion(m.version) || len(o.GetArtifacts()) < 1 || len(o.GetArtifacts()) > 4 {
		return manifest{}, invalid
	}
	for _, p := range o.GetArtifacts() {
		a := artifact{p.GetPlatform(), p.GetNpmPackage(), p.GetTarballPath(), p.GetIntegrity(), p.GetBinaryPath()}
		switch a.Platform {
		case "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64":
		default:
			return manifest{}, invalid
		}
		hash, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(a.Integrity, "sha512-"))
		if _, duplicate := m.artifacts[a.Platform]; duplicate || a.Package != "@openai/codex-"+a.Platform ||
			len(a.Tarball) > 512 || !strings.HasPrefix(a.Tarball, "/") || !strings.HasSuffix(a.Tarball, ".tgz") ||
			!validPath(a.Tarball[1:]) || !validPath(a.Binary) || len(hash) != sha512.Size ||
			a.Integrity != "sha512-"+base64.StdEncoding.EncodeToString(hash) {
			return manifest{}, invalid
		}
		m.artifacts[a.Platform] = a
	}
	return m, 0
}

func platform() string {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	return runtime.GOOS + "-" + arch
}

type installation struct {
	artifact artifact
	done     chan struct{}
	code     rejectCode
}

type installer struct {
	mu       sync.Mutex // cache mutations and installs in flight
	useMu    sync.Mutex // only the in-memory use counts
	logger   *slog.Logger
	root     string
	registry *url.URL
	client   *http.Client
	active   map[string]*installation
	users    map[string]int
	wg       sync.WaitGroup
}

func newInstaller(root, registry string) (*installer, error) {
	if registry == "" {
		registry = DefaultRegistry
	}
	base, err := url.Parse(strings.TrimRight(registry, "/"))
	if err != nil || base.Hostname() == "" || (base.Scheme != "http" && base.Scheme != "https") ||
		base.User != nil || base.ForceQuery || base.RawQuery != "" || strings.Contains(registry, "#") {
		return nil, errors.New("invalid npm registry URL")
	}
	base.Path = strings.TrimRight(base.Path, "/")
	base.RawPath = strings.TrimRight(base.RawPath, "/")
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = downloadProxy
	transport.DisableCompression = true
	transport.ResponseHeaderTimeout = downloadIdle
	i := &installer{root: root, registry: base, logger: slog.Default(), active: make(map[string]*installation), users: make(map[string]int)}
	i.client = &http.Client{
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 5 || req.URL.User != nil || !sameOrigin(base, req.URL) {
				return errors.New("registry redirect refused")
			}
			return nil
		},
	}
	return i, nil
}

func effectivePort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if u.Scheme == "https" {
		return "443"
	}
	return "80"
}

func sameOrigin(a, b *url.URL) bool {
	return a.Scheme == b.Scheme && strings.EqualFold(a.Hostname(), b.Hostname()) && effectivePort(a) == effectivePort(b)
}

func firstEnv(primary, fallback string) string {
	if value := os.Getenv(primary); value != "" {
		return value
	}
	return os.Getenv(fallback)
}

func downloadProxy(req *http.Request) (*url.URL, error) {
	cfg := httpproxy.Config{
		HTTPProxy:  firstEnv("HTTP_PROXY", "http_proxy"),
		HTTPSProxy: firstEnv("HTTPS_PROXY", "https_proxy"),
		NoProxy:    firstEnv("NO_PROXY", "no_proxy"),
	}
	raw := cfg.HTTPProxy
	if req.URL.Scheme == "https" {
		raw = cfg.HTTPSProxy
	}
	if raw == "" {
		return nil, nil
	}
	// Use Go's host, port, IP and CIDR matching, independent of whether the
	// selected proxy URL parses. Excluded targets need no proxy configuration.
	cfg.HTTPProxy, cfg.HTTPSProxy = "http://proxy.invalid", "http://proxy.invalid"
	host := strings.ToLower(req.URL.Hostname())
	target := *req.URL
	target.Host = net.JoinHostPort(host, effectivePort(req.URL))
	if p, _ := cfg.ProxyFunc()(&target); p == nil {
		return nil, nil
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	proxy, err := url.Parse(raw)
	if err != nil || proxy.Scheme != "http" || proxy.Hostname() == "" {
		return nil, errInvalidProxy
	}
	return proxy, nil
}

func (i *installer) keep(version string) {
	i.useMu.Lock()
	defer i.useMu.Unlock()
	i.users[version]++
}

func (i *installer) release(version string) {
	// Keep the version marked in use until its new last-use time is visible.
	i.touch(version)
	i.useMu.Lock()
	defer i.useMu.Unlock()
	i.users[version]--
	if i.users[version] == 0 {
		delete(i.users, version)
	}
}

func (i *installer) inUse(version string) bool {
	i.useMu.Lock()
	defer i.useMu.Unlock()
	return i.users[version] != 0
}

func (i *installer) touch(version string) {
	now := time.Now()
	_ = os.Chtimes(filepath.Join(i.root, version), now, now)
}

// prepare runs under the daemon's instance lock before it accepts opens.
func (i *installer) prepare() error {
	i.mu.Lock()
	defer i.mu.Unlock()
	entries, err := os.ReadDir(i.root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read Codex cache: %w", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".tarball-") || strings.HasPrefix(name, ".install-") || strings.HasPrefix(name, ".gc-") {
			if err := os.RemoveAll(filepath.Join(i.root, name)); err != nil {
				return fmt.Errorf("remove stale Codex install: %w", err)
			}
		}
	}
	return nil
}

func (i *installer) collect(now time.Time) {
	entries, err := os.ReadDir(i.root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		i.logger.Warn("could not scan Codex cache", "error", err)
	}
	for _, e := range entries {
		if !e.IsDir() || !validVersion(e.Name()) {
			continue
		}
		path, err := i.markExpired(e.Name(), now)
		if err == nil && path != "" {
			err = os.RemoveAll(path)
		}
		if err != nil {
			i.logger.Warn("could not collect Codex cache version", "version", e.Name(), "error", err)
		}
	}
}

func (i *installer) markExpired(version string, now time.Time) (string, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.active[version] != nil {
		return "", nil
	}
	if i.inUse(version) {
		i.touch(version)
		return "", nil
	}
	info, err := os.Lstat(filepath.Join(i.root, version))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if now.Sub(info.ModTime()) < installLifetime || i.inUse(version) {
		return "", nil
	}
	// A later Open can reserve the version while this rename runs. Its
	// installer waits on mu and will see only the new namespace.
	return i.quarantine(version)
}

func (i *installer) quarantine(version string) (string, error) {
	path := filepath.Join(i.root, ".gc-"+uuid.NewString())
	if err := os.Rename(filepath.Join(i.root, version), path); err != nil {
		return "", err
	}
	return path, nil
}

func (i *installer) binary(ctx, lifetime context.Context, version string, a artifact) (string, rejectCode) {
	i.mu.Lock()
	binary := filepath.Join(i.root, version, "codex")
	flight, code := i.installLocked(lifetime, version, a)
	i.mu.Unlock()
	if flight == nil {
		return binary, code
	}
	select {
	case <-flight.done:
		return binary, flight.code
	case <-ctx.Done():
		return "", timeout
	}
}

func (i *installer) installLocked(lifetime context.Context, version string, a artifact) (*installation, rejectCode) {
	if f := i.active[version]; f != nil {
		if f.artifact != a {
			return nil, invalid
		}
		return f, 0
	}
	dir := filepath.Join(i.root, version)
	found, err := os.Lstat(dir)
	var stale string
	if err == nil {
		cached, valid := readArtifact(dir, found)
		if valid && cached != a {
			return nil, invalid
		}
		if valid && executableFile(filepath.Join(dir, "codex")) {
			i.touch(version)
			return nil, 0
		}
		if len(i.active) >= 2 {
			return nil, limit
		}
		stale, err = i.quarantine(version)
	} else if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if err != nil {
		i.logger.Warn("could not inspect or replace Codex cache", "version", version, "error", err)
		return nil, downloadError
	}
	if len(i.active) >= 2 {
		return nil, limit
	}

	f := &installation{artifact: a, done: make(chan struct{})}
	i.active[version] = f
	i.wg.Go(func() {
		ctx, cancel := context.WithTimeout(lifetime, openTimeout)
		defer cancel()
		if stale != "" {
			if err := os.RemoveAll(stale); err != nil {
				i.logger.Warn("could not remove damaged Codex cache", "version", version, "error", err)
			}
		}
		code, err := i.install(ctx, version, a)
		if err != nil {
			i.logger.Warn("could not install Codex executor", "version", version, "code", code, "error", err)
		}
		i.mu.Lock()
		defer i.mu.Unlock()
		f.code = code
		delete(i.active, version)
		close(f.done)
	})
	return f, 0
}

func readArtifact(dir string, info os.FileInfo) (artifact, bool) {
	var a artifact
	if !info.IsDir() {
		return a, false
	}
	path := filepath.Join(dir, "artifact.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 4<<10 {
		return a, false
	}
	saved, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(saved, &a) != nil {
		return a, false
	}
	return a, a.Platform != "" && a.Package != "" && a.Tarball != "" && a.Integrity != "" && a.Binary != ""
}

func executableFile(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}

func (i *installer) install(ctx context.Context, version string, a artifact) (rejectCode, error) {
	if err := os.MkdirAll(i.root, 0o700); err != nil {
		return downloadError, err
	}
	stage, err := os.MkdirTemp(i.root, ".install-")
	if err != nil {
		return downloadError, err
	}
	defer os.RemoveAll(stage)
	archive, err := os.CreateTemp(i.root, ".tarball-")
	if err != nil {
		return downloadError, err
	}
	defer os.Remove(archive.Name())
	defer archive.Close()
	if code, err := i.download(ctx, a, archive, maxArchive, downloadIdle); err != nil {
		return code, fmt.Errorf("download tarball: %w", err)
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return downloadError, err
	}
	if code, err := extract(ctx, archive, "package/"+a.Binary, filepath.Join(stage, "codex"), maxTar); err != nil {
		return code, fmt.Errorf("extract tarball: %w", err)
	}
	if ctx.Err() != nil {
		return timeout, ctx.Err()
	}
	identity, _ := json.Marshal(a)
	if err := os.WriteFile(filepath.Join(stage, "artifact.json"), identity, 0o600); err != nil {
		return downloadError, err
	}
	if err := os.Rename(stage, filepath.Join(i.root, version)); err != nil {
		return downloadError, err
	}
	i.touch(version)
	return 0, nil
}

func (i *installer) download(ctx context.Context, a artifact, archive io.Writer, maxBytes int64, idleFor time.Duration) (rejectCode, error) {
	u := *i.registry
	u.Path += a.Tarball
	u.RawPath = i.registry.EscapedPath() + a.Tarball
	requestCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, err := http.NewRequestWithContext(requestCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return downloadError, err
	}
	idle := time.AfterFunc(idleFor, cancel)
	defer idle.Stop()
	client := *i.client
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		idle.Reset(idleFor)
		return i.client.CheckRedirect(next, via)
	}
	res, err := client.Do(req)
	if err != nil {
		return downloadFailure(ctx, requestCtx, err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return downloadError, fmt.Errorf("registry returned HTTP %d", res.StatusCode)
	}
	if res.ContentLength > maxBytes {
		return limit, fmt.Errorf("compressed tarball exceeds %d bytes", maxBytes)
	}
	idle.Reset(idleFor)
	hash := sha512.New()
	n, err := io.Copy(io.MultiWriter(archive, hash), io.LimitReader(progressReader{res.Body, idle, idleFor}, maxBytes+1))
	if n > maxBytes {
		return limit, fmt.Errorf("compressed tarball exceeds %d bytes", maxBytes)
	}
	if err != nil {
		return downloadFailure(ctx, requestCtx, err)
	}
	if ctx.Err() != nil {
		return timeout, ctx.Err()
	}
	if a.Integrity != "sha512-"+base64.StdEncoding.EncodeToString(hash.Sum(nil)) {
		return integrityError, errors.New("tarball SHA-512 does not match the manifest")
	}
	return 0, nil
}

func downloadFailure(ctx, requestCtx context.Context, err error) (rejectCode, error) {
	if ctx.Err() != nil {
		return timeout, ctx.Err()
	}
	if requestCtx.Err() != nil {
		return downloadError, errors.New("registry download idle timeout")
	}
	// The outer URL error can contain a redirect URL supplied by the
	// registry. The transport cause identifies DNS, TLS, and proxy errors.
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		err = urlErr.Err
	}
	return downloadError, err
}

type progressReader struct {
	r       io.Reader
	idle    *time.Timer
	idleFor time.Duration
}

func (r progressReader) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if n > 0 {
		r.idle.Reset(r.idleFor)
	}
	return n, err
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func extract(ctx context.Context, source io.Reader, name, path string, maxBytes int64) (rejectCode, error) {
	gz, err := gzip.NewReader(contextReader{ctx, source})
	if err != nil {
		return downloadError, err
	}
	defer gz.Close()
	bounded := &io.LimitedReader{R: gz, N: maxBytes + 1}
	code, err := extractTar(tar.NewReader(tarRecords{bounded}), name, path)
	if err == nil {
		// Read padding and verify the gzip trailer. Only tar record padding
		// may follow the end-of-archive blocks.
		buf := make([]byte, 32<<10)
		for {
			n, readErr := bounded.Read(buf)
			if len(bytes.Trim(buf[:n], "\x00")) != 0 {
				err = errors.New("unexpected data after tar end records")
			} else if readErr != nil && readErr != io.EOF {
				err = readErr
			}
			if err != nil || readErr == io.EOF {
				break
			}
		}
	}
	if bounded.N == 0 {
		return limit, fmt.Errorf("decompressed tarball exceeds %d bytes", maxBytes)
	}
	if ctx.Err() != nil {
		return timeout, ctx.Err()
	}
	if err != nil && code == 0 {
		code = downloadError
	}
	return code, err
}

// The tar reader accepts physical EOF in place of either end record. Treat
// that EOF as truncation while parsing. A complete pair of zero records
// still produces the tar reader's own logical EOF.
type tarRecords struct{ io.Reader }

func (r tarRecords) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

func extractTar(r *tar.Reader, name, path string) (rejectCode, error) {
	found := false
	for count := 0; ; count++ {
		h, err := r.Next()
		if err == io.EOF {
			if found {
				return 0, nil
			}
			return downloadError, errors.New("archive has no manifest executable")
		}
		if err != nil {
			return downloadError, err
		}
		if count >= maxEntries || h.Size > maxTar {
			return limit, errors.New("archive entry count or size exceeded")
		}
		if h.Name != name {
			continue
		}
		if found || h.Typeflag != tar.TypeReg {
			return downloadError, errors.New("archive executable was duplicated or is not a regular file")
		}
		found = true
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o700)
		if err != nil {
			return downloadError, err
		}
		_, copyErr := io.Copy(f, r)
		if err := errors.Join(copyErr, f.Close()); err != nil {
			return downloadError, err
		}
	}
}
