package webapi

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
)

const (
	maxLibraryUploadRequests   = 32
	maxLibraryDownloads        = 64
	maxLibraryDownloadsPerUser = 8
	maxLibraryManifests        = 2
	maxLibraryManifestsPerUser = 1
	libraryUploadLifetime      = 24 * time.Hour
	libraryUploadStall         = time.Minute
	libraryDownloadStall       = time.Minute
	libraryRPCTimeout          = 2 * time.Minute
	maxAttachmentRequestBytes  = 4 << 10
	// A path byte may take six bytes in JSON. Allow another 64 bytes per
	// file for the field names, decimal size, delimiters and framing.
	maxLibraryManifestBytes = store.MaxLibraryFiles*(6*store.MaxLibraryPathBytes+64) +
		6*store.MaxLibraryNameBytes + 128
)

type LibraryConfig struct {
	Store            store.Store
	Objects          objstore.Store
	SpoolDir         string
	Quota            int64
	DiskReserveBytes int64
	Now              func() time.Time
	Logger           *slog.Logger
	StorageChanged   func(string)
}

// Library owns the upload slots, the object lock registry and the transfer
// handlers for one control plane.
type Library struct {
	cfg             LibraryConfig
	keys            libraryKeyLocks
	uploads         ledgerSlots
	downloads       ledgerSlots
	manifests       ledgerSlots
	disk            libraryDisk
	deviceLibrary   DeviceLibrary
	failedTransfers sync.Map // transfer ID to store.LibraryLinkUpload
	pinsMu          sync.Mutex
	pins            map[store.LibraryObjectKey]int
	uploadStall     time.Duration
	downloadStall   time.Duration
}

func NewLibrary(cfg LibraryConfig) *Library {
	return &Library{
		cfg: cfg, pins: make(map[store.LibraryObjectKey]int), disk: newLibraryDisk(cfg),
		uploads:   ledgerSlots{limit: maxLibraryUploadRequests, perUser: store.MaxLibraryUploads, byUser: make(map[string]int)},
		downloads: ledgerSlots{limit: maxLibraryDownloads, perUser: maxLibraryDownloadsPerUser, byUser: make(map[string]int)},
		manifests: ledgerSlots{limit: maxLibraryManifests, perUser: maxLibraryManifestsPerUser, byUser: make(map[string]int)},
		keys:      libraryKeyLocks{active: make(map[store.LibraryObjectKey]*libraryKeyLock)}, uploadStall: libraryUploadStall, downloadStall: libraryDownloadStall,
	}
}

var _ circusv1connect.LibraryServiceHandler = (*Library)(nil)

// Register serves Connect metadata calls and HTTP streaming transfers.
func (l *Library) Register(mux *http.ServeMux, webAuth *auth.WebService) {
	path, handler := circusv1connect.NewLibraryServiceHandler(l, connect.WithReadMaxBytes(maxAttachmentRequestBytes))
	mux.Handle(path, l.libraryRPC(handler, webAuth, maxAttachmentRequestBytes, false))
	_, manifest := circusv1connect.NewLibraryServiceHandler(l, connect.WithReadMaxBytes(maxLibraryManifestBytes),
		connect.WithCodec(libraryManifestCodec("proto")), connect.WithCodec(libraryManifestCodec("json")))
	mux.Handle(circusv1connect.LibraryServiceCreateFolderUploadProcedure, l.libraryRPC(manifest, webAuth, maxLibraryManifestBytes, true))
	upload := func(handler http.HandlerFunc) http.Handler {
		next := webAuth.RequireWeb(handler)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Send early refusals without reading the body. net/http can
			// still try to drain after writing, so bound that read too.
			if r.ProtoMajor == 1 {
				w.Header().Set("Connection", "close")
				defer func() {
					if w.Header().Get("Connection") == "close" {
						_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(unreadBodyGrace))
					}
				}()
			}
			next.ServeHTTP(w, r)
		})
	}
	download := func(handler http.HandlerFunc) http.Handler {
		return withStreamWriter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			u, _ := auth.WebUser(r.Context())
			if id := r.PathValue("item"); id != "" {
				if err := store.CheckLibraryID(id, "lib_"); err != nil {
					l.httpError(w, r, err)
					return
				}
			}
			if !l.downloads.take(u.ID) {
				l.httpError(w, r, errLibraryDownloadLimit)
				return
			}
			defer l.downloads.release(u.ID)
			if err := l.checkBackend(r.Context()); err != nil {
				l.httpError(w, r, err)
				return
			}
			handler.ServeHTTP(w, r)
		}), l.downloadStall)
	}
	mux.Handle("PUT /v1/sessions/{session}/attachments/files", upload(l.putAttachment))
	mux.Handle("PUT /v1/attachments/files", upload(l.putAttachment))
	const attachmentPath = "GET /v1/sessions/{session}/attachments/{attachment}"
	mux.Handle(attachmentPath, webAuth.RequireWeb(download(l.attachmentDownload(l.downloadFile))))
	mux.Handle(attachmentPath+"/files", webAuth.RequireWeb(download(l.attachmentDownload(l.downloadFolderFile))))
	mux.Handle(attachmentPath+"/zip", webAuth.RequireWeb(download(l.attachmentDownload(l.downloadZip))))
	mux.Handle(attachmentPath+"/preview", previewHeaders(webAuth.RequireWeb(previewHeaders(download(l.attachmentDownload(l.previewFile))))))
	mux.Handle("PUT /v1/library/files", upload(l.putFile))
	mux.Handle("PUT /v1/library/uploads/{upload}/files", upload(l.putUploadFile))
	mux.Handle("GET /v1/library/items/{item}", webAuth.RequireWeb(download(l.downloadFile)))
	mux.Handle("GET /v1/library/items/{item}/files", webAuth.RequireWeb(download(l.downloadFolderFile)))
	mux.Handle("GET /v1/library/items/{item}/zip", webAuth.RequireWeb(download(l.downloadZip)))
	// Browser auth sets no-store on admission. Apply the preview headers
	// again after auth so both admitted requests and early refusals have them.
	preview := webAuth.RequireWeb(previewHeaders(download(l.previewFile)))
	mux.Handle("GET /v1/library/items/{item}/preview", previewHeaders(preview))
}

