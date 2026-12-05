package fstools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
)

const (
	nativeImageLimit = 128 << 20
	daemonImageLimit = 20 << 20
	imageLinkReserve = 64 << 10
)

func imageExtension(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp":
		return true
	default:
		return false
	}
}

func (r *Read) readImage(ctx context.Context, target fileTarget, path, cwd string, info os.FileInfo) (*circusv1.DeviceResult, error) {
	if info.Size() > nativeImageLimit {
		return imageSizeError(path, nativeImageLimit), nil
	}
	if !info.Mode().IsRegular() {
		return nonregularImage(path), nil
	}
	// A concurrent replacement with a pipe must not block open. Use the
	// opened file's size and mtime for the bytes that actually get read.
	f, err := target.files.openImage(target.name)
	if err != nil {
		return readFailure(path, cwd, err), nil
	}
	defer f.Close()

	info, err = f.Stat()
	if err != nil {
		return readFailure(path, cwd, err), nil
	}
	size := info.Size()
	if size > nativeImageLimit {
		return imageSizeError(path, nativeImageLimit), nil
	}
	if !info.Mode().IsRegular() {
		return nonregularImage(path), nil
	}
	if size == 0 {
		return output("Image file is empty: "+path, true), nil
	}
	var header [32]byte
	prefix := header[:min(size, int64(len(header)))]
	if _, err := io.ReadFull(f, prefix); err != nil {
		return readFailure(path, cwd, err), nil
	}
	mediaType := imageMediaType(prefix)
	if mediaType == "" {
		return output(fmt.Sprintf("File has an image extension but its content is not a valid PNG/JPEG/GIF/WebP. Detected: %s. This usually means a download saved an error/login page instead of the image. Use `file \"%s\"` to confirm, or read it as text with Bash (e.g. `head -c 500`).", invalidImageSignature(prefix), path), true), nil
	}
	limit := int64(daemonImageLimit)
	if r.MaxMessageBytes != nil {
		if maxMessage := r.MaxMessageBytes(); maxMessage > 0 {
			limit = min(limit, int64(max(0, maxMessage-imageLinkReserve)))
		}
	}
	if size > limit {
		return imageSizeError(path, limit), nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	data := make([]byte, size)
	n := copy(data, prefix)
	if _, err := io.ReadFull(f, data[n:]); err != nil {
		return readFailure(path, cwd, err), nil
	}
	if _, err := f.Read(header[:1]); !errors.Is(err, io.EOF) {
		if err != nil {
			return readFailure(path, cwd, err), nil
		}
		after, err := f.Stat()
		if err != nil {
			return readFailure(path, cwd, err), nil
		}
		switch {
		case after.Size() > nativeImageLimit:
			return imageSizeError(path, nativeImageLimit), nil
		case after.Size() > limit:
			return imageSizeError(path, limit), nil
		default:
			return output("File changed while being read as an image: "+path, true), nil
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// The daemon never decodes images. A corrupt body with valid magic bytes
	// goes to the CLI unchanged, where image processing can report the error.
	return &circusv1.DeviceResult{
		Output: &circusv1.ToolOutput{Content: []*circusv1.ContentBlock{{Block: &circusv1.ContentBlock_Image{
			Image: &circusv1.ImageBlock{MediaType: mediaType, Data: data},
		}}}},
		Detail: &circusv1.DeviceResult_Read{Read: &circusv1.ReadResult{
			Sha256: hash(data), MtimeUnixMs: info.ModTime().UnixMilli(),
		}},
	}, nil
}

func imageSizeError(path string, limit int64) *circusv1.DeviceResult {
	size := textutil.FormatSize(limit)
	if limit < 1024 {
		kb := fmt.Sprintf("%.1f", float64(limit)/1024)
		size = strings.TrimSuffix(kb, ".0") + "KB"
	}
	return output(fmt.Sprintf("File is too large to read as an image (the limit is %s): %s. If it is an image, resize it or export a smaller copy, then read that.", size, path), true)
}

func nonregularImage(path string) *circusv1.DeviceResult {
	return output("Cannot read this as an image: "+path+" is a pipe or a device, not a regular file, and it sent more than 128MB without ending.", true)
}

func imageMediaType(data []byte) string {
	if len(data) < 4 {
		return ""
	}
	switch {
	case bytes.HasPrefix(data, []byte("\x89PNG")):
		return "image/png"
	case bytes.HasPrefix(data, []byte("\xff\xd8\xff")):
		return "image/jpeg"
	case bytes.HasPrefix(data, []byte("GIF87a")), bytes.HasPrefix(data, []byte("GIF89a")):
		return "image/gif"
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return "image/webp"
	default:
		return ""
	}
}

func invalidImageSignature(data []byte) string {
	ascii := make([]byte, min(len(data), 32))
	for i, b := range data[:len(ascii)] {
		if b < 32 || b > 126 {
			b = '.'
		}
		ascii[i] = b
	}
	prefix := strings.ToLower(string(ascii))
	printable := func(kind string) string {
		return kind + " (starts with \"" + string(ascii[:min(len(ascii), 24)]) + "\")"
	}
	switch {
	case strings.Contains(prefix, "<!doctype"), strings.Contains(prefix, "<html"):
		return printable("HTML document")
	case strings.HasPrefix(prefix, "<?xml"), strings.HasPrefix(prefix, "<svg"):
		return printable("XML/SVG document")
	case strings.HasPrefix(prefix, "{"), strings.HasPrefix(prefix, "["):
		return printable("JSON/text")
	case strings.HasPrefix(prefix, "%pdf"):
		return "PDF document"
	case bytes.HasPrefix(data, []byte("PK\x03\x04")):
		return "ZIP archive (Office documents such as .pptx/.docx/.xlsx are ZIPs)"
	default:
		return fmt.Sprintf("unrecognized bytes (hex: % x)", data[:min(len(data), 8)])
	}
}
