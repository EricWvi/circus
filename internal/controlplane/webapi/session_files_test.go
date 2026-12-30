package webapi_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
)

func filesHarness(t *testing.T, query webapi.QueryFunc) (*harness, *client, store.Session) {
	t.Helper()
	h, owner := newHarness(t, func(cfg *webapi.Config) { cfg.Query = query })
	h.device(t, "d1", "desk", "linux")
	h.setOnline("d1", true)
	project := owner.mustCreate(t, "Project", loc("desk", "/work"))
	return h, owner, projectSession(t, h, project.ProjectId, "main")
}

func getFilePreview(t *testing.T, h *harness, c *client, id, query string) (*http.Response, []byte) {
	t.Helper()
	res, err := c.http.Get(h.server.URL + "/v1/sessions/" + id + "/files/preview?" + query)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" || res.Header.Get("Cache-Control") != "no-store" || !strings.HasPrefix(res.Header.Get("Content-Security-Policy"), "sandbox; default-src 'none'") {
		t.Fatalf("unsafe headers: %v", res.Header)
	}
	return res, data
}

func TestSessionFilesAccess(t *testing.T) {
	failures := map[string]pb.DeviceQueryError_Code{
		"gone":    pb.DeviceQueryError_CODE_FILES_NOT_FOUND,
		"/gone":   pb.DeviceQueryError_CODE_FILES_NOT_FOUND,
		"/denied": pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED,
		"file":    pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY,
		"outside": pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY,
		"denied":  pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED,
		"timeout": pb.DeviceQueryError_CODE_FILES_TIMEOUT,
		"busy":    pb.DeviceQueryError_CODE_BUSY,
		"special": pb.DeviceQueryError_CODE_FILES_NOT_REGULAR,
	}
	h, owner, main := filesHarness(t, func(_ context.Context, device string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		target := q.GetListSessionFiles()
		if target == nil {
			target = q.GetPreviewSessionFile()
		}
		if device != "d1" || target.GetRoot() != "/work" {
			t.Errorf("wrong device or root: %s, %v", device, target)
		}
		switch target.Path {
		case "":
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_ListSessionFiles{ListSessionFiles: &pb.ListSessionFilesResponse{Root: target.Root, Truncated: true}}}, nil
		case "disconnect":
			return nil, gateway.ErrQueryLinkClosed
		case "deadline":
			return nil, context.DeadlineExceeded
		}
		code, ok := failures[target.Path]
		if !ok {
			t.Errorf("unexpected query: %v", q)
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: code}}}, nil
	})
	list := func(c *client, id, path string) (*connect.Response[pb.ListSessionFilesResponse], error) {
		return api.NewSessionFileServiceClient(c.http, h.server.URL).ListSessionFiles(t.Context(), connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: id, Path: path}))
	}
	if res, err := list(owner, main.ID, ""); err != nil || res.Msg.Root != "/work" || !res.Msg.Truncated {
		t.Fatalf("listing %v, %v", res, err)
	}
	checkList := func(c *client, id, path string, code connect.Code, reason string) {
		t.Helper()
		_, err := list(c, id, path)
		var ce *connect.Error
		if !errors.As(err, &ce) || ce.Code() != code || len(ce.Details()) == 0 {
			t.Fatalf("%s: got %v, want %v %s", path, err, code, reason)
		}
		detail, _ := ce.Details()[0].Value()
		if info, ok := detail.(*errdetails.ErrorInfo); !ok || info.Domain != "circus" || info.Reason != reason {
			t.Fatalf("%s: detail %v, want %s", path, detail, reason)
		}
	}
	checkPreview := func(c *client, id, path string, status int, reason string) {
		t.Helper()
		res, data := getFilePreview(t, h, c, id, "path="+url.QueryEscape(path))
		if res.StatusCode != status || res.Header.Get("Circus-Error-Reason") != reason || string(data) != reason+"\n" {
			t.Fatalf("%s: got %d %v %q", path, res.StatusCode, res.Header, data)
		}
	}
	check := func(c *client, id, path string, code connect.Code, status int, reason string) {
		t.Helper()
		checkList(c, id, path, code, reason)
		checkPreview(c, id, path, status, reason)
	}
	checkSession := func(c *client, id string, code connect.Code, status int, reason string) {
		t.Helper()
		check(c, id, "never", code, status, reason)
		checkPreview(c, id, "/never", status, reason)
		res, err := c.http.Get(h.server.URL + "/v1/sessions/" + id + "/files/download?path=/never")
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != status || res.Header.Get("Circus-Error-Reason") != reason {
			t.Fatal(res.Status, res.Header)
		}
		rpc := api.NewSessionFileServiceClient(c.http, h.server.URL)
		_, err = rpc.SaveSessionFileAsAttachment(t.Context(), connect.NewRequest(&pb.SaveSessionFileAsAttachmentRequest{SessionId: id, Path: "/never"}))
		checkSearchError(t, err, code, reason)
		_, err = rpc.SearchSessionFiles(t.Context(), connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: id, Query: "x"}))
		checkSearchError(t, err, code, reason)
		_, err = rpc.SearchSessionFileContents(t.Context(), connect.NewRequest(&pb.SearchSessionFileContentsRequest{SessionId: id, Pattern: "x"}))
		checkSearchError(t, err, code, reason)
	}
	anonymous := h.browser(t)
	_, err := list(anonymous, main.ID, "")
	wantCode(t, err, connect.CodeUnauthenticated)
	if res, _ := getFilePreview(t, h, anonymous, main.ID, "path=file"); res.StatusCode != 401 {
		t.Fatal(res.Status)
	}
	checkSession(h.signIn(t, "other", "other@example.com"), main.ID, connect.CodeNotFound, 404, "NOT_FOUND")
	checkSession(owner, "absent", connect.CodeNotFound, 404, "NOT_FOUND")
	checkList(owner, main.ID, "/one", connect.CodeInvalidArgument, "FILES_INVALID_PATH")
	for _, path := range []string{".", "//one", "/a//b", "/a/", "/.", "/a/./b", "/../b", "/a/..", "/a\x00", "/" + strings.Repeat("a", 4096), "a//b", "a/../b", "a/", "./a", "x\x00", strings.Repeat("a", 4097)} {
		check(owner, main.ID, path, connect.CodeInvalidArgument, 400, "FILES_INVALID_PATH")
	}
	for _, query := range []string{"", "path=a&path=b", "path=%ff", "path=/%ff", "path=%"} {
		if res, _ := getFilePreview(t, h, owner, main.ID, query); res.StatusCode != 400 || res.Header.Get("Circus-Error-Reason") != "FILES_INVALID_PATH" {
			t.Fatal(query, res.Status)
		}
	}
	checkList(owner, main.ID, "outside", connect.CodeInvalidArgument, "FILES_NOT_DIRECTORY")
	checkPreview(owner, main.ID, "/gone", 404, "FILES_PATH_NOT_FOUND")
	checkPreview(owner, main.ID, "/denied", 403, "FILES_PERMISSION_DENIED")
	check(owner, main.ID, "gone", connect.CodeNotFound, 404, "FILES_PATH_NOT_FOUND")
	check(owner, main.ID, "file", connect.CodeInvalidArgument, 400, "FILES_NOT_DIRECTORY")
	check(owner, main.ID, "denied", connect.CodePermissionDenied, 403, "FILES_PERMISSION_DENIED")
	check(owner, main.ID, "disconnect", connect.CodeUnavailable, 503, "FILES_DEVICE_OFFLINE")
	check(owner, main.ID, "deadline", connect.CodeUnavailable, 503, "FILES_TIMEOUT")
	check(owner, main.ID, "timeout", connect.CodeUnavailable, 503, "FILES_TIMEOUT")
	check(owner, main.ID, "busy", connect.CodeResourceExhausted, 429, "FILES_BUSY")
	if res, _ := getFilePreview(t, h, owner, main.ID, "path=special"); res.StatusCode != 415 || res.Header.Get("Circus-Error-Reason") != "" || res.Header.Get("X-Circus-File-Size") != "" {
		t.Fatal(res.Status)
	}
	h.setOnline("d1", false)
	checkSession(owner, main.ID, connect.CodeUnavailable, 503, "FILES_DEVICE_OFFLINE")
	h.setOnline("d1", true)
	agent := store.Session{ID: "agent", Name: "helper", ParentSessionID: main.ID, ProjectID: main.ProjectID, UserID: main.UserID, DeviceID: main.DeviceID, ClaudeSessionID: "child", Model: main.Model, CreatedAt: h.clock.Load(), StartDirectory: "/work"}
	if _, err := h.st.CreateSession(t.Context(), agent, 100); err != nil {
		t.Fatal(err)
	}
	checkSession(owner, agent.ID, connect.CodeInvalidArgument, 400, "FILES_MAIN_SESSION_ONLY")
	workspace := main
	workspace.ID, workspace.ClientRequestID, workspace.ClaudeSessionID, workspace.Workspace = "workspace", "ws", "ws", true
	if _, err := h.st.CreateSession(t.Context(), workspace, 100); err != nil {
		t.Fatal(err)
	}
	checkSession(owner, workspace.ID, connect.CodeFailedPrecondition, 409, "FILES_FOLDER_NOT_READY")
	if err := owner.setArchived(t, true, main.ID); err != nil {
		t.Fatal(err)
	}
	checkSession(owner, main.ID, connect.CodeFailedPrecondition, 409, "FILES_SESSION_ARCHIVED")
}

