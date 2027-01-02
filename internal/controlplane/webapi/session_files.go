package webapi

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strconv"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/preview"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
)

type fileFailure struct {
	code   connect.Code
	reason string
}

func (f fileFailure) rpcError() error {
	return f.rpcMessage(f.reason)
}

func (f fileFailure) rpcMessage(message string) error {
	err := connect.NewError(f.code, errors.New(message))
	detail, _ := connect.NewErrorDetail(&errdetails.ErrorInfo{Domain: errorDomain, Reason: f.reason})
	err.AddDetail(detail)
	return err
}

func (f fileFailure) refuse(w http.ResponseWriter) {
	status := http.StatusInternalServerError
	switch f.code {
	case connect.CodeInvalidArgument:
		status = http.StatusBadRequest
	case connect.CodeNotFound:
		status = http.StatusNotFound
	case connect.CodeFailedPrecondition, connect.CodeAborted:
		status = http.StatusConflict
	case connect.CodePermissionDenied:
		status = http.StatusForbidden
	case connect.CodeResourceExhausted:
		status = http.StatusTooManyRequests
	case connect.CodeUnavailable:
		status = http.StatusServiceUnavailable
	}
	switch f {
	case filesTooLarge:
		status = http.StatusRequestEntityTooLarge
	case filesNotRegular:
		status = http.StatusUnsupportedMediaType
	}
	libraryRefuse(w, status, f.reason, f.reason)
}

var (
	filesOffline    = fileFailure{connect.CodeUnavailable, "FILES_DEVICE_OFFLINE"}
	filesTimeout    = fileFailure{connect.CodeUnavailable, "FILES_TIMEOUT"}
	filesInvalid    = fileFailure{connect.CodeInvalidArgument, "FILES_INVALID_PATH"}
	filesBusy       = fileFailure{connect.CodeResourceExhausted, "FILES_BUSY"}
	filesNotRegular = fileFailure{connect.CodeInvalidArgument, "FILES_NOT_REGULAR"}
	filesTooLarge   = fileFailure{connect.CodeResourceExhausted, "FILES_TOO_LARGE"}
	filesChanged    = fileFailure{connect.CodeAborted, "FILES_CHANGED"}
	filesInternal   = fileFailure{connect.CodeInternal, "INTERNAL"}
)

func (s *Service) sessionFileTarget(ctx context.Context, userID, id string) (device, root string, failure *fileFailure) {
	return s.sessionReadTarget(ctx, userID, id, "FILES_")
}

func (s *Service) sessionReadTarget(ctx context.Context, userID, id, prefix string) (device, root string, failure *fileFailure) {
	sess, err := s.st.GetSessionIncludingDraft(ctx, id, s.now().UnixMilli())
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return "", "", &filesInternal
	}
	if err != nil || sess.UserID != userID || sess.Deleting {
		return "", "", &fileFailure{connect.CodeNotFound, "NOT_FOUND"}
	}
	if sess.ParentSessionID != "" {
		return "", "", &fileFailure{connect.CodeInvalidArgument, prefix + "MAIN_SESSION_ONLY"}
	}
	if sess.ArchivedAt != 0 {
		return "", "", &fileFailure{connect.CodeFailedPrecondition, prefix + "SESSION_ARCHIVED"}
	}
	online, err := s.online(ctx, userID)
	if err != nil || !online[sess.DeviceID] {
		return "", "", &fileFailure{connect.CodeUnavailable, prefix + "DEVICE_OFFLINE"}
	}
	root, ready := sessions.ReadyDirectory(ctx, s.st, sess)
	if !ready {
		return "", "", &fileFailure{connect.CodeFailedPrecondition, prefix + "FOLDER_NOT_READY"}
	}
	return sess.DeviceID, root, nil
}

func (s *Service) sessionFiles(ctx context.Context, userID, id, path string, list bool) (*pb.DeviceQueryResult, *fileFailure) {
	if !wire.ValidSessionFilePath(path, list) {
		return nil, &filesInvalid
	}
	device, root, failure := s.sessionFileTarget(ctx, userID, id)
	if failure != nil {
		return nil, failure
	}
	target := &pb.SessionFileQuery{Root: root, Path: path}
	q := &pb.DeviceQuery{}
	if list {
		q.Query = &pb.DeviceQuery_ListSessionFiles{ListSessionFiles: target}
	} else {
		q.Query = &pb.DeviceQuery_PreviewSessionFile{PreviewSessionFile: target}
	}
	result, err := s.query(ctx, device, q)
	if failure := fileQueryFailure(result, err); failure != nil {
		return nil, failure
	}
	if list && result.GetListSessionFiles() != nil || !list && result.GetPreviewSessionFile() != nil {
		return result, nil
	}
	return nil, &filesInternal
}