// libraryRPC authenticates and admits the request before Connect reads or
// decompresses it. The manifest slot includes decoding and writing the reply.
func (l *Library) libraryRPC(next http.Handler, webAuth *auth.WebService, limit int, manifest bool) http.Handler {
	errs := connect.NewErrorWriter()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), libraryRPCTimeout)
		defer cancel()
		defer boundRequest(ctx, w)()
		ctx, err := webAuth.RequireBrowserContext(ctx, r.Header)
		if err != nil {
			if errors.Is(err, store.ErrBusy) || errors.Is(err, store.ErrDiskFull) {
				err = l.rpcError(ctx, err)
			}
			refuse(errs, w, r, err)
			return
		}
		u, _ := user(ctx)
		if manifest {
			taken, userFull := l.manifests.tryTake(u.ID)
			if !taken {
				err := libraryLimitError(ledgerBusy, errors.New("server is busy; retry"))
				if userFull {
					err = libraryLimitError("TOO_MANY_UPLOADS", errLibraryUploadRequests)
				}
				refuse(errs, w, r, err)
				return
			}
			defer l.manifests.release(u.ID)
		}
		if err := l.checkBackend(ctx); err != nil {
			refuse(errs, w, r, l.rpcError(ctx, err))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		limitBody(w, r, limit)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (l *Library) checkBackend(ctx context.Context) error {
	if backend, ok := l.cfg.Objects.(interface{ Check(context.Context) error }); ok {
		return backend.Check(ctx)
	}
	return nil
}

func libraryLimitError(reason string, err error) error {
	out := connect.NewError(connect.CodeResourceExhausted, err)
	if detail, e := connect.NewErrorDetail(&errdetails.ErrorInfo{Domain: errorDomain, Reason: reason}); e == nil {
		out.AddDetail(detail)
	}
	return out
}

func (l *Library) rpcError(ctx context.Context, err error) error {
	var missing *store.MissingLibraryFile
	switch {
	case errors.Is(err, store.ErrInvalid):
		return connect.NewError(connect.CodeInvalidArgument, err)
	case errors.Is(err, store.ErrAttachmentLimit), errors.Is(err, store.ErrPendingAttachmentLimit):
		return libraryLimitError("TOO_MANY_ATTACHMENTS", err)
	case errors.Is(err, store.ErrAttachmentCleared):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, errors.New("Library entry not found"))
	case errors.Is(err, store.ErrStorageFull):
		return libraryLimitError("STORAGE_FULL", err)
	case errors.Is(err, store.ErrLibraryUploadLimit):
		return libraryLimitError("TOO_MANY_UPLOADS", err)
	case errors.Is(err, store.ErrLibraryItemLimit):
		return libraryLimitError("TOO_MANY_ITEMS", err)
	case errors.Is(err, store.ErrDiskFull):
		return libraryLimitError("DISK_FULL", store.ErrDiskFull)
	case errors.Is(err, store.ErrBusy):
		return busyError()
	case errors.Is(err, objstore.ErrUnavailable):
		return connect.NewError(connect.CodeUnavailable, objstore.ErrUnavailable)
	case errors.As(err, &missing):
		return connect.NewError(connect.CodeFailedPrecondition, missing)
	default:
		return (&Service{logger: l.cfg.Logger}).internal(ctx, "library", err)
	}
}

