package webapi

import (
	"context"
	"net/http"
	"strconv"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
)

func (l *Library) ListAttachments(ctx context.Context, r *connect.Request[pb.ListAttachmentsRequest]) (*connect.Response[pb.ListAttachmentsResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	limit, err := libraryPage(r.Msg.GetPageSize(), 100)
	if err != nil {
		return nil, err
	}
	after, err := decodeLibraryCursor(r.Msg.GetPageToken(), "att_")
	if err != nil {
		return nil, err
	}
	items, err := l.cfg.Store.ListAttachments(ctx, u.ID, r.Msg.GetSessionId(), after, limit+1)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	out := &pb.ListAttachmentsResponse{}
	for _, item := range items[:min(limit, len(items))] {
		out.Attachments = append(out.Attachments, libraryProtoItem(item))
	}
	if len(items) > limit {
		last := items[limit-1]
		out.NextPageToken = encodeLibraryCursor(last.CreatedAt, last.ID)
	}
	return connect.NewResponse(out), nil
}

func (l *Library) GetAttachment(ctx context.Context, r *connect.Request[pb.GetAttachmentRequest]) (*connect.Response[pb.GetAttachmentResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if r.Msg.GetSessionId() == "" {
		return nil, invalidField("session_id", "session required")
	}
	v, err := l.cfg.Store.GetAttachment(ctx, u.ID, r.Msg.GetSessionId(), r.Msg.GetAttachmentId(), r.Msg.GetVersion())
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	return connect.NewResponse(&pb.GetAttachmentResponse{Attachment: libraryProtoItem(v)}), nil
}

func (l *Library) copyItem(ctx context.Context, c store.AttachmentCopy) (*pb.LibraryItem, error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	prefix := "att_"
	if c.Save {
		prefix = "lib_"
	}
	id, err := libraryID(prefix)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	c.UserID, c.NewID, c.Now, c.Quota = u.ID, id, l.cfg.Now().UnixMilli(), l.cfg.Quota
	item, err := l.cfg.Store.CopyAttachment(ctx, c)
	if err != nil {
		return nil, l.rpcError(ctx, err)
	}
	l.cfg.StorageChanged(u.ID)
	return libraryProtoItem(item), nil
}

func (l *Library) CopyLibraryAttachment(ctx context.Context, r *connect.Request[pb.CopyLibraryAttachmentRequest]) (*connect.Response[pb.CopyLibraryAttachmentResponse], error) {
	item, err := l.copyItem(ctx, store.AttachmentCopy{SessionID: r.Msg.GetSessionId(), ID: r.Msg.GetItemId(), Path: r.Msg.GetPath()})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&pb.CopyLibraryAttachmentResponse{Attachment: item}), nil
}

func (l *Library) SaveAttachment(ctx context.Context, r *connect.Request[pb.SaveAttachmentRequest]) (*connect.Response[pb.SaveAttachmentResponse], error) {
	item, err := l.copyItem(ctx, store.AttachmentCopy{Save: true, SessionID: r.Msg.GetSessionId(), ID: r.Msg.GetAttachmentId(), Name: r.Msg.GetName(), Version: r.Msg.GetVersion()})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&pb.SaveAttachmentResponse{Item: item}), nil
}

func (l *Library) resolveAttachment(ctx context.Context, user, sid, id string, version uint32) (store.LibraryItem, error) {
	if sid == "" {
		return store.LibraryItem{}, store.ErrInvalid
	}
	item, err := l.cfg.Store.GetAttachment(ctx, user, sid, id, version)
	if err == nil && item.ClearedAt != 0 {
		return item, store.ErrAttachmentCleared
	}
	return item, err
}

// Resolve the version once before streaming, even if another version is
// published while the client reads a folder.
func (l *Library) attachmentDownload(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u, _ := auth.WebUser(r.Context())
		var version uint64
		if r.URL.Query().Has("v") {
			raw, err := libraryQuery(r, "v")
			n, e := strconv.ParseUint(raw, 10, 32)
			if err != nil || e != nil || n == 0 {
				l.httpError(w, r, store.ErrInvalid)
				return
			}
			version = n
		}
		item, err := l.resolveAttachment(r.Context(), u.ID, r.PathValue("session"), r.PathValue("attachment"), uint32(version))
		if err != nil {
			l.httpError(w, r, err)
			return
		}
		r.SetPathValue("item", item.ContentID())
		next(w, r)
	}
}
