package objstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/minio/minio-go/v7/pkg/s3utils"
)

const (
	s3PartSize       = 8 << 20
	s3UploadAttempts = 3
)

// S3Config points to an existing bucket and a separate JSON credentials file.
type S3Config struct {
	Endpoint        string `yaml:"endpoint"`
	Bucket          string `yaml:"bucket"`
	Region          string `yaml:"region"`
	Prefix          string `yaml:"prefix"`
	PathStyle       bool   `yaml:"path_style"`
	CredentialsFile string `yaml:"credentials_file"`
}

// S3 uses multipart completion as the publication point for large objects.
type S3 struct {
	client *minio.Client
	upload *minio.Client
	core   minio.Core
	bucket string
	prefix string
	close  func()

	probeMu  sync.Mutex
	probeAt  time.Time
	probing  bool
	probeErr error
}

func OpenS3(ctx context.Context, cfg S3Config) (*S3, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return openS3(cfg, s3Stall)
}

func openS3(cfg S3Config, stall time.Duration) (*S3, error) {
	u, err := url.Parse(cfg.Endpoint)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") ||
		u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return nil, errors.New("storage.s3.endpoint must be an HTTP or HTTPS origin")
	}
	if err := s3utils.CheckValidBucketNameStrict(cfg.Bucket); err != nil {
		return nil, fmt.Errorf("storage.s3.bucket: %w", err)
	}
	prefix := strings.TrimSuffix(cfg.Prefix, "/")
	if prefix != "" {
		for part := range strings.SplitSeq(prefix, "/") {
			if !validSegment(part) {
				return nil, errors.New("invalid storage.s3.prefix")
			}
		}
		prefix += "/"
	}
	key, secret, err := loadCredentials(cfg.CredentialsFile)
	if err != nil {
		return nil, err
	}
	lookup := minio.BucketLookupAuto
	if cfg.PathStyle {
		lookup = minio.BucketLookupPath
	}
	transport, err := minio.DefaultTransport(u.Scheme == "https")
	if err != nil {
		return nil, err
	}
	opts := minio.Options{
		Creds: credentials.NewStaticV4(key, secret, ""), Secure: u.Scheme == "https",
		Region: cfg.Region, BucketLookup: lookup, MaxRetries: 1,
		Transport: &s3ProgressTransport{next: transport, stall: stall},
	}
	client, err := minio.New(u.Host, &opts)
	if err != nil {
		return nil, err
	}
	opts.MaxRetries = s3UploadAttempts
	upload, err := minio.New(u.Host, &opts)
	if err != nil {
		return nil, err
	}
	return &S3{client: client, upload: upload, core: minio.Core{Client: client}, bucket: cfg.Bucket, prefix: prefix,
		close: transport.CloseIdleConnections, probeErr: ErrUnavailable}, nil
}

// Check probes bucket availability without requiring a reachable server at
// construction. A short cache and one in-flight probe bound outage traffic.
func (s *S3) Check(_ context.Context) error {
	s.probeMu.Lock()
	if time.Now().Before(s.probeAt) {
		err := s.probeErr
		s.probeMu.Unlock()
		return err
	}
	if s.probing {
		err := s.probeErr
		s.probeMu.Unlock()
		return err
	}
	s.probing = true
	s.probeMu.Unlock()

	// A shared result must not inherit a caller's cancellation or deadline.
	probe, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	exists, err := s.client.BucketExists(probe, s.bucket)
	if err == nil && !exists {
		err = errors.New("S3 bucket does not exist")
	}
	if err != nil {
		err = errors.Join(ErrUnavailable, err)
	}
	s.probeMu.Lock()
	s.probeAt = time.Now().Add(5 * time.Second)
	s.probeErr = err
	s.probing = false
	s.probeMu.Unlock()
	return err
}

func loadCredentials(name string) (string, string, error) {
	if name == "" {
		return "", "", errors.New("storage.s3.credentials_file is required")
	}
	f, err := os.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", "", fmt.Errorf("open S3 credentials file: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", "", fmt.Errorf("stat S3 credentials file: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return "", "", errors.New("S3 credentials file must be a private regular file (0600 or stricter)")
	}
	const maxBytes = 4096
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", "", fmt.Errorf("read S3 credentials file: %w", err)
	}
	var creds struct {
		Key    string `json:"access_key_id"`
		Secret string `json:"secret_access_key"`
	}
	if len(raw) > maxBytes || json.Unmarshal(raw, &creds) != nil || strings.TrimSpace(creds.Key) == "" || strings.TrimSpace(creds.Secret) == "" {
		return "", "", errors.New("S3 credentials file must contain access_key_id and secret_access_key")
	}
	return creds.Key, creds.Secret, nil
}

func (s *S3) Close() error {
	s.close()
	return nil
}

func (s *S3) Put(ctx context.Context, key string, body io.Reader, size int64) error {
	if !validKey(key) || size < 0 {
		return errors.New("invalid object key or size")
	}
	ctx, cancel := s3Transfer(ctx)
	defer cancel(nil)
	// Hide ReaderAt for multipart to use the SDK's sequential, one-part
	// buffer. Each part is replayable. For a single PUT, give the SDK a
	// seekable body so it can retry without replaying from a drained reader.
	var source io.Reader = struct{ io.Reader }{body}
	if size <= s3PartSize {
		if r, ok := body.(interface {
			io.ReadSeeker
			io.ReaderAt
		}); ok {
			source = r
		} else {
			data := make([]byte, int(size))
			if _, err := io.ReadFull(contextReader{ctx, body}, data); err != nil {
				return err
			}
			source = bytes.NewReader(data)
		}
	}
	_, err := s.upload.PutObject(ctx, s.bucket, s.prefix+key, source,
		size, minio.PutObjectOptions{PartSize: s3PartSize, NumThreads: 1, DisableContentSha256: true})
	if err != nil {
		return errors.Join(ErrUnavailable, err, context.Cause(ctx))
	}
	return nil
}

func (s *S3) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	if !validKey(key) {
		return nil, errors.New("invalid object key")
	}
	body, _, _, err := s.core.GetObject(ctx, s.bucket, s.prefix+key, minio.GetObjectOptions{})
	if minio.ToErrorResponse(err).StatusCode == 404 {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, errors.Join(ErrUnavailable, err)
	}
	return body, nil
}

func (s *S3) Delete(ctx context.Context, key string) error {
	if !validKey(key) {
		return errors.New("invalid object key")
	}
	return s.client.RemoveObject(ctx, s.bucket, s.prefix+key, minio.RemoveObjectOptions{})
}

func (s *S3) List(ctx context.Context, prefix string, visit func(string) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	for obj := range s.client.ListObjectsIter(ctx, s.bucket, minio.ListObjectsOptions{Prefix: s.prefix + prefix, Recursive: true}) {
		if obj.Err != nil {
			return obj.Err
		}
		key := strings.TrimPrefix(obj.Key, s.prefix)
		if validKey(key) {
			if err := visit(key); err != nil {
				return err
			}
		}
	}
	return ctx.Err()
}