func libraryProtoItem(item store.LibraryItem) *pb.LibraryItem {
	kind := pb.LibraryItem_KIND_FILE
	if item.Kind == store.LibraryFolder {
		kind = pb.LibraryItem_KIND_FOLDER
	}
	out := &pb.LibraryItem{Source: item.Source, Version: item.Version, LatestVersion: item.LatestVersion, ClearedAtUnixMs: item.ClearedAt, ItemId: item.ID, Name: item.Name, Kind: kind, SizeBytes: item.Size,
		FileCount: uint32(item.FileCount), CreatedAtUnixMs: item.CreatedAt, SourceSessionId: item.SourceSessionID}
	for _, v := range item.Versions {
		out.Versions = append(out.Versions, &pb.AttachmentVersion{Version: v.Version, SizeBytes: v.Size, CreatedAtUnixMs: v.CreatedAt, FileCount: uint32(v.FileCount)})
	}
	return out
}

func libraryID(prefix string) (string, error) {
	id, err := newID()
	return prefix + id, err
}

func (l *Library) GetStorageUsage(ctx context.Context, _ *connect.Request[pb.GetStorageUsageRequest]) (*connect.Response[pb.GetStorageUsageResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	usage, err := l.cfg.Store.GetStorageUsage(ctx, u.ID, l.cfg.Now().UnixMilli())
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	return connect.NewResponse(&pb.GetStorageUsageResponse{QuotaBytes: l.cfg.Quota, SessionBytes: usage.SessionBytes,
		AttachmentBytes: usage.AttachmentBytes, FileBytes: usage.FileBytes, UploadBytes: usage.UploadBytes}), nil
}

func libraryPage(size uint32, defaultSize int) (int, error) {
	if size > store.MaxLibraryPageSize {
		return 0, invalidField("page_size", "page size exceeds 1000")
	}
	if size == 0 {
		return defaultSize, nil
	}
	return int(size), nil
}

func encodeLibraryCursor(value int64, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(value, 10) + ":" + id))
}

func decodeLibraryCursor(token, prefix string) (*store.LibraryCursor, error) {
	if token == "" {
		return nil, nil
	}
	invalid := invalidField("page_token", "invalid page token")
	if len(token) > 2*store.MaxIDBytes {
		return nil, invalid
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return nil, invalid
	}
	ts, id, _ := strings.Cut(string(raw), ":")
	value, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || store.CheckID("cursor id", id) != nil ||
		(prefix != "" && store.CheckLibraryID(id, prefix) != nil) || (prefix == "" && value < 0) {
		return nil, invalid
	}
	return &store.LibraryCursor{Value: value, ID: id}, nil
}

