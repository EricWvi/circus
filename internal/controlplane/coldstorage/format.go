package coldstorage

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/EricWvi/circus/internal/store"
	"github.com/klauspost/compress/zstd"
)

// Version 1 is a zstd frame with a content checksum. Its decoded bytes are:
//   - magic/version, followed by the u64 entry count
//   - entries ordered by (subpath, seq): subpath, seq (u64), uuid, epoch (u64),
//     source_uuid, entry (opaque bytes)
//   - u32 subpath count, then subpath, last_seq, bytes, batch_epoch and
//     last_batch_seq (four u64 values) for each ordered subpath
//
// Integers are big endian. Strings and opaque bytes have a u32 byte length.
// The Library object key is the SHA-256 of the complete compressed frame.
const packVersion = "CIRCUS-TRANSCRIPT\x01"

type packEncoder struct {
	w   *bufio.Writer
	err error
}

func newPackEncoder(w io.Writer, count int64) *packEncoder {
	p := &packEncoder{w: bufio.NewWriterSize(w, 64<<10)}
	p.write([]byte(packVersion))
	p.number(count)
	return p
}

func (p *packEncoder) write(b []byte) {
	if p.err == nil {
		_, p.err = p.w.Write(b)
	}
}

func (p *packEncoder) number(n int64) {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], uint64(n))
	p.write(b[:])
}

func (p *packEncoder) length(n int) {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], uint32(n))
	p.write(b[:])
}

func (p *packEncoder) field(b []byte) {
	p.length(len(b))
	p.write(b)
}

func (p *packEncoder) entry(e store.PackEntry) error {
	p.field([]byte(e.Subpath))
	p.number(e.Seq)
	p.field([]byte(e.UUID))
	p.number(e.Epoch)
	p.field([]byte(e.SourceUUID))
	p.field(e.JSON)
	return p.err
}

func (p *packEncoder) finish(paths []store.PackSubpath) error {
	p.length(len(paths))
	for _, path := range paths {
		p.field([]byte(path.Subpath))
		p.number(path.LastSeq)
		p.number(path.Bytes)
		p.number(path.BatchEpoch)
		p.number(path.LastBatchSeq)
	}
	if p.err != nil {
		return p.err
	}
	return p.w.Flush()
}

type packReader struct {
	z     *zstd.Decoder
	r     *bufio.Reader
	err   error
	count int64
	bytes int64
	limit int64
	paths map[string]store.TranscriptSubpath
	last  string
}

// A filesystem read error on the verified spool is still an I/O failure.
// EOF inside a complete object, framing errors and checksum errors are corruption.
func packDecodeError(err error) error {
	var pathError *os.PathError
	if errors.As(err, &pathError) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return fmt.Errorf("%w: %v", errCorrupt, err)
}

func readPack(ctx context.Context, input io.Reader, size int64) (*packReader, error) {
	z, err := zstd.NewReader(contextReader{ctx, input}, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxWindow(8<<20))
	if err != nil {
		return nil, packDecodeError(err)
	}
	p := &packReader{z: z, r: bufio.NewReaderSize(z, 64<<10), limit: size, paths: make(map[string]store.TranscriptSubpath)}
	var magic [len(packVersion)]byte
	p.read(magic[:])
	p.count = p.number()
	if p.err != nil || string(magic[:]) != packVersion || p.count < 0 || p.count > size/store.TranscriptEntryOverhead {
		z.Close()
		if p.err != nil {
			return nil, packDecodeError(p.err)
		}
		return nil, fmt.Errorf("%w: invalid header", errCorrupt)
	}
	return p, nil
}

func (p *packReader) read(b []byte) {
	if p.err == nil {
		_, p.err = io.ReadFull(p.r, b)
	}
}

func (p *packReader) number() int64 {
	var b [8]byte
	p.read(b[:])
	return int64(binary.BigEndian.Uint64(b[:]))
}

func (p *packReader) length() int64 {
	var b [4]byte
	p.read(b[:])
	return int64(binary.BigEndian.Uint32(b[:]))
}

func (p *packReader) field(maxLen int64) []byte {
	n := p.length()
	if p.err != nil {
		return nil
	}
	if n > maxLen {
		p.err = fmt.Errorf("pack field length %d exceeds %d", n, maxLen)
		return nil
	}
	b := make([]byte, n)
	p.read(b)
	return b
}

func (p *packReader) next() (store.PackEntry, error) {
	var e store.PackEntry
	e.Subpath = string(p.field(store.MaxSubpathBytes))
	e.Seq = p.number()
	e.UUID = string(p.field(store.MaxIDBytes))
	e.Epoch = p.number()
	e.SourceUUID = string(p.field(store.MaxIDBytes))
	// Clearing can lengthen an entry through the placeholder. The total
	// logical size still bounds this allocation.
	e.JSON = p.field(p.limit - p.bytes)
	if p.err != nil {
		return e, packDecodeError(p.err)
	}
	path := p.paths[e.Subpath]
	if e.Subpath < p.last || e.Seq != path.LastSeq+1 || e.Epoch < 1 || len(e.JSON) == 0 {
		return e, fmt.Errorf("%w: invalid transcript entry", errCorrupt)
	}
	path.LastSeq = e.Seq
	charge := store.TranscriptCharge(e.TranscriptEntry)
	path.Bytes += charge
	p.bytes += charge
	p.paths[e.Subpath] = path
	p.last = e.Subpath
	if p.bytes > p.limit || len(p.paths) > store.MaxTranscriptSubpaths {
		return e, fmt.Errorf("%w: invalid transcript totals", errCorrupt)
	}
	return e, nil
}

func (p *packReader) finish(wantBytes int64) ([]store.PackSubpath, error) {
	n := p.length()
	if p.err != nil {
		return nil, packDecodeError(p.err)
	}
	if n > store.MaxTranscriptSubpaths || p.bytes != wantBytes {
		return nil, fmt.Errorf("%w: invalid transcript totals", errCorrupt)
	}
	paths := make([]store.PackSubpath, n)
	for i := range paths {
		path := &paths[i]
		path.Subpath = string(p.field(store.MaxSubpathBytes))
		path.LastSeq = p.number()
		path.Bytes = p.number()
		path.BatchEpoch = p.number()
		path.LastBatchSeq = p.number()
		if p.err != nil {
			return nil, packDecodeError(p.err)
		}
		got := p.paths[path.Subpath]
		if (i > 0 && paths[i-1].Subpath >= path.Subpath) || got.Bytes != path.Bytes || got.LastSeq != path.LastSeq {
			return nil, fmt.Errorf("%w: invalid subpath counters", errCorrupt)
		}
		delete(p.paths, path.Subpath)
	}
	if _, err := p.r.ReadByte(); err != nil && err != io.EOF {
		return nil, packDecodeError(err)
	} else if err == nil || len(p.paths) != 0 {
		return nil, fmt.Errorf("%w: unexpected data after entries", errCorrupt)
	}
	return paths, nil
}
