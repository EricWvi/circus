package webapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
)

func (s *Service) registerMemory(mux *http.ServeMux) {
	// Most requests never use MemoryService. Build its Connect handlers
	// and admission state on the first request to keep idle servers small.
	handler := sync.OnceValue(s.memoryHandler)
	mux.HandleFunc("/"+circusv1connect.MemoryServiceName+"/", func(w http.ResponseWriter, r *http.Request) {
		handler().ServeHTTP(w, r)
	})
}

func (s *Service) memoryHandler() http.Handler {
	slots := &ledgerSlots{byUser: make(map[string]int), limit: maxLedgerRequests, perUser: maxLedgerRequestsPerUser}
	admit := connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			u, err := user(ctx)
			if err != nil {
				return nil, err
			}
			if !slots.take(u.ID) {
				return nil, busyError()
			}
			ctx.Value(ledgerAdmissionKey{}).(*ledgerAdmission).user = u.ID
			return next(ctx, req)
		}
	})
	_, h := circusv1connect.NewMemoryServiceHandler(s, connect.WithReadMaxBytes(maxLedgerRequestBytes),
		connect.WithSendMaxBytes(16<<20), connect.WithInterceptors(s.interceptor, admit))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		timeout := ledgerRequestTimeout
		switch r.URL.Path {
		case circusv1connect.MemoryServicePreviewMemoryImportProcedure, circusv1connect.MemoryServiceImportMemoryProcedure:
			timeout = memoryImportRequestTimeout
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		defer boundRequest(ctx, w)()
		limitBody(w, r, maxLedgerRequestBytes)
		admission := &ledgerAdmission{}
		defer func() {
			if admission.user != "" {
				slots.release(admission.user)
			}
		}()
		h.ServeHTTP(w, r.WithContext(context.WithValue(ctx, ledgerAdmissionKey{}, admission)))
	})
}

func (s *Service) memoryProject(ctx context.Context, id string) error {
	u, err := user(ctx)
	if err != nil {
		return err
	}
	if !ledger.ValidProjectID(id) {
		return invalidField("project_id", "invalid project id")
	}
	if _, err = s.st.GetProject(ctx, u.ID, id); errors.Is(err, store.ErrNotFound) {
		return connect.NewError(connect.CodeNotFound, errProjectNotFound)
	}
	if err != nil {
		return s.internal(ctx, "read memory project", err)
	}
	return nil
}

func (s *Service) ListMemoryFiles(ctx context.Context, req *connect.Request[pb.ListMemoryFilesRequest]) (*connect.Response[pb.ListMemoryFilesResponse], error) {
	id := req.Msg.GetProjectId()
	if err := s.memoryProject(ctx, id); err != nil {
		return nil, err
	}
	out := &pb.ListMemoryFilesResponse{}
	if s.memory != nil {
		head, files, err := s.memory.ListMemoryFiles(ctx, id)
		if err != nil {
			return nil, s.internal(ctx, "list memory files", err)
		}
		out.HeadCommit = head
		ids := make([]string, 0, len(files))
		for _, f := range files {
			ids = append(ids, f.SessionID)
			out.Files = append(out.Files, &pb.MemoryFile{Path: f.Path, SizeBytes: f.Size, Name: f.Name,
				Description: f.Description, Type: f.Type, UpdatedAtUnixMs: f.UpdatedAt, SessionId: f.SessionID})
		}
		names, err := s.snapshotSessionNames(ctx, id, ids)
		if err != nil {
			return nil, err
		}
		for _, f := range out.Files {
			f.SessionName = names[f.SessionId]
		}
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetMemoryFile(ctx context.Context, req *connect.Request[pb.GetMemoryFileRequest]) (*connect.Response[pb.GetMemoryFileResponse], error) {
	id, path, commit := req.Msg.GetProjectId(), req.Msg.GetPath(), req.Msg.GetCommit()
	if err := s.memoryProject(ctx, id); err != nil {
		return nil, err
	}
	if !memoryfmt.ValidName(path) {
		return nil, invalidField("path", "invalid memory file name")
	}
	if commit != "" && !validMemoryCommit(commit) {
		return nil, invalidField("commit", "commit must be 40 or 64 lowercase hexadecimal digits")
	}
	if s.memory == nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("memory file not found"))
	}
	read, content, err := s.memory.GetMemoryFile(ctx, id, path, commit)
	if errors.Is(err, store.ErrNotFound) {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("memory file not found"))
	}
	if err != nil {
		return nil, s.internal(ctx, "read memory file", err)
	}
	return connect.NewResponse(&pb.GetMemoryFileResponse{Commit: read, Content: string(content)}), nil
}

func (s *Service) ListMemoryHistory(ctx context.Context, req *connect.Request[pb.ListMemoryHistoryRequest]) (*connect.Response[pb.ListMemoryHistoryResponse], error) {
	id := req.Msg.GetProjectId()
	if err := s.memoryProject(ctx, id); err != nil {
		return nil, err
	}
	limit := req.Msg.GetPageSize()
	if limit > 100 {
		return nil, invalidField("page_size", "page size must be at most 100")
	}
	if limit == 0 {
		limit = 50
	}
	token := req.Msg.GetPageToken()
	out := &pb.ListMemoryHistoryResponse{}
	if s.memory == nil && token != "" {
		return nil, invalidField("page_token", "invalid memory history page token")
	}
	if s.memory != nil {
		entries, next, err := s.memory.ListMemoryHistory(ctx, id, token, int(limit))
		if errors.Is(err, ledger.ErrMemoryHistoryCursor) {
			return nil, invalidField("page_token", err.Error())
		}
		if err != nil {
			return nil, s.internal(ctx, "list memory history", err)
		}
		ids := make([]string, 0, len(entries))
		for _, entry := range entries {
			ids = append(ids, entry.SessionID)
			out.Commits = append(out.Commits, &pb.MemoryCommit{Commit: entry.ID, CommittedAtUnixMs: entry.CommittedAt,
				SessionId: entry.SessionID, Author: entry.Author, Summary: entry.Summary, ChangedPaths: entry.ChangedPaths})
		}
		names, err := s.snapshotSessionNames(ctx, id, ids)
		if err != nil {
			return nil, err
		}
		for _, c := range out.Commits {
			c.SessionName = names[c.SessionId]
		}
		out.NextPageToken = next
	}
	return connect.NewResponse(out), nil
}

// snapshotSessionNames resolves the distinct origins of one response. GetSessions
// skips missing and deleting sessions, while the Git history retains their ids.
func (s *Service) snapshotSessionNames(ctx context.Context, projectID string, ids []string) (map[string]string, error) {
	seen := make(map[string]bool, len(ids))
	distinct := ids[:0]
	for _, id := range ids {
		if id != "" && !seen[id] {
			seen[id] = true
			distinct = append(distinct, id)
		}
	}
	if len(distinct) == 0 {
		return nil, nil
	}
	sessions, err := s.st.GetSessions(ctx, distinct, s.now().UnixMilli())
	if err != nil {
		return nil, s.internal(ctx, "read snapshot session names", err)
	}
	names := make(map[string]string, len(sessions))
	for _, session := range sessions {
		if session.ProjectID == projectID {
			names[session.ID] = session.Name
		}
	}
	return names, nil
}

func validMemoryCommit(commit string) bool {
	return (len(commit) == 40 || len(commit) == 64) && strings.Trim(commit, "0123456789abcdef") == ""
}