func fileQueryFailure(result *pb.DeviceQueryResult, err error) *fileFailure {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return &filesTimeout
	case errors.Is(err, gateway.ErrDeviceOffline), errors.Is(err, gateway.ErrQueryLinkClosed), errors.Is(err, gateway.ErrQueryUnsupported):
		return &filesOffline
	case errors.Is(err, gateway.ErrQueryBusy):
		return &filesBusy
	case err != nil:
		return &filesInternal
	case result.GetError() == nil:
		return nil
	}
	switch result.GetError().Code {
	case pb.DeviceQueryError_CODE_BUSY:
		return &filesBusy
	case pb.DeviceQueryError_CODE_SHUTTING_DOWN, pb.DeviceQueryError_CODE_UNSUPPORTED:
		return &filesOffline
	case pb.DeviceQueryError_CODE_FILES_TIMEOUT:
		return &filesTimeout
	case pb.DeviceQueryError_CODE_FILES_INVALID_PATH:
		return &filesInvalid
	case pb.DeviceQueryError_CODE_FILES_NOT_FOUND:
		return &fileFailure{connect.CodeNotFound, "FILES_PATH_NOT_FOUND"}
	case pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY:
		return &fileFailure{connect.CodeInvalidArgument, "FILES_NOT_DIRECTORY"}
	case pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED:
		return &fileFailure{connect.CodePermissionDenied, "FILES_PERMISSION_DENIED"}
	case pb.DeviceQueryError_CODE_FILES_NOT_REGULAR:
		return &filesNotRegular
	default:
		return &filesInternal
	}
}

