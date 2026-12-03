package webapi

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/encoding/protojson"
)

func TestLibraryPreviewContent(t *testing.T) {
	f := newLibraryFixture(t, nil, 64<<20, nil)
	svg, err := os.ReadFile("testdata/preview.svg")
	libraryMust(t, err)
	const textLimit = 1 << 20
	const imageLimit = 20 << 20
	const svgLimit = 5 << 20
	textPrefix := strings.Repeat("a", textLimit-1)
	longText := textPrefix + "界 after the boundary"
	for _, tc := range []struct {
		name, payload string
		mediaType     string
		want          string
		truncated     bool
		status        int
	}{
		{name: "PNG", payload: "\x89PNG\r\n\x1a\n\x00", mediaType: "image/png"},
		{name: "JPEG", payload: "\xff\xd8\xff\x00", mediaType: "image/jpeg"},
		{name: "GIF87a", payload: "GIF87a\x00", mediaType: "image/gif"},
		{name: "GIF89a", payload: "GIF89a\x00", mediaType: "image/gif"},
		{name: "WebP", payload: "RIFF\x00\x00\x00\x00WEBPVP8 ", mediaType: "image/webp"},
		{name: "SVG", payload: string(svg), mediaType: "image/svg+xml"},
		{name: "ordinary markup", payload: "<html><svg/></html>", mediaType: "text/plain; charset=utf-8"},
		{name: "near SVG", payload: "<svg-other/>", mediaType: "text/plain; charset=utf-8"},
		{name: "empty", mediaType: "text/plain; charset=utf-8"},
		{name: "truncated text", payload: longText, mediaType: "text/plain; charset=utf-8", want: textPrefix, truncated: true},
		{name: "binary NUL", payload: "data\x00more", status: http.StatusUnsupportedMediaType},
		{name: "invalid UTF-8", payload: "data\xffmore", status: http.StatusUnsupportedMediaType},
		{name: "invalid UTF-8 past text limit", payload: longText + "\xff", mediaType: "text/plain; charset=utf-8", want: textPrefix, truncated: true},
		{name: "large image", payload: "GIF89a" + strings.Repeat("\x00", imageLimit-5), status: http.StatusRequestEntityTooLarge},
		{name: "large SVG", payload: "<svg><!--" + strings.Repeat("x", svgLimit) + "--></svg>", status: http.StatusRequestEntityTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The misleading extension also catches a fallback to name-based detection.
			path := putPreviewFixture(t, f, tc.payload)
			status := tc.status
			if status == 0 {
				status = http.StatusOK
			}
			got, headers := f.request(t, http.MethodGet, path, nil, status)
			checkPreviewHeaders(t, headers, tc.mediaType)
			if status != http.StatusOK {
				return
			}
			want := tc.payload
			if tc.truncated {
				want = tc.want
			}
			if !bytes.Equal(got, []byte(want)) || headers.Get("Content-Length") != strconv.Itoa(len(want)) {
				t.Fatalf("body length = %d, header = %q, want %d and matching content", len(got), headers.Get("Content-Length"), len(want))
			}
			wantTruncated := ""
			if tc.truncated {
				wantTruncated = "true"
			}
			if headers.Get("Circus-Truncated") != wantTruncated {
				t.Fatalf("Circus-Truncated = %q, want %q", headers.Get("Circus-Truncated"), wantTruncated)
			}
		})
	}
}

func TestLibraryPreviewFolderAndOwner(t *testing.T) {
	f := newLibraryFixture(t, nil, 1<<20, nil)
	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	ctx := wait.Ctx(t)
	const text = "nested file"
	const path = "dir/note.txt"
	begin, err := api.CreateFolderUpload(ctx, connect.NewRequest(&pb.CreateFolderUploadRequest{
		Name: "folder", Files: []*pb.CreateFolderUploadRequest_File{{Path: path, SizeBytes: int64(len(text))}},
	}))
	libraryMust(t, err)
	uploadID := begin.Msg.GetUploadId()
	f.request(t, http.MethodPut, "/v1/library/uploads/"+uploadID+"/files?path=dir%2Fnote.txt", strings.NewReader(text), http.StatusNoContent)
	commit, err := api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: uploadID}))
	libraryMust(t, err)
	if id := commit.Msg.GetItem().GetSourceSessionId(); id != "" {
		t.Fatalf("browser folder upload has source session %q", id)
	}
	folder := "/v1/library/items/" + commit.Msg.GetItem().GetItemId() + "/preview"
	f.request(t, http.MethodGet, folder, nil, http.StatusNotFound)
	nested := folder + "?path=dir%2Fnote.txt"
	got, headers := f.request(t, http.MethodGet, nested, nil, http.StatusOK)
	checkPreviewHeaders(t, headers, "text/plain; charset=utf-8")
	if string(got) != text {
		t.Fatalf("nested preview = %q, want %q", got, text)
	}

	const other = "other-user"
	now := f.now.Load()
	libraryMust(t, f.store.CreateUser(ctx, store.User{ID: other, Email: "other@example.com", Role: store.RoleUser, CreatedAt: now}))
	token, err := auth.NewToken()
	libraryMust(t, err)
	libraryMust(t, f.store.CreateWebSession(ctx, store.WebSession{TokenHash: auth.HashToken(token), UserID: other,
		CreatedAt: now, LastUsedAt: now, ExpiresAt: now + 60_000}))
	for _, target := range []string{nested, putPreviewFixture(t, f, text)} {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.server.URL+target, nil)
		libraryMust(t, err)
		req.AddCookie(&http.Cookie{Name: auth.SessionCookie, Value: token})
		client := *f.client
		client.Jar = nil
		resp, err := client.Do(req)
		libraryMust(t, err)
		_, err = io.Copy(io.Discard, resp.Body)
		libraryMust(t, err)
		libraryMust(t, resp.Body.Close())
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("another user's preview status = %d, want 404", resp.StatusCode)
		}
		checkPreviewHeaders(t, resp.Header, "")
	}
}

func putPreviewFixture(t *testing.T, f libraryFixture, payload string) string {
	t.Helper()
	data, _ := f.request(t, http.MethodPut, "/v1/library/files?name=misleading.pdf", strings.NewReader(payload), http.StatusCreated)
	var item pb.LibraryItem
	libraryMust(t, protojson.Unmarshal(data, &item))
	return "/v1/library/items/" + item.GetItemId() + "/preview"
}

func checkPreviewHeaders(t *testing.T, h http.Header, mediaType string) {
	t.Helper()
	csp := "sandbox; default-src 'none'"
	if mediaType == "image/svg+xml" {
		csp += "; style-src 'unsafe-inline'"
	}
	if h.Get("Cache-Control") != "private" || h.Get("X-Content-Type-Options") != "nosniff" ||
		h.Get("Content-Disposition") != "" || h.Get("Content-Security-Policy") != csp ||
		(mediaType != "" && h.Get("Content-Type") != mediaType) {
		t.Fatalf("preview headers = %v, want inline private response with CSP %q and type %q", h, csp, mediaType)
	}
}
