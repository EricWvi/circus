package gateway

import (
	"bytes"
	"context"
	"errors"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/preview"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

var (
	ErrDeviceOffline      = errors.New("device is offline")
	ErrFeatureUnsupported = errors.New("daemon did not advertise the required feature")
	ErrQueryUnsupported   = errors.New("the device's circus is too old to answer this query, please update it")
	ErrQueryLinkClosed    = errors.New("device link closed before answering")
	ErrQueryBusy          = errors.New("too many queries in flight for the device")
	errQueryResult        = errors.New("device query result has no outcome")
	errQueryResultKind    = errors.New("device query result has the wrong query kind")
)

const (
	maxLinkQueries  = 16
	queryTimeout    = 10 * time.Second
	searchTimeout   = 35 * time.Second
	previewLifetime = 5 * time.Minute
)

type pendingQuery struct {
	git           wire.GitPartsReader
	ctx           context.Context
	deadline      time.Time
	expires       time.Time
	feature       string
	searchSession string
	done          chan queryReply
	chunks        [][]byte
	size          int64
}

type queryReply struct {
	result *circusv1.DeviceQueryResult
	chunks [][]byte
	err    error
}

// closeQueries is called under h.mu at replacement or as the peer closes.
func (p *peer) closeQueries() {
	p.queriesClosed = true
	for _, query := range p.queries {
		query.done <- queryReply{err: ErrQueryLinkClosed}
	}
	clear(p.queries)
	for _, file := range p.rawFiles {
		close(file.result)
	}
	clear(p.rawFiles)
	for _, scan := range p.nativeMemoryScans {
		close(scan.result)
	}
	clear(p.nativeMemoryScans)
}

func (h *handler) UpdateMachine(ctx context.Context, deviceID string, u *circusv1.UpdateMachine) error {
	h.mu.Lock()
	route, ok, err := h.config.Registry.Lookup(ctx, deviceID)
	if err != nil || !ok || !route.Ready {
		h.mu.Unlock()
		return ErrDeviceOffline
	}
	p := h.peers[route.Target.ConnectionID]
	if h.closed || p == nil || p.queriesClosed || p.link.Err() != nil {
		h.mu.Unlock()
		return ErrDeviceOffline
	}
	if _, ok := p.features[wire.FeatureMachineUpdate]; !ok {
		h.mu.Unlock()
		return ErrFeatureUnsupported
	}
	link := p.link
	h.mu.Unlock()
	return link.Send(ctx, &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_UpdateMachine{UpdateMachine: u}})
}

func (h *handler) Supports(deviceID, feature string) (online, supported bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	route, ok, err := h.config.Registry.Lookup(context.Background(), deviceID)
	if err != nil || !ok || !route.Ready {
		return false, false
	}
	p := h.peers[route.Target.ConnectionID]
	if h.closed || p == nil || p.queriesClosed || p.link.Err() != nil {
		return false, false
	}
	_, supported = p.features[feature]
	return true, supported
}

func (h *handler) Links(userID string) []Connection {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []Connection
	for _, p := range h.peers {
		if p.registered != 0 && p.info.UserID == userID {
			out = append(out, p.info)
		}
	}
	return out
}

