package webapi

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/preview"
	"github.com/EricWvi/circus/internal/store"
)

const previewCSP = "sandbox; default-src 'none'"

var errPreviewBinary = errors.New("unsupported preview type")

func previewHeaders(next http.Handler) http.Handler {
	return previewHeadersWithCache(next, "private")
}

func previewHeadersWithCache(next http.Handler, cache string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", cache)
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
	prefix, err := preview.Inspect(body, file.Size)
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	if err := writePreview(w, r, prefix, body, file.Size); err != nil {
		l.abortDownload(r, err)
	}
}

// writePreview returns only write or streaming errors after committing the response.
func writePreview(w http.ResponseWriter, r *http.Request, prefix preview.Prefix, tail io.Reader, size int64) error {
	data := prefix.Data
	if prefix.Raster != "" {
		if size > preview.MaxImageBytes {
			libraryRefuse(w, http.StatusRequestEntityTooLarge, "FILE_TOO_LARGE", "image exceeds 20 MiB")
			return nil
		}
		w.Header().Set("Content-Type", prefix.Raster)
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			return copyLibraryFile(w, io.MultiReader(bytes.NewReader(data), tail), size, make([]byte, 32<<10))
		}
		return nil
	}
	truncated := size > int64(len(data))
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
		return nil
	}
	if prefix.SVG {
		if size > preview.MaxSVGBytes {
			libraryRefuse(w, http.StatusRequestEntityTooLarge, "FILE_TOO_LARGE", "SVG exceeds 5 MiB")
			return nil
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
		_, err := w.Write(data)
		return err
	}
	return nil
}