func TestSessionFileAbsolutePreview(t *testing.T) {
	for _, path := range []string{"/work/file", "/other/a + b", "/" + strings.Repeat("a", 4095)} {
		h, owner, main := filesHarness(t, func(_ context.Context, device string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
			target := q.GetPreviewSessionFile()
			if device != "d1" || target.GetRoot() != "/work" || target.GetPath() != path {
				t.Errorf("wrong query %s: %v", device, q)
			}
			file := &pb.SessionFilePreview{SizeBytes: 4, Data: []byte("text")}
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: file}}, nil
		})
		res, data := getFilePreview(t, h, owner, main.ID, "path="+url.QueryEscape(path))
		if res.StatusCode != 200 || res.Header.Get("X-Circus-File-Size") != "4" || string(data) != "text" {
			t.Fatalf("absolute preview: %s %v %q", res.Status, res.Header, data)
		}
	}
}

func TestSessionFilePreview(t *testing.T) {
	text := strings.Repeat("a", (1<<20)-1)
	svg := "<svg>" + strings.Repeat(" ", 1<<20) + "</svg>"
	for _, tc := range []struct {
		name, data string
		size       int64
		status     int
		mime       string
		truncated  bool
	}{
		{"empty", "", 0, 200, "text/plain; charset=utf-8", false},
		{"text", "<html>", 6, 200, "text/plain; charset=utf-8", false},
		{"truncated", text + "\xe2", 1<<20 + 2, 200, "text/plain; charset=utf-8", true},
		{"png", "\x89PNG\r\n\x1a\n", 8, 200, "image/png", false},
		{"jpeg", "\xff\xd8\xff", 3, 200, "image/jpeg", false},
		{"gif", "GIF89a", 6, 200, "image/gif", false},
		{"webp", "RIFF0000WEBP", 12, 200, "image/webp", false},
		{"svg", svg, int64(len(svg)), 200, "image/svg+xml", false},
		{"largeSVG", svg[:1<<20], 5<<20 + 1, 413, "", false},
		{"large", "GIF87a000000", 20<<20 + 1, 413, "", false},
		{"invalid", "\xff", 1, 415, "", false},
		{"binary", "a\x00", 2, 415, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, owner, main := filesHarness(t, func(_ context.Context, device string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
				if device != "d1" || q.GetPreviewSessionFile().GetPath() != "dir/a + b" || q.GetPreviewSessionFile().GetRoot() != "/work" {
					t.Errorf("wrong query %v", q)
				}
				return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: &pb.SessionFilePreview{SizeBytes: tc.size, Data: []byte(tc.data)}}}, nil
			})
			res, data := getFilePreview(t, h, owner, main.ID, "path=dir%2Fa+%2B+b")
			if res.StatusCode != tc.status || res.Header.Get("X-Circus-File-Size") != strconv.FormatInt(tc.size, 10) || (res.Header.Get("Circus-Truncated") == "true") != tc.truncated {
				t.Fatalf("status %d, headers %v", res.StatusCode, res.Header)
			}
			if tc.status == 415 && res.Header.Get("Circus-Error-Reason") != "" {
				t.Fatal(res.Header)
			}
			if tc.status == 413 && res.Header.Get("Circus-Error-Reason") != "FILE_TOO_LARGE" {
				t.Fatal(res.Header)
			}
			if tc.status != 200 {
				return
			}
			want := tc.data
			if tc.truncated {
				want = text
			}
			if res.Header.Get("Content-Type") != tc.mime || !bytes.Equal(data, []byte(want)) || res.ContentLength != int64(len(want)) {
				t.Fatalf("headers %v, length %d", res.Header, len(data))
			}
			if strings.Contains(res.Header.Get("Content-Security-Policy"), "unsafe-inline") != (tc.name == "svg") {
				t.Fatal(res.Header)
			}
		})
	}
}