func (l *Library) ListLibraryItems(ctx context.Context, req *connect.Request[pb.ListLibraryItemsRequest]) (*connect.Response[pb.ListLibraryItemsResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	limit, err := libraryPage(req.Msg.GetPageSize(), 100)
	if err != nil {
		return nil, err
	}
	after, err := decodeLibraryCursor(req.Msg.GetPageToken(), "lib_")
	if err != nil {
		return nil, err
	}
	items, err := l.cfg.Store.ListLibraryItems(ctx, u.ID, after, limit+1)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	out := &pb.ListLibraryItemsResponse{}
	for _, item := range items[:min(limit, len(items))] {
		out.Items = append(out.Items, libraryProtoItem(item))
	}
	if len(items) > limit {
		last := items[limit-1]
		out.NextPageToken = encodeLibraryCursor(last.CreatedAt, last.ID)
	}
	return connect.NewResponse(out), nil
}

func (l *Library) GetLibraryItem(ctx context.Context, req *connect.Request[pb.GetLibraryItemRequest]) (*connect.Response[pb.GetLibraryItemResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetItemId()
	if err := store.CheckLibraryID(id, "lib_"); err != nil {
		return nil, invalidField("item_id", err.Error())
	}
	item, err := l.cfg.Store.GetLibraryItem(ctx, u.ID, id)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	return connect.NewResponse(&pb.GetLibraryItemResponse{Item: libraryProtoItem(item)}), nil
}

func (l *Library) ListFolderEntries(ctx context.Context, req *connect.Request[pb.ListFolderEntriesRequest]) (*connect.Response[pb.ListFolderEntriesResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id, directory := req.Msg.GetItemId(), req.Msg.GetDirectory()
	if req.Msg.GetSessionId() != "" {
		item, err := l.resolveAttachment(ctx, u.ID, req.Msg.GetSessionId(), id, req.Msg.GetVersion())
		if err != nil {
			return nil, l.rpcError(ctx, err)
		}
		id = item.ContentID()
	} else if err := store.CheckLibraryID(id, "lib_"); err != nil {
		return nil, invalidField("item_id", err.Error())
	}
	if directory != "" {
		if err := store.CheckLibraryPath(directory); err != nil {
			return nil, invalidField("directory", err.Error())
		}
	}
	limit, err := libraryPage(req.Msg.GetPageSize(), 200)
	if err != nil {
		return nil, err
	}
	after, err := libraryFolderCursor(req.Msg.GetPageToken())
	if err != nil {
		return nil, err
	}
	entries, err := l.cfg.Store.ListLibraryEntries(ctx, u.ID, id, directory, after, limit+1)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	out := &pb.ListFolderEntriesResponse{}
	for _, entry := range entries[:min(limit, len(entries))] {
		out.Entries = append(out.Entries, libraryProtoEntry(entry))
	}
	if len(entries) > limit {
		out.NextPageToken = encodeLibraryFolderCursor(out.Entries[limit-1].Name)
	}
	return connect.NewResponse(out), nil
}

func libraryFolderCursor(token string) (string, error) {
	if token == "" {
		return "", nil
	}
	if len(token) > base64.RawURLEncoding.EncodedLen(store.MaxLibraryNameBytes) {
		return "", invalidField("page_token", "invalid page token")
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || store.CheckLibraryName(string(raw)) != nil {
		return "", invalidField("page_token", "invalid page token")
	}
	return string(raw), nil
}

func encodeLibraryFolderCursor(name string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(name))
}

func libraryProtoEntry(entry store.LibraryEntry) *pb.FolderEntry {
	name := entry.Path[strings.LastIndexByte(entry.Path, '/')+1:]
	return &pb.FolderEntry{Name: name, Path: entry.Path, Directory: entry.Directory,
		SizeBytes: entry.Size, FileCount: uint32(entry.FileCount), Sha256: entry.SHA256}
}

func (l *Library) RenameLibraryItem(ctx context.Context, req *connect.Request[pb.RenameLibraryItemRequest]) (*connect.Response[pb.RenameLibraryItemResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id, name := req.Msg.GetItemId(), req.Msg.GetName()
	if err := store.CheckLibraryID(id, "lib_"); err != nil {
		return nil, invalidField("item_id", err.Error())
	}
	if err := store.CheckLibraryName(name); err != nil {
		return nil, invalidField("name", err.Error())
	}
	item, err := l.cfg.Store.RenameLibraryItem(ctx, u.ID, id, name)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	return connect.NewResponse(&pb.RenameLibraryItemResponse{Item: libraryProtoItem(item)}), nil
}

func (l *Library) DeleteLibraryItem(ctx context.Context, req *connect.Request[pb.DeleteLibraryItemRequest]) (*connect.Response[pb.DeleteLibraryItemResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetItemId()
	if err := store.CheckLibraryID(id, "lib_"); err != nil {
		return nil, invalidField("item_id", err.Error())
	}
	freed, err := l.cfg.Store.DeleteLibraryItem(ctx, u.ID, id, l.cfg.Now().UnixMilli())
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	if freed > 0 {
		l.cfg.StorageChanged(u.ID)
	}
	return connect.NewResponse(&pb.DeleteLibraryItemResponse{}), nil
}

func (l *Library) CreateFolderUpload(ctx context.Context, req *connect.Request[pb.CreateFolderUploadRequest]) (*connect.Response[pb.CreateFolderUploadResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	declared := req.Msg.GetFiles()
	if len(declared) == 0 || len(declared) > store.MaxLibraryFiles {
		return nil, invalidField("files", "a folder must contain 1–10000 files")
	}
	if err := store.CheckLibraryName(req.Msg.GetName()); err != nil {
		return nil, invalidField("name", err.Error())
	}
	files := make([]store.LibraryFileSpec, len(declared))
	for i, f := range declared {
		if size := f.GetSizeBytes(); size < 0 || size > store.MaxLibraryFileBytes {
			return nil, invalidField(fmt.Sprintf("files[%d].size_bytes", i), "file size must be between 0 and 2 GiB")
		}
		files[i] = store.LibraryFileSpec{Path: f.GetPath(), Size: f.GetSizeBytes()}
	}
	total, i, err := store.CheckLibraryFiles(files)
	if err != nil {
		return nil, invalidField(fmt.Sprintf("files[%d].path", i), err.Error())
	}
	id, err := libraryID("upl_")
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	var expiry int64
	err = l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := l.cfg.Now()
		expiry = now.Add(store.LibraryUploadIdle).UnixMilli()
		return tx.CreateLibraryUpload(ctx, store.LibraryUpload{ID: id, UserID: u.ID, Name: req.Msg.GetName(),
			AttachmentSessionID: req.Msg.AttachmentSessionId, ExpiresAt: now.Add(libraryUploadLifetime).UnixMilli(), Files: files}, l.cfg.Quota, now.UnixMilli())
	})
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	if total > 0 {
		l.cfg.StorageChanged(u.ID)
	}
	return connect.NewResponse(&pb.CreateFolderUploadResponse{UploadId: id, ExpiresAtUnixMs: expiry}), nil
}

func (l *Library) CommitFolderUpload(ctx context.Context, req *connect.Request[pb.CommitFolderUploadRequest]) (*connect.Response[pb.CommitFolderUploadResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetUploadId()
	if err := store.CheckLibraryID(id, "upl_"); err != nil {
		return nil, invalidField("upload_id", err.Error())
	}
	itemID, err := libraryID("lib_")
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	var item store.LibraryItem
	var refused error
	err = l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var e error
		item, e = tx.CommitLibraryUpload(ctx, u.ID, id, itemID, l.cfg.Now().UnixMilli())
		var missing *store.MissingLibraryFile
		if errors.As(e, &missing) || errors.Is(e, store.ErrLibraryItemLimit) {
			refused = e
			return nil // Commit the idle-deadline extension for this attempt.
		}
		return e
	})
	if err == nil {
		err = refused
	}
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	return connect.NewResponse(&pb.CommitFolderUploadResponse{Item: libraryProtoItem(item)}), nil
}

func (l *Library) AbortFolderUpload(ctx context.Context, req *connect.Request[pb.AbortFolderUploadRequest]) (*connect.Response[pb.AbortFolderUploadResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetUploadId()
	if err := store.CheckLibraryID(id, "upl_"); err != nil {
		return nil, invalidField("upload_id", err.Error())
	}
	var freed int64
	err = l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var e error
		freed, e = tx.AbortLibraryUpload(ctx, u.ID, id, l.cfg.Now().UnixMilli())
		return e
	})
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	if freed > 0 {
		l.cfg.StorageChanged(u.ID)
	}
	return connect.NewResponse(&pb.AbortFolderUploadResponse{}), nil
}

func (l *Library) ListSessionStorage(ctx context.Context, req *connect.Request[pb.ListSessionStorageRequest]) (*connect.Response[pb.ListSessionStorageResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	limit, err := libraryPage(req.Msg.GetPageSize(), 100)
	if err != nil {
		return nil, err
	}
	after, err := decodeLibraryCursor(req.Msg.GetPageToken(), "")
	if err != nil {
		return nil, err
	}
	rows, err := l.cfg.Store.ListLibrarySessions(ctx, u.ID, after, limit+1)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	out := &pb.ListSessionStorageResponse{}
	for _, row := range rows[:min(limit, len(rows))] {
		stage := pb.SessionStorage_STAGE_ACTIVE
		switch row.StorageStage {
		case store.StoragePacked:
			stage = pb.SessionStorage_STAGE_PACKED
		case store.StorageCleared:
			stage = pb.SessionStorage_STAGE_CLEARED
		}
		out.Sessions = append(out.Sessions, &pb.SessionStorage{SessionId: row.ID, ProjectId: row.ProjectID, Title: row.Title,
			ParentSessionId: row.ParentSessionID, Name: row.Name,
			AttachmentBytes: row.AttachmentBytes, TranscriptBytes: row.TranscriptBytes, LastActivityAtUnixMs: row.LastActivityAt, Stage: stage})
	}
	if len(rows) > limit {
		last := rows[limit-1]
		out.NextPageToken = encodeLibraryCursor(last.TranscriptBytes+last.AttachmentBytes, last.ID)
	}
	return connect.NewResponse(out), nil
}
