package objstore

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"
)

const s3Stall = time.Minute

var errS3Stalled = errors.New("S3 transfer stalled")

type s3TransferCancel struct{}

// A timeout cancels the outer SDK transfer too, so it cannot retry the
// stalled request. The SDK still aborts multipart using a detached context.
func s3Transfer(ctx context.Context) (context.Context, context.CancelCauseFunc) {
	ctx, cancel := context.WithCancelCause(ctx)
	return context.WithValue(ctx, s3TransferCancel{}, cancel), cancel
}

type s3ProgressTransport struct {
	next  http.RoundTripper
	stall time.Duration
}

func (t *s3ProgressTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithCancelCause(req.Context())
	timeout := t.stall
	if req.Method == http.MethodDelete && req.URL.Query().Has("uploadId") {
		timeout = min(timeout, 5*time.Second)
	}
	progress := &s3Progress{timeout: timeout}
	progress.timer = time.AfterFunc(timeout, func() {
		progress.mu.Lock()
		defer progress.mu.Unlock()
		if progress.deadline.IsZero() {
			return
		}
		if remaining := time.Until(progress.deadline); remaining > 0 {
			progress.timer.Reset(remaining)
			return
		}
		if stop, ok := ctx.Value(s3TransferCancel{}).(context.CancelCauseFunc); ok {
			stop(errS3Stalled)
		}
		cancel(errS3Stalled)
	})
	progress.arm()
	r := req.Clone(ctx)
	if r.Body != nil && r.Body != http.NoBody {
		r.Body = &s3RequestBody{ReadCloser: r.Body, progress: progress}
	}
	resp, err := t.next.RoundTrip(r)
	progress.pause()
	if err != nil {
		cancel(nil)
		return nil, err
	}
	resp.Body = &s3ResponseBody{ReadCloser: resp.Body, progress: progress, cancel: cancel}
	return resp, nil
}

// The timer is armed during the request and each blocking response read.
// It is paused while the caller is processing bytes or writing to a browser.
type s3Progress struct {
	mu       sync.Mutex
	timer    *time.Timer
	deadline time.Time
	timeout  time.Duration
}

func (p *s3Progress) arm() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.deadline = time.Now().Add(p.timeout)
	p.timer.Reset(p.timeout)
}

func (p *s3Progress) advance() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.deadline.IsZero() {
		p.deadline = time.Now().Add(p.timeout)
		p.timer.Reset(p.timeout)
	}
}

func (p *s3Progress) pause() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.deadline = time.Time{}
	p.timer.Stop()
}

type s3RequestBody struct {
	io.ReadCloser
	progress *s3Progress
}

func (b *s3RequestBody) Read(data []byte) (int, error) {
	n, err := b.ReadCloser.Read(data)
	if n > 0 {
		b.progress.advance()
	}
	return n, err
}

type s3ResponseBody struct {
	io.ReadCloser
	progress *s3Progress
	cancel   context.CancelCauseFunc
}

func (b *s3ResponseBody) Read(data []byte) (int, error) {
	b.progress.arm()
	defer b.progress.pause()
	return b.ReadCloser.Read(data)
}

func (b *s3ResponseBody) Close() error {
	b.progress.pause()
	b.cancel(nil)
	return b.ReadCloser.Close()
}
