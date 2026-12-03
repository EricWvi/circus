// Package objstore streams opaque Library objects to durable local or S3 storage.
package objstore

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
)

var (
	ErrNotFound    = errors.New("object not found")
	ErrUnavailable = errors.New("object storage unavailable")
)

// DefaultDiskReserveBytes is the minimum free space left by upload admission.
const DefaultDiskReserveBytes = 1 << 30

// Store publishes a Put only after the complete payload is available. Get
// opens a reader the caller must close. Delete is idempotent. List visits
// complete object keys matching prefix, stopping at the first error.
type Store interface {
	Put(ctx context.Context, key string, body io.Reader, size int64) error
	Get(ctx context.Context, key string) (io.ReadCloser, error)
	Delete(ctx context.Context, key string) error
	List(ctx context.Context, prefix string, visit func(string) error) error
}

// Key is the common on-disk and S3 layout for a user's original-content hash.
func Key(userID, hash string) string { return "objects/" + userID + "/" + hash[:2] + "/" + hash[2:] }

func validKey(key string) bool {
	parts := strings.Split(key, "/")
	if len(parts) != 4 || parts[0] != "objects" || !validSegment(parts[1]) ||
		len(parts[2]) != 2 || len(parts[3]) != 62 {
		return false
	}
	hash := parts[2] + parts[3]
	_, err := hex.DecodeString(hash)
	return err == nil && hash == strings.ToLower(hash)
}

func validSegment(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.ContainsAny(s, "/\\\x00:")
}

// Config selects the persistent backend. Relative paths are relative to the
// server's working directory, like the database path.
type Config struct {
	DiskReserveBytes int64     `yaml:"disk_reserve_bytes"`
	Backend          string    `yaml:"backend"`
	LocalDir         string    `yaml:"local_dir"`
	S3               *S3Config `yaml:"s3"`
}

// Open validates configuration and opens the backend. A nil close function
// is never returned on success.
func (c Config) Open(ctx context.Context, dbPath string) (Store, func() error, error) {
	if c.DiskReserveBytes < 0 {
		return nil, nil, errors.New("storage.disk_reserve_bytes must not be negative")
	}
	switch c.Backend {
	case "", "local":
		if c.S3 != nil {
			return nil, nil, errors.New("storage.s3 requires the s3 backend")
		}
		dir := c.LocalDir
		if dir == "" {
			dir = filepath.Join(filepath.Dir(dbPath), "library")
		}
		local, err := OpenLocal(dir)
		if err != nil {
			return nil, nil, err
		}
		return local, local.Close, nil
	case "s3":
		if c.S3 == nil || c.LocalDir != "" {
			return nil, nil, errors.New("storage.s3 is required and storage.local_dir must be empty")
		}
		s3, err := OpenS3(ctx, *c.S3)
		if err != nil {
			return nil, nil, err
		}
		return s3, s3.Close, nil
	default:
		return nil, nil, fmt.Errorf("unknown storage backend %q", c.Backend)
	}
}

// Spool is a seekable temporary object file with storage admission.
type Spool interface {
	io.ReadWriteSeeker
	io.Closer
}