func TestSessionFilesPreparedWorkspace(t *testing.T) {
	h, owner := newHarness(t, func(cfg *webapi.Config) {
		cfg.Query = func(_ context.Context, device string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
			target := q.GetListSessionFiles()
			if device != "d1" || target.GetRoot() != "/home/user/d1" || target.GetPath() != "" {
				t.Errorf("unexpected query %s %v", device, q)
			}
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_ListSessionFiles{ListSessionFiles: &pb.ListSessionFilesResponse{Root: target.Root}}}, nil
		}
	})
	h.addSessionCatalog(t)
	h.device(t, "d1", "box", "linux")
	h.setOnline("d1", true)
	project := owner.mustCreate(t, "Workspace", loc("box", ""))
	sess := owner.mustSession(t, project.ProjectId)
	service := api.NewSessionFileServiceClient(owner.http, h.server.URL)
	req := connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: sess.SessionId})
	preparing := h.prepareWorkspace(t, project.ProjectId, "d1")
	_, err := service.ListSessionFiles(t.Context(), req)
	wantCode(t, err, connect.CodeFailedPrecondition)
	ready := h.markWorkspaceReady(t, preparing)
	res, err := service.ListSessionFiles(t.Context(), req)
	if err != nil || res.Msg.Root != ready.Path {
		t.Fatalf("ready workspace %v, %v", res, err)
	}
}