func (h *handler) Query(ctx context.Context, deviceID string, q *circusv1.DeviceQuery) (*circusv1.DeviceQueryResult, error) {
	feature := wire.DeviceQueryFeature(q)
	if feature == "" {
		return nil, ErrQueryUnsupported
	}
	id, err := uuid.NewRandom()
	if err != nil {
		return nil, err
	}
	requestID := id.String()
	h.mu.Lock()
	route, ok, err := h.config.Registry.Lookup(ctx, deviceID)
	if err != nil {
		h.mu.Unlock()
		return nil, err
	}
	p := h.peers[route.Target.ConnectionID]
	if !ok || p == nil || p.queriesClosed || p.link.Err() != nil {
		h.mu.Unlock()
		return nil, ErrDeviceOffline
	}
	if _, supported := p.features[feature]; !supported {
		h.mu.Unlock()
		return nil, ErrQueryUnsupported
	}
	session := q.GetSearchSessionFiles().GetRequest().GetSessionId()
	if session == "" {
		session = q.GetSearchSessionFileContents().GetRequest().GetSessionId()
	}
	var replaced string
	if session != "" {
		for id, active := range p.queries {
			if active.searchSession == session {
				replaced = id
				break
			}
		}
	}
	if replaced == "" && len(p.queries) >= maxLinkQueries {
		h.mu.Unlock()
		return nil, ErrQueryBusy
	}
	now := h.config.Clock.Now()
	search := feature == wire.FeatureSearchSessionFiles || feature == wire.FeatureSearchSessionFileContents
	timeout := queryTimeout
	if search {
		timeout = searchTimeout
	}
	lifetime := timeout
	var idle <-chan time.Time
	if feature == wire.FeaturePreviewSessionFile {
		lifetime = previewLifetime
		idle = clock.Until(h.config.Clock, now.Add(queryTimeout))
	}
	queryCtx, cancel := clock.WithTimeout(ctx, h.config.Clock, lifetime)
	pending := pendingQuery{git: wire.GitPartsReader{Diff: q.GetSessionGitDiff() != nil}, ctx: queryCtx, deadline: now.Add(timeout), expires: now.Add(lifetime), feature: feature, searchSession: session, done: make(chan queryReply, 1)}
	q = &circusv1.DeviceQuery{RequestId: requestID, Query: q.Query}
	m := &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_DeviceQuery{DeviceQuery: q}}
	if search {
		// Serialize enqueue and replacement so the daemon sees the same
		// order. Send only queues the small search request, without waiting
		// for a socket write. A failed enqueue leaves the old query intact.
		err = p.link.Send(queryCtx, m)
		if err == nil && replaced != "" {
			old := p.queries[replaced]
			delete(p.queries, replaced)
			old.done <- queryReply{result: &circusv1.DeviceQueryResult{RequestId: replaced, Outcome: &circusv1.DeviceQueryResult_Error{
				Error: &circusv1.DeviceQueryError{Code: circusv1.DeviceQueryError_CODE_FILES_SEARCH_SUPERSEDED},
			}}}
		}
	}
	if err == nil {
		p.queries[requestID] = pending
	}
	h.mu.Unlock()
	defer cancel()
	defer func() {
		h.mu.Lock()
		delete(p.queries, requestID)
		h.mu.Unlock()
	}()
	if !search {
		err = p.link.Send(queryCtx, m)
	}
	contextError := func() error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return context.DeadlineExceeded
	}
	if err != nil {
		switch {
		case queryCtx.Err() != nil:
			return nil, contextError()
		case errors.Is(err, wire.ErrBusy):
			return nil, ErrQueryBusy
		case errors.Is(err, wire.ErrTooLarge):
			return nil, err
		default:
			return nil, ErrQueryLinkClosed
		}
	}

	for {
		select {
		case <-idle:
			// Progress advances the deadline under h.mu. Only rearm the timer
			// when the previous deadline arrives, even for a fast transfer.
			h.mu.Lock()
			current, ok := p.queries[requestID]
			expired := !h.config.Clock.Now().Before(current.deadline)
			h.mu.Unlock()
			if !ok {
				// Completion and removal are atomic under h.mu.
				return (<-pending.done).unpack()
			}
			if expired {
				return nil, contextError()
			}
			idle = clock.Until(h.config.Clock, current.deadline)
		case reply := <-pending.done:
			return reply.unpack()
		case <-p.link.Done():
			select {
			case reply := <-pending.done:
				return reply.unpack()
			default:
				return nil, ErrQueryLinkClosed
			}
		case <-queryCtx.Done():
			if search || feature == wire.FeatureSessionGit {
				// Send is enqueue-only. Keep the query ordering key even if its
				// HTTP context was canceled before the first frame was written.
				_ = p.link.Send(context.WithoutCancel(ctx), &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_CancelDeviceQuery{CancelDeviceQuery: &circusv1.CancelDeviceQuery{RequestId: requestID}}})
			}
			return nil, contextError()
		}
	}
}

