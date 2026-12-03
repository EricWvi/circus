package webapi

import (
	"io"
	"math"
	"os"
	"sync"

	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/sys/unix"
)

// The stored form can exceed the original by a few bytes per zstd block.
// Allow room for that framing and for filesystem block rounding.
const librarySpoolOverhead = 128 << 10

type libraryDisk struct {
	mu          sync.Mutex
	outstanding int64 // admitted bytes not yet written
	reserve     int64
	path        string
	free        func(string) (int64, error)
}

func (d *libraryDisk) admit(size int64) (*libraryDiskReservation, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	free, err := d.free(d.path)
	if err != nil {
		return nil, err
	}
	size += librarySpoolOverhead
	if free < d.reserve || free-d.reserve < d.outstanding+size {
		return nil, store.ErrDiskFull
	}
	d.outstanding += size
	return &libraryDiskReservation{disk: d, remaining: size}, nil
}

type libraryDiskReservation struct {
	disk      *libraryDisk
	remaining int64
	dest      io.Writer
}

func (r *libraryDiskReservation) Write(p []byte) (int, error) {
	if int64(len(p)) > r.remaining {
		return 0, store.ErrDiskFull
	}
	n, err := r.dest.Write(p)
	r.release(int64(n))
	return n, err
}

func (r *libraryDiskReservation) release(n int64) {
	r.disk.mu.Lock()
	defer r.disk.mu.Unlock()
	r.remaining -= n
	r.disk.outstanding -= n
}

func libraryDiskFree(path string) (int64, error) {
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		return 0, err
	}
	blocks, size := uint64(stat.Bavail), uint64(stat.Bsize)
	if size == 0 {
		return 0, store.ErrDiskFull
	}
	if blocks > math.MaxInt64/size {
		return math.MaxInt64, nil
	}
	return int64(blocks * size), nil
}

func newLibraryDisk(cfg LibraryConfig) libraryDisk {
	path := cfg.SpoolDir
	if local, ok := cfg.Objects.(*objstore.Local); ok {
		path = local.StagingDir()
	}
	if path == "" {
		path = os.TempDir()
	}
	reserve := cfg.DiskReserveBytes
	if reserve == 0 {
		reserve = objstore.DefaultDiskReserveBytes
	}
	return libraryDisk{path: path, reserve: reserve, free: libraryDiskFree}
}
