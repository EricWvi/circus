package objstore

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/johannesboyne/gofakes3"
	"github.com/johannesboyne/gofakes3/backend/s3mem"
)

func testS3Settings(t *testing.T, endpoint string) S3Config {
	t.Helper()
	file := filepath.Join(t.TempDir(), "credentials.json")
	if err := os.WriteFile(file, []byte(`{"access_key_id":"test","secret_access_key":"secret"}`), 0600); err != nil {
		t.Fatal(err)
	}
	return S3Config{Endpoint: endpoint, Bucket: "test-library", Region: "us-east-1", PathStyle: true, CredentialsFile: file}
}

func TestS3CredentialsMustBePrivate(t *testing.T) {
	cfg := testS3Settings(t, "http://127.0.0.1:1")
	if err := os.Chmod(cfg.CredentialsFile, 0640); err != nil {
		t.Fatal(err)
	}
	s, err := OpenS3(t.Context(), cfg)
	if err == nil {
		s.Close()
		t.Fatal("accepted group-readable S3 credentials")
	}
}

func TestS3OfflineStartupAndRecovery(t *testing.T) {
	fake := s3mem.New()
	if err := fake.CreateBucket("test-library"); err != nil {
		t.Fatal(err)
	}
	handler := gofakes3.New(fake).Server()
	var offline atomic.Bool
	offline.Store(true)
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if offline.Load() {
			http.Error(w, "offline", http.StatusServiceUnavailable)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	defer endpoint.Close()
	s, err := OpenS3(t.Context(), testS3Settings(t, endpoint.URL))
	if err != nil {
		t.Fatalf("offline endpoint prevented construction: %v", err)
	}
	defer s.Close()
	if err := s.Check(t.Context()); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("offline bucket check = %v", err)
	}
	offline.Store(false)
	if err := s.Check(t.Context()); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("outage backoff did not cache failure: %v", err)
	}
	s.probeAt = time.Time{}
	if err := s.Check(t.Context()); err != nil {
		t.Fatalf("recovered bucket check = %v", err)
	}
}

func TestS3StalledMultipartAborts(t *testing.T) {
	fake := s3mem.New()
	if err := fake.CreateBucket("test-library"); err != nil {
		t.Fatal(err)
	}
	handler := gofakes3.New(fake).Server()
	part, aborted, release := make(chan struct{}, 1), make(chan struct{}, 1), make(chan struct{})
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("partNumber") {
			part <- struct{}{}
			<-release
			return
		}
		handler.ServeHTTP(w, r)
		if r.Method == http.MethodDelete && r.URL.Query().Has("uploadId") {
			aborted <- struct{}{}
		}
	}))
	defer endpoint.Close()
	defer close(release)
	s, err := openS3(testS3Settings(t, endpoint.URL), 250*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	body := bytes.NewReader(make([]byte, s3PartSize+1))
	err = s.Put(wait.Ctx(t), Key("user", strings.Repeat("a", 64)), body, body.Size())
	if !errors.Is(err, errS3Stalled) {
		t.Fatalf("stalled multipart upload = %v", err)
	}
	wait.Recv(t, part)
	wait.Recv(t, aborted)
}

func TestS3StalledDownload(t *testing.T) {
	release := make(chan struct{})
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "2")
		w.Header().Set("ETag", `"tag"`)
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		_, _ = w.Write([]byte("x"))
		w.(http.Flusher).Flush()
		<-release
	}))
	defer endpoint.Close()
	defer close(release)
	s, err := openS3(testS3Settings(t, endpoint.URL), 200*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	reader, err := s.Get(wait.Ctx(t), Key("user", strings.Repeat("a", 64)))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	data, err := io.ReadAll(reader)
	if string(data) != "x" || !errors.Is(err, errS3Stalled) {
		t.Fatalf("stalled download = %q, %v", data, err)
	}
}

func TestS3ProbeSurvivesCallerCancellation(t *testing.T) {
	fake := s3mem.New()
	if err := fake.CreateBucket("test-library"); err != nil {
		t.Fatal(err)
	}
	probeStarted, allowReply := make(chan struct{}), make(chan struct{})
	handler := gofakes3.New(fake).Server()
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(probeStarted)
			<-allowReply
		}
		handler.ServeHTTP(w, r)
	}))
	defer endpoint.Close()
	defer func() {
		select {
		case <-allowReply:
		default:
			close(allowReply)
		}
	}()
	s, err := OpenS3(t.Context(), testS3Settings(t, endpoint.URL))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- s.Check(ctx) }()
	wait.Recv(t, probeStarted)
	cancel()
	select {
	case err := <-result:
		t.Fatalf("canceling the caller stopped the shared probe: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(allowReply)
	if err := wait.Recv(t, result); err != nil {
		t.Fatalf("healthy probe = %v", err)
	}
	if err := s.Check(t.Context()); err != nil || calls.Load() != 1 {
		t.Fatalf("next user did not get the healthy cached result: %v, %d probes", err, calls.Load())
	}
}

func TestS3PutRetriesTransientErrors(t *testing.T) {
	for _, multipart := range []bool{false, true} {
		name := "single"
		if multipart {
			name = "multipart"
		}
		t.Run(name, func(t *testing.T) {
			fake := s3mem.New()
			if err := fake.CreateBucket("test-library"); err != nil {
				t.Fatal(err)
			}
			handler := gofakes3.New(fake).Server()
			size := 512
			if multipart {
				size = s3PartSize + 1
			}
			pattern := []byte("circus-object\n")
			data := bytes.Repeat(pattern, (size+len(pattern)-1)/len(pattern))[:size]
			var attempts, aborts atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				q := r.URL.Query()
				if r.Method == http.MethodDelete && q.Has("uploadId") {
					aborts.Add(1)
				}
				testPut := r.Method == http.MethodPut &&
					(!multipart || q.Get("partNumber") == "1")
				if testPut {
					n := attempts.Add(1)
					if n < 3 {
						expected := data[:min(len(data), s3PartSize)]
						body, err := io.ReadAll(r.Body)
						if err != nil || !bytes.Equal(body, expected) {
							t.Errorf("attempt %d sent %d bytes, want %d identical bytes, err=%v", n, len(body), len(expected), err)
						}
						if n == 1 {
							http.Error(w, "temporary outage", http.StatusServiceUnavailable)
						} else if multipart {
							http.Error(w, "temporary timeout", http.StatusRequestTimeout)
						} else {
							conn, _, err := http.NewResponseController(w).Hijack()
							if err != nil {
								t.Error(err)
								return
							}
							conn.Close()
						}
						return
					}
				}
				handler.ServeHTTP(w, r)
			}))
			defer endpoint.Close()
			s, err := OpenS3(t.Context(), testS3Settings(t, endpoint.URL))
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			key := Key("user", strings.Repeat("a", 64))
			if err := s.Put(wait.Ctx(t), key, struct{ io.Reader }{bytes.NewReader(data)}, int64(size)); err != nil {
				t.Fatalf("transient PUT failure was not retried: %v", err)
			}
			body, err := s.Get(wait.Ctx(t), key)
			if err != nil {
				t.Fatal(err)
			}
			defer body.Close()
			got, err := io.ReadAll(body)
			if err != nil || !bytes.Equal(got, data) || attempts.Load() != 3 || aborts.Load() != 0 {
				t.Fatalf("published %d bytes, err=%v, attempts=%d, aborts=%d", len(got), err, attempts.Load(), aborts.Load())
			}
		})
	}
}
