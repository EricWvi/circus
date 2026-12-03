package webapi

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
)

const (
	maxPreviewImageBytes = 20 << 20
	maxPreviewSVGBytes   = 5 << 20
	maxPreviewTextBytes  = 1 << 20
	previewCSP           = "sandbox; default-src 'none'"
)

var errPreviewBinary = errors.New("unsupported preview type")

func previewHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", previewCSP)
		next.ServeHTTP(w, r)
	})
}

func (l *Library) previewFile(w http.ResponseWriter, r *http.Request) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query["path"]) > 1 {
		l.httpError(w, r, fmt.Errorf("%w: expected at most one path query parameter", store.ErrInvalid))
		return
	}
	path := query.Get("path")
	if query.Has("path") {
		if err := store.CheckLibraryPath(path); err != nil {
			l.httpError(w, r, err)
			return
		}
	}
	u, _ := auth.WebUser(r.Context())
	_, file, err := l.pinLibraryFile(r.Context(), u.ID, r.PathValue("item"), path)
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	defer l.unpin(file.LibraryObjectKey)
	body, err := l.openLibraryObject(r.Context(), file.LibraryObject)
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	defer body.Close()
	prefix := &io.LimitedReader{R: body, N: min(file.Size, maxPreviewTextBytes)}
	buffered := bufio.NewReader(prefix)
	signature, err := buffered.Peek(12)
	if err != nil && !errors.Is(err, io.EOF) {
		l.httpError(w, r, err)
		return
	}
	if mediaType := previewImageType(signature); mediaType != "" {
		if file.Size > maxPreviewImageBytes {
			libraryRefuse(w, http.StatusRequestEntityTooLarge, "FILE_TOO_LARGE", "image exceeds 20 MiB")
			return
		}
		w.Header().Set("Content-Type", mediaType)
		w.Header().Set("Content-Length", strconv.FormatInt(file.Size, 10))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			prefix.N = file.Size - (min(file.Size, maxPreviewTextBytes) - prefix.N) + 1
			if err := copyLibraryFile(w, buffered, file.Size, make([]byte, 32<<10)); err != nil {
				l.abortDownload(r, err)
			}
		}
		return
	}

	data := make([]byte, min(file.Size, maxPreviewTextBytes))
	if _, err := io.ReadFull(buffered, data); err != nil {
		l.httpError(w, r, err)
		return
	}
	truncated := file.Size > maxPreviewTextBytes
	svg := previewSVGRoot(bufio.NewReader(bytes.NewReader(data)))
	if svg && file.Size <= maxPreviewSVGBytes && truncated {
		rest := make([]byte, file.Size-int64(len(data)))
		if _, err := io.ReadFull(body, rest); err != nil {
			l.httpError(w, r, err)
			return
		}
		data = append(data, rest...)
		truncated = false
	}
	if truncated {
		// An incomplete rune at the limit is allowed. An invalid rune is
		// still rejected, even if it occurs at the end of the prefix.
		for i := len(data) - 1; i >= len(data)-utf8.UTFMax+1; i-- {
			if utf8.RuneStart(data[i]) {
				if !utf8.FullRune(data[i:]) {
					data = data[:i]
				}
				break
			}
		}
	}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		http.Error(w, errPreviewBinary.Error(), http.StatusUnsupportedMediaType)
		return
	}
	if svg {
		if file.Size > maxPreviewSVGBytes {
			libraryRefuse(w, http.StatusRequestEntityTooLarge, "FILE_TOO_LARGE", "SVG exceeds 5 MiB")
			return
		}
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Content-Security-Policy", previewCSP+"; style-src 'unsafe-inline'")
	} else {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		if truncated {
			w.Header().Set("Circus-Truncated", "true")
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		if _, err := w.Write(data); err != nil {
			l.abortDownload(r, err)
		}
	}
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