func TestSessionFileIncompleteImage(t *testing.T) {
	h, owner, main := filesHarness(t, func(context.Context, string, *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		// Enough bytes to identify the raster format, one byte short of the
		// declared file size. Reject it before committing a successful status.
		file := &pb.SessionFilePreview{SizeBytes: 13, Data: []byte("GIF89a000000")}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: file}}, nil
	})
	res, _ := getFilePreview(t, h, owner, main.ID, "path=short")
	if res.StatusCode != http.StatusInternalServerError || res.Header.Get("Circus-Error-Reason") != "INTERNAL" || res.Header.Get("X-Circus-File-Size") != "" {
		t.Fatalf("inconsistent image response: %s %v", res.Status, res.Header)
	}
}

func checkSearchError(t *testing.T, err error, code connect.Code, reason string) {
	t.Helper()
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Code() != code || len(ce.Details()) != 1 {
		t.Fatalf("got %v, want %v %s", err, code, reason)
	}
	detail, _ := ce.Details()[0].Value()
	if info, ok := detail.(*errdetails.ErrorInfo); !ok || info.Domain != "circus" || info.Reason != reason {
		t.Fatalf("got %v, want %s", detail, reason)
	}
}

func TestSessionSearchErrors(t *testing.T) {
	h, owner, main := filesHarness(t, func(_ context.Context, device string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		names := q.GetSearchSessionFiles()
		if device != "d1" || names.GetRoot() != "/work" || names.GetRequest().GetSessionId() == "" {
			t.Errorf("unexpected search %v", q)
		}
		code := pb.DeviceQueryError_CODE_FILES_SEARCH_SUPERSEDED
		switch names.GetRequest().GetQuery() {
		case "old":
		case "missing":
			code = pb.DeviceQueryError_CODE_FILES_SEARCH_UNAVAILABLE
		default:
			t.Errorf("invalid query reached device: %v", q)
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: code}}}, nil
	})
	rpc := api.NewSessionFileServiceClient(owner.http, h.server.URL)
	for _, tc := range []struct {
		query  string
		code   connect.Code
		reason string
	}{
		{"old", connect.CodeAborted, "FILES_SEARCH_SUPERSEDED"},
		{"missing", connect.CodeFailedPrecondition, "FILES_SEARCH_UNAVAILABLE"},
		{" \t ", connect.CodeInvalidArgument, "FILES_INVALID_QUERY"},
		{strings.Repeat("界", 86), connect.CodeInvalidArgument, "FILES_INVALID_QUERY"},
	} {
		_, err := rpc.SearchSessionFiles(t.Context(), connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: main.ID, Query: tc.query}))
		checkSearchError(t, err, tc.code, tc.reason)
	}
	for _, bad := range []string{"a\nb", "a\rb", "a\x00b", "a\u2028b"} {
		_, nameErr := rpc.SearchSessionFiles(t.Context(), connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: main.ID, Query: bad}))
		_, patternErr := rpc.SearchSessionFileContents(t.Context(), connect.NewRequest(&pb.SearchSessionFileContentsRequest{SessionId: main.ID, Pattern: bad, Regex: true}))
		for _, err := range []error{nameErr, patternErr} {
			checkSearchError(t, err, connect.CodeInvalidArgument, "FILES_INVALID_QUERY")
			if err.(*connect.Error).Message() != "Search text cannot contain line breaks or NUL." {
				t.Fatal(err)
			}
		}
	}
	for _, pattern := range []string{"", strings.Repeat("界", 342), "abc\x00"} {
		_, err := rpc.SearchSessionFileContents(t.Context(), connect.NewRequest(&pb.SearchSessionFileContentsRequest{SessionId: main.ID, Pattern: pattern}))
		checkSearchError(t, err, connect.CodeInvalidArgument, "FILES_INVALID_QUERY")
	}
}