// Join only on the caller's goroutine, outside the registry lock.
func (r queryReply) unpack() (*circusv1.DeviceQueryResult, error) {
	if len(r.chunks) > 0 {
		p := r.result.GetPreviewSessionFile()
		p.Data = bytes.Join(r.chunks, nil)
		p.Offset = 0
	}
	return r.result, r.err
}

func queryResultFeature(r *circusv1.DeviceQueryResult) string {
	switch {
	case r.GetSessionGitStatus() != nil || r.GetSessionGitDiff() != nil:
		return wire.FeatureSessionGit
	case r.GetListDirectory() != nil:
		return wire.FeatureListDirectory
	case r.GetGitRemote() != nil:
		return wire.FeatureGitRemote
	case r.GetSearchSessionFiles() != nil:
		return wire.FeatureSearchSessionFiles
	case r.GetSearchSessionFileContents() != nil:
		return wire.FeatureSearchSessionFileContents
	case r.GetListSessionFiles() != nil:
		return wire.FeatureListSessionFiles
	case r.GetPreviewSessionFile() != nil:
		return wire.FeaturePreviewSessionFile
	default:
		return ""
	}
}

// Each nonfinal preview reply is a full chunk. This also bounds the
// number of retained slices, even for a peer sending malformed results.
func (q *pendingQuery) accept(p *circusv1.SessionFilePreview) bool {
	offset := len(q.chunks) * wire.SessionFileChunkBytes
	end := offset + len(p.Data)
	if int(p.Offset) != offset || len(p.Data) > wire.SessionFileChunkBytes ||
		end > preview.MaxImageBytes || int64(end) > p.SizeBytes ||
		(offset != 0 && p.SizeBytes != q.size) ||
		(len(p.Data) == 0 && p.SizeBytes != 0) ||
		(p.More && (len(p.Data) != wire.SessionFileChunkBytes || end >= preview.MaxImageBytes || int64(end) >= p.SizeBytes)) {
		return false
	}
	q.size = p.SizeBytes
	q.chunks = append(q.chunks, p.Data)
	return true
}

func (h *handler) resolveQuery(p *peer, result *circusv1.DeviceQueryResult) {
	id := result.GetRequestId()
	h.mu.Lock()
	pending, ok := p.queries[id]
	now := h.config.Clock.Now()
	if ok && pending.ctx.Err() == nil && now.Before(pending.deadline) && p.link.Err() == nil {
		reply := queryReply{result: result}
		feature := queryResultFeature(result)
		switch {
		case result.GetError() != nil:
		case feature == "":
			reply = queryReply{err: errQueryResult}
		case feature != pending.feature:
			reply = queryReply{err: errQueryResultKind}
		case feature == wire.FeatureSessionGit:
			if !pending.git.Append(result) {
				reply = queryReply{err: errQueryResultKind}
			} else if result.GitMore {
				p.queries[id] = pending
				h.mu.Unlock()
				return
			} else {
				reply.result = pending.git.Result
			}
		case feature == wire.FeaturePreviewSessionFile:
			chunk := result.GetPreviewSessionFile()
			if !pending.accept(chunk) {
				reply = queryReply{err: errQueryResult}
			} else if chunk.More {
				pending.deadline = now.Add(queryTimeout)
				if pending.expires.Before(pending.deadline) {
					pending.deadline = pending.expires
				}
				p.queries[id] = pending
				h.mu.Unlock()
				return
			} else if len(pending.chunks) > 1 {
				reply.chunks = pending.chunks
			}
		}
		delete(p.queries, id)
		pending.done <- reply
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()
	h.config.Logger.Debug("ignoring unmatched device query result", "connection_id", p.id, "request_id", id)
}
