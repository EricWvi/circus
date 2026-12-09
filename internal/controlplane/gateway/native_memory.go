package gateway

import (
	"context"
	"errors"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/google/uuid"
)

const nativeMemoryTimeout = time.Minute

type pendingScanNativeMemory struct {
	ctx      context.Context
	deadline time.Time
	result   chan *pb.ScanNativeMemoryResult
}

func (h *handler) ScanNativeMemory(ctx context.Context, userID, deviceID string, locationPath string) (*pb.ScanNativeMemoryResult, error) {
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
	work, cancel := clock.WithTimeout(ctx, h.config.Clock, nativeMemoryTimeout)
	defer cancel()
	pending := pendingScanNativeMemory{ctx: work, deadline: h.config.Clock.Now().Add(nativeMemoryTimeout), result: make(chan *pb.ScanNativeMemoryResult, 1)}
	if p.nativeMemoryScans == nil {
		p.nativeMemoryScans = make(map[string]pendingScanNativeMemory)
	}
	p.nativeMemoryScans[requestID] = pending
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(p.nativeMemoryScans, requestID)
		h.mu.Unlock()
	}()

	req := &pb.ScanNativeMemoryRequest{RequestId: requestID, LocationPath: locationPath}
	m := &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_ScanNativeMemory{ScanNativeMemory: req}}
	if err := h.Deliver(work, route.Target, m); err != nil {
		if work.Err() != nil && ctx.Err() == nil {
			return nil, context.DeadlineExceeded
		}
		if errors.Is(err, ErrNoRoute) || p.link.Err() != nil {
			return nil, ErrQueryLinkClosed
		}
		return nil, err
	}
	select {
	case result := <-pending.result:
		if result != nil && p.link.Err() == nil {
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

func (h *handler) resolveScanNativeMemory(p *peer, result *pb.ScanNativeMemoryResult) {
	h.mu.Lock()
	defer h.mu.Unlock()
	id := result.GetRequestId()
	if pending, ok := p.nativeMemoryScans[id]; ok {
		delete(p.nativeMemoryScans, id)
		if pending.ctx.Err() == nil && h.config.Clock.Now().Before(pending.deadline) && p.link.Err() == nil {
			pending.result <- result
		}
	}
}
