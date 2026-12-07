package gateway

import (
	"context"
	"errors"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/google/uuid"
)

const rawFileTimeout = time.Minute

type pendingRawFile struct {
	ctx      context.Context
	deadline time.Time
	result   chan *pb.RawFileResult
}

func (h *handler) RawFile(ctx context.Context, userID, deviceID string, req *pb.RawFileRequest) (*pb.RawFileResult, error) {
	id, err := uuid.NewRandom()
	if err != nil {
		return nil, err
	}
	requestID := id.String()
	h.mu.Lock()
	route, online, err := h.config.Registry.Lookup(ctx, deviceID)
	if err != nil {
		h.mu.Unlock()
		return nil, err
	}
	p := h.peers[route.Target.ConnectionID]
	if h.closed || !online || route.UserID != userID || p == nil || p.queriesClosed || p.link.Err() != nil {
		h.mu.Unlock()
		return nil, ErrDeviceOffline
	}
	work, cancel := clock.WithTimeout(ctx, h.config.Clock, rawFileTimeout)
	defer cancel()
	pending := pendingRawFile{ctx: work, deadline: h.config.Clock.Now().Add(rawFileTimeout), result: make(chan *pb.RawFileResult, 1)}
	if p.rawFiles == nil {
		p.rawFiles = make(map[string]pendingRawFile)
	}
	p.rawFiles[requestID] = pending
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(p.rawFiles, requestID)
		h.mu.Unlock()
	}()

	req = &pb.RawFileRequest{RequestId: requestID, Path: req.GetPath(), AllowedRoot: req.GetAllowedRoot(),
		MaxBytes: req.GetMaxBytes(), Op: req.GetOp()}
	m := &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_RawFile{RawFile: req}}
	if err := h.Deliver(work, route.Target, m); err != nil {
		if work.Err() != nil && ctx.Err() == nil {
			return nil, context.DeadlineExceeded
		}
		if errors.Is(err, p.link.Err()) {
			return nil, ErrQueryLinkClosed
		}
		return nil, err
	}
	select {
	case result := <-pending.result:
		if result != nil {
			return result, nil
		}
		return nil, ErrQueryLinkClosed
	case <-p.link.Done():
		return nil, ErrQueryLinkClosed
	case <-work.Done():
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, context.DeadlineExceeded
	}
}

func (h *handler) resolveRawFile(p *peer, result *pb.RawFileResult) {
	h.mu.Lock()
	defer h.mu.Unlock()
	id := result.GetRequestId()
	if pending, ok := p.rawFiles[id]; ok {
		delete(p.rawFiles, id)
		if pending.ctx.Err() == nil && h.config.Clock.Now().Before(pending.deadline) && p.link.Err() == nil {
			pending.result <- result
		}
	}
}
