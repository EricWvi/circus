package webapi

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func TestLibraryInFlightFileKeepsUploadActive(t *testing.T) {
	f := newLibraryFixture(t, nil, 2, nil)
	ctx := t.Context()
	now := f.now.Load()
	up := store.LibraryUpload{ID: "upl_long", UserID: libraryTestUser, Name: "folder", ExpiresAt: now + (24 * time.Hour).Milliseconds(),
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}, {Path: "y", Size: 1}}}
	libraryMust(t, f.store.CreateLibraryUpload(ctx, up, 2, now))
	f.now.Add((40 * time.Minute).Milliseconds())
	start := func(path string) (conn net.Conn, reader *bufio.Reader) {
		t.Helper()
		conn, reader = libraryRawRequest(t, f, http.MethodPut, "/v1/library/uploads/"+up.ID+"/files?path="+path,
			"Content-Length: 1\r\nExpect: 100-continue\r\n", true)
		libraryRawStatus(t, reader, http.MethodPut, http.StatusContinue, "").Body.Close()
		return conn, reader
	}
	x, reader := start("x")
	y, _ := start("y")

	// Pass even the renewed idle deadline while both requests are open.
	f.now.Add((store.LibraryUploadIdle + time.Minute).Milliseconds())
	libraryMust(t, f.library.Sweep(ctx))
	usage, err := f.store.GetStorageUsage(ctx, libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if usage.UploadBytes != 2 {
		t.Fatalf("in-flight requests lost their reservation: %v", usage)
	}
	if err := f.store.CheckLibraryFileQuota(ctx, libraryTestUser, 1, 2, f.now.Load()); !errors.Is(err, store.ErrStorageFull) {
		t.Fatalf("another file could take the live reservation: %v", err)
	}

	_, err = io.WriteString(x, "x")
	libraryMust(t, err)
	libraryRawStatus(t, reader, http.MethodPut, http.StatusNoContent, "").Body.Close()
	waitUploads := func(count int) {
		t.Helper()
		wait.For(t, func() bool {
			f.library.uploads.mu.Lock()
			defer f.library.uploads.mu.Unlock()
			return f.library.uploads.total == count
		})
	}
	waitUploads(1)
	f.now.Add((store.LibraryUploadIdle + time.Minute).Milliseconds())
	libraryMust(t, f.library.Sweep(ctx))
	usage, err = f.store.GetStorageUsage(ctx, libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if usage.UploadBytes != 2 {
		t.Fatalf("the second request lost its reservation: %v", usage)
	}

	// A disconnected request ends the activity and starts a fresh idle
	// hour. No uploaded file will have renewed it on this request.
	libraryMust(t, y.Close())
	waitUploads(0)
	f.now.Add(store.LibraryUploadIdle.Milliseconds() - 1)
	libraryMust(t, f.library.Sweep(ctx))
	usage, err = f.store.GetStorageUsage(ctx, libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if usage.UploadBytes != 2 {
		t.Fatalf("request completion did not renew the idle deadline: %v", usage)
	}
	f.now.Add(1)
	libraryMust(t, f.library.Sweep(ctx))
	usage, err = f.store.GetStorageUsage(ctx, libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if usage.UploadBytes != 0 {
		t.Fatalf("inactive upload survived its deadline: %v", usage)
	}
}