func (s *Service) ListSessionFiles(ctx context.Context, req *connect.Request[pb.ListSessionFilesRequest]) (*connect.Response[pb.ListSessionFilesResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if !s.takeDeviceQuery(u.ID) {
		return nil, filesBusy.rpcError()
	}
	defer s.releaseDeviceQuery(u.ID)
	result, failure := s.sessionFiles(ctx, u.ID, req.Msg.SessionId, req.Msg.Path, true)
	if failure != nil {
		return nil, failure.rpcError()
	}
	return connect.NewResponse(result.GetListSessionFiles()), nil
}

// RegisterSessionFilePreview registers browser-authenticated previews and
// downloads. Both follow links in absolute paths and working-directory paths.
func (s *Service) RegisterSessionFilePreview(mux *http.ServeMux, webAuth *auth.WebService) {
	next := withStreamWriter(http.HandlerFunc(s.previewSessionFile), libraryDownloadStall)
	mux.Handle("GET /v1/sessions/{session}/files/preview", previewHeadersWithCache(webAuth.RequireWeb(next), "no-store"))
	download := withStreamWriter(http.HandlerFunc(s.downloadSessionFile), libraryDownloadStall)
	mux.Handle("GET /v1/sessions/{session}/files/download", webAuth.RequireWeb(download))
}

func (s *Service) previewSessionFile(w http.ResponseWriter, r *http.Request) {
	path, err := libraryQuery(r, "path")
	if err != nil {
		filesInvalid.refuse(w)
		return
	}
	u, _ := auth.WebUser(r.Context())
	if !s.takeDeviceQuery(u.ID) {
		filesBusy.refuse(w)
		return
	}
	defer s.releaseDeviceQuery(u.ID)
	result, failure := s.sessionFiles(r.Context(), u.ID, r.PathValue("session"), path, false)
	if failure != nil {
		if failure == &filesNotRegular {
			http.Error(w, errPreviewBinary.Error(), http.StatusUnsupportedMediaType)
			return
		}
		failure.refuse(w)
		return
	}
	file := result.GetPreviewSessionFile()
	body := bytes.NewReader(file.Data)
	prefix, err := preview.Inspect(body, file.SizeBytes)
	if err != nil || prefix.Raster != "" && file.SizeBytes <= preview.MaxImageBytes && int64(len(file.Data)) != file.SizeBytes {
		filesInternal.refuse(w)
		return
	}
	w.Header().Set("X-Circus-File-Size", strconv.FormatInt(file.SizeBytes, 10))
	if err := writePreview(w, r, prefix, body, file.SizeBytes); err != nil {
		panic(http.ErrAbortHandler)
	}
}

const maxUserSearchSessions = 8

// Count distinct sessions so a replacement can always reach the daemon.
// Overlapping RPCs for the same session release the slot only once.
func (s *Service) takeSearch(user, session string) bool {
	s.deviceQueryMu.Lock()
	defer s.deviceQueryMu.Unlock()
	active := s.fileSearches[user]
	if active == nil {
		active = make(map[string]int)
		s.fileSearches[user] = active
	}
	if active[session] == 0 && len(active) >= maxUserSearchSessions {
		return false
	}
	active[session]++
	return true
}

func (s *Service) releaseSearch(user, session string) {
	s.deviceQueryMu.Lock()
	defer s.deviceQueryMu.Unlock()
	active := s.fileSearches[user]
	if active[session]--; active[session] == 0 {
		delete(active, session)
	}
	if len(active) == 0 {
		delete(s.fileSearches, user)
	}
}

var filesInvalidQuery = fileFailure{connect.CodeInvalidArgument, "FILES_INVALID_QUERY"}

func (s *Service) searchSession(ctx context.Context, id string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	device, root, failure := s.sessionFileTarget(ctx, u.ID, id)
	if failure != nil {
		return nil, failure.rpcError()
	}
	if message := wire.FileSearchInputError(q); message != "" {
		return nil, filesInvalidQuery.rpcMessage(message)
	}
	if !s.takeSearch(u.ID, id) {
		return nil, filesBusy.rpcError()
	}
	defer s.releaseSearch(u.ID, id)
	if names := q.GetSearchSessionFiles(); names != nil {
		names.Root = root
	} else {
		q.GetSearchSessionFileContents().Root = root
	}
	result, err := s.query(ctx, device, q)
	if err == nil {
		switch result.GetError().GetCode() {
		case pb.DeviceQueryError_CODE_FILES_INVALID_QUERY:
			if message := result.GetError().Message; message != "" {
				return nil, filesInvalidQuery.rpcMessage(message)
			}
			return nil, filesInvalidQuery.rpcError()
		case pb.DeviceQueryError_CODE_FILES_SEARCH_UNAVAILABLE:
			return nil, fileFailure{connect.CodeFailedPrecondition, "FILES_SEARCH_UNAVAILABLE"}.rpcError()
		case pb.DeviceQueryError_CODE_FILES_SEARCH_SUPERSEDED:
			return nil, fileFailure{connect.CodeAborted, "FILES_SEARCH_SUPERSEDED"}.rpcError()
		}
	}
	if failure := fileQueryFailure(result, err); failure != nil {
		return nil, failure.rpcError()
	}
	return result, nil
}

func (s *Service) SearchSessionFiles(ctx context.Context, req *connect.Request[pb.SearchSessionFilesRequest]) (*connect.Response[pb.SearchSessionFilesResponse], error) {
	result, err := s.searchSession(ctx, req.Msg.SessionId, &pb.DeviceQuery{Query: &pb.DeviceQuery_SearchSessionFiles{
		SearchSessionFiles: &pb.SearchSessionFilesQuery{Request: req.Msg},
	}})
	if err != nil {
		return nil, err
	}
	if result.GetSearchSessionFiles() == nil {
		return nil, filesInternal.rpcError()
	}
	return connect.NewResponse(result.GetSearchSessionFiles()), nil
}

func (s *Service) SearchSessionFileContents(ctx context.Context, req *connect.Request[pb.SearchSessionFileContentsRequest]) (*connect.Response[pb.SearchSessionFileContentsResponse], error) {
	result, err := s.searchSession(ctx, req.Msg.SessionId, &pb.DeviceQuery{Query: &pb.DeviceQuery_SearchSessionFileContents{
		SearchSessionFileContents: &pb.SearchSessionFileContentsQuery{Request: req.Msg},
	}})
	if err != nil {
		return nil, err
	}
	if result.GetSearchSessionFileContents() == nil {
		return nil, filesInternal.rpcError()
	}
	return connect.NewResponse(result.GetSearchSessionFileContents()), nil
}