func TestSearchSessionAllowance(t *testing.T) {
	entered := make(chan struct{}, 8)
	release := make(chan struct{})
	h, owner, main := filesHarness(t, func(ctx context.Context, _ string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		switch {
		case q.GetListSessionFiles() != nil:
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_ListSessionFiles{ListSessionFiles: &pb.ListSessionFilesResponse{Root: "/work"}}}, nil
		case q.GetSearchSessionFileContents() != nil:
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_SearchSessionFileContents{SearchSessionFileContents: &pb.SearchSessionFileContentsResponse{Root: "/work"}}}, nil
		}
		if q.GetSearchSessionFiles().GetRequest().GetQuery() == "hold" {
			entered <- struct{}{}
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_SearchSessionFiles{SearchSessionFiles: &pb.SearchSessionFilesResponse{Root: "/work"}}}, nil
	})
	rpc := api.NewSessionFileServiceClient(owner.http, h.server.URL)
	ctx, cancel := context.WithCancel(wait.Ctx(t))
	defer cancel()
	done := make(chan error, 8)
	for i := range 8 {
		session := projectSession(t, h, main.ProjectID, "search-"+strconv.Itoa(i))
		go func() {
			_, err := rpc.SearchSessionFiles(ctx, connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: session.ID, Query: "hold"}))
			done <- err
		}()
	}
	for range 8 {
		wait.Recv(t, entered)
	}
	if _, err := rpc.ListSessionFiles(ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: main.ID})); err != nil {
		t.Fatal(err)
	}
	if _, err := rpc.SearchSessionFileContents(ctx, connect.NewRequest(&pb.SearchSessionFileContentsRequest{SessionId: "search-0", Pattern: "replace"})); err != nil {
		t.Fatal(err)
	}
	// The replacement has returned, but the earlier request still owns the slot.
	_, err := rpc.SearchSessionFiles(ctx, connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: main.ID, Query: "extra"}))
	checkSearchError(t, err, connect.CodeResourceExhausted, "FILES_BUSY")
	close(release)
	for range 8 {
		if err := wait.Recv(t, done); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := rpc.SearchSessionFiles(ctx, connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: main.ID, Query: "again"})); err != nil {
		t.Fatal(err)
	}
}
