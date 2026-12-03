package objstore

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestLocalPublishesCompleteObjects(t *testing.T) {
	ctx := t.Context()
	local, err := OpenLocal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	key := Key("user", strings.Repeat("a", 64))
	if err := local.Put(ctx, key, strings.NewReader("old"), 3); err != nil {
		t.Fatal(err)
	}

	part, resume := make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-resume:
		default:
			close(resume)
		}
	}()
	done := make(chan error, 1)
	go func() { done <- local.Put(ctx, key, &blockingReader{part: part, resume: resume, ctx: ctx}, 4) }()
	<-part
	wantLocalBody(t, local, key, "old")
	close(resume)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	wantLocalBody(t, local, key, "new!")
	if err := local.Put(ctx, key, strings.NewReader("x"), 2); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("short put error = %v", err)
	}
	wantLocalBody(t, local, key, "new!")
	if err := local.Put(ctx, Key("other", strings.Repeat("a", 64)), strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	var listed []string
	err = local.List(ctx, "objects/user/a", func(key string) error {
		listed = append(listed, key)
		return nil
	})
	if err != nil || !slices.Equal(listed, []string{key}) {
		t.Fatalf("prefix list = %v, %v", listed, err)
	}
	if err := local.Delete(ctx, key); err != nil {
		t.Fatal(err)
	}
	if err := local.Delete(ctx, key); err != nil {
		t.Fatal(err)
	}
	if _, err := local.Get(ctx, key); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted object: %v", err)
	}
}

type blockingReader struct {
	ctx    context.Context
	part   chan struct{}
	resume chan struct{}
	step   int
}

func (r *blockingReader) Read(b []byte) (int, error) {
	r.step++
	switch r.step {
	case 1:
		return copy(b, "ne"), nil
	case 2:
		close(r.part)
		select {
		case <-r.resume:
			return copy(b, "w!"), io.EOF
		case <-r.ctx.Done():
			return 0, r.ctx.Err()
		}
	default:
		return 0, io.EOF
	}
}

func wantLocalBody(t *testing.T, local *Local, key, want string) {
	t.Helper()
	r, err := local.Get(t.Context(), key)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	body, err := io.ReadAll(r)
	if err != nil || string(body) != want {
		t.Fatalf("object = %q, %v, want %q", body, err, want)
	}
}

func TestLocalConfinesSymlinks(t *testing.T) {
	dir, outside := t.TempDir(), t.TempDir()
	local, err := OpenLocal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	if err := os.Mkdir(filepath.Join(outside, "aa"), 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(outside, "aa", strings.Repeat("a", 62))
	if err := os.WriteFile(file, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "objects", "user")); err != nil {
		t.Fatal(err)
	}
	key := Key("user", strings.Repeat("a", 64))
	if got, err := local.Get(t.Context(), key); err == nil {
		got.Close()
		t.Fatal("Get followed an escaping symlink")
	}
	if err := local.Put(t.Context(), key, strings.NewReader("x"), 1); err == nil {
		t.Fatal("Put followed an escaping symlink")
	}
	if err := local.Delete(t.Context(), key); err == nil {
		t.Fatal("Delete followed an escaping symlink")
	}
	_ = local.List(t.Context(), "objects/user/aa/", func(key string) error {
		t.Errorf("List returned a key through an escaping symlink: %s", key)
		return nil
	})
	body, err := os.ReadFile(file)
	if err != nil || string(body) != "outside" {
		t.Fatalf("outside file = %q, %v", body, err)
	}
}
