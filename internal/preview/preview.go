// Package preview identifies Library and session file previews by content.
package preview

import (
	"bufio"
	"bytes"
	"io"
)

const (
	MaxImageBytes = 20 << 20
	MaxSVGBytes   = 5 << 20
	MaxTextBytes  = 1 << 20
)

// Prefix holds all the bytes needed to type a file. Only an in-limit
// raster image needs more bytes for display. The Library streams that tail.
type Prefix struct {
	Data   []byte
	Raster string
	SVG    bool
}

// Inspect consumes only the bytes needed for the shared preview policy.
func Inspect(body io.Reader, size int64) (Prefix, error) {
	var p Prefix
	if size < 0 {
		return p, io.ErrUnexpectedEOF
	}
	readTo := func(n int64) error {
		old := len(p.Data)
		if int64(old) == n {
			return nil
		}
		data := make([]byte, n)
		copy(data, p.Data)
		p.Data = data
		_, err := io.ReadFull(body, data[old:])
		return err
	}
	if err := readTo(min(size, 12)); err != nil {
		return p, err
	}
	if p.Raster = previewImageType(p.Data); p.Raster != "" {
		return p, nil
	}
	if err := readTo(min(size, MaxTextBytes)); err != nil {
		return p, err
	}
	p.SVG = previewSVGRoot(bufio.NewReader(bytes.NewReader(p.Data)))
	if p.SVG && size <= MaxSVGBytes && size > MaxTextBytes {
		if err := readTo(size); err != nil {
			return p, err
		}
	}
	return p, nil
}

// Read returns the bytes to send to the control plane, including the
// signature alone for an oversized raster image.
func Read(body io.Reader, size int64) ([]byte, error) {
	p, err := Inspect(body, size)
	if err != nil {
		return nil, err
	}
	if p.Raster == "" || size > MaxImageBytes {
		return p.Data, nil
	}
	data := make([]byte, size)
	n := copy(data, p.Data)
	_, err = io.ReadFull(body, data[n:])
	return data, err
}

func previewImageType(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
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

// previewSVGRoot identifies the first element without parsing its contents
// or retaining arbitrarily large comments or doctype declarations.
func previewSVGRoot(r *bufio.Reader) bool {
	if previewHasPrefix(r, "\ufeff") {
		_, _ = r.Discard(len("\ufeff"))
	}
	if previewHasPrefix(r, "<?xml") {
		_, _ = r.Discard(len("<?xml"))
		b, err := r.ReadByte()
		if err != nil || !previewXMLSpace(b) || !skipPreviewXMLUntil(r, "?>") {
			return false
		}
	}
	doctype := false
	for {
		b, err := r.Peek(1)
		if err != nil {
			return false
		}
		switch {
		case previewXMLSpace(b[0]):
			_, _ = r.Discard(1)
		case previewHasPrefix(r, "<!--"):
			_, _ = r.Discard(len("<!--"))
			if !skipPreviewXMLUntil(r, "-->") {
				return false
			}
		case !doctype && previewHasPrefix(r, "<!DOCTYPE"):
			_, _ = r.Discard(len("<!DOCTYPE"))
			b, err := r.ReadByte()
			if err != nil || !previewXMLSpace(b) || !skipPreviewXMLTag(r, true) {
				return false
			}
			doctype = true
		case previewHasPrefix(r, "<svg"):
			_, _ = r.Discard(len("<svg"))
			b, err := r.ReadByte()
			return err == nil && (b == '>' || b == '/' && previewHasPrefix(r, ">") ||
				previewXMLSpace(b) && skipPreviewXMLTag(r, false))
		default:
			return false
		}
	}
}

func previewHasPrefix(r *bufio.Reader, prefix string) bool {
	b, _ := r.Peek(len(prefix))
	return string(b) == prefix
}

func previewXMLSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r'
}

func skipPreviewXMLUntil(r *bufio.Reader, end string) bool {
	for !previewHasPrefix(r, end) {
		if _, err := r.ReadByte(); err != nil {
			return false
		}
	}
	_, _ = r.Discard(len(end))
	return true
}

func skipPreviewXMLTag(r *bufio.Reader, doctype bool) bool {
	var quote byte
	inSubset := false
	for {
		b, err := r.ReadByte()
		if err != nil {
			return false
		}
		switch {
		case quote != 0:
			if b == quote {
				quote = 0
			}
		case b == '\'' || b == '"':
			quote = b
		case b == '<' && !doctype:
			return false
		case b == '<' && inSubset && previewHasPrefix(r, "!--"):
			_, _ = r.Discard(len("!--"))
			if !skipPreviewXMLUntil(r, "-->") {
				return false
			}
		case b == '<' && inSubset && previewHasPrefix(r, "?"):
			if !skipPreviewXMLUntil(r, "?>") {
				return false
			}
		case doctype && b == '[':
			inSubset = true
		case doctype && b == ']':
			inSubset = false
		case b == '>' && !inSubset:
			return true
		}
	}
}

// ReadUnknownSize reads a virtual file sequentially. One byte beyond the
// type's limit distinguishes an exact fit from a truncated or oversized
// file. Report bytes observed, retaining only the usual preview prefix.
func ReadUnknownSize(body io.Reader) ([]byte, int64, error) {
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(io.LimitReader(body, MaxTextBytes+1)); err != nil {
		return nil, 0, err
	}
	if buf.Len() <= MaxTextBytes {
		return buf.Bytes(), int64(buf.Len()), nil
	}
	prefix := buf.Bytes()[:MaxTextBytes]
	limit, keep := MaxTextBytes, MaxTextBytes
	if previewImageType(prefix) != "" {
		limit, keep = MaxImageBytes, 12
	} else if previewSVGRoot(bufio.NewReader(bytes.NewReader(prefix))) {
		limit = MaxSVGBytes
	}
	if limit > MaxTextBytes {
		if _, err := buf.ReadFrom(io.LimitReader(body, int64(limit+1-buf.Len()))); err != nil {
			return nil, 0, err
		}
	}
	if buf.Len() > limit {
		return prefix[:keep], int64(buf.Len()), nil
	}
	return buf.Bytes(), int64(buf.Len()), nil
}
