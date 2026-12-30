package gateway

import (
	"context"
	"errors"
	"sync"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

// ErrLibraryCanceled is the cause when the worker sent CancelTransfer.
var ErrLibraryCanceled = errors.New("worker canceled Library transfer")

// ErrLibraryBusy means a browser transfer is active or both slots are in
// use by workers. Browser requests never join the worker queue.
var ErrLibraryBusy = errors.New("device attachment transfers busy")

const libraryStall = 60 * time.Second

// LibraryStep serves one request on an admitted transfer.
type LibraryStep func(ctx context.Context, request *pb.AttachmentTransferRequest, frameBytes int, progress func()) *pb.AttachmentTransferReply

// LibraryRunner owns transfers on one daemon connection generation.
// It calls closeRead after joining the steps, before waiting for device cleanup.
type LibraryRunner func(ctx context.Context, order *pb.AttachmentTransfer, step LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error)

type libraryTransfer struct {
	order                *pb.AttachmentTransfer
	step                 LibraryStep
	ctx                  context.Context
	cancel               context.CancelFunc
	started              chan struct{}
	result               chan *pb.AttachmentTransferResult
	progress             chan struct{}
	work                 sync.WaitGroup
	running, ended, busy bool
	class                int
	draining             *time.Timer
}

func (t *libraryTransfer) markProgress() {
	select {
	case t.progress <- struct{}{}:
	default:
	}
}

type libraryRequest struct {
	written  <-chan struct{}
	transfer *libraryTransfer
}

type libraryPeer struct {
	ctx      context.Context
	link     *wire.Link
	stop     context.CancelFunc
	detach   context.CancelFunc
	frame    int
	stall    time.Duration
	mu       sync.Mutex
	active   map[string]*libraryTransfer
	queues   [2][]*libraryTransfer
	inflight map[uint64]*libraryRequest
	slots    int
	closed   bool
	work     sync.WaitGroup
}

func newLibraryPeer(ctx context.Context, link *wire.Link, stop context.CancelFunc, frame int) *libraryPeer {
	ctx, detach := context.WithCancel(ctx)
	return &libraryPeer{ctx: ctx, link: link, stop: stop, detach: detach, frame: min(frame, wire.DefaultMaxFragmentBytes), stall: libraryStall,
		active: make(map[string]*libraryTransfer), inflight: make(map[uint64]*libraryRequest)}
}

func (h *handler) DeviceLibrary(ctx context.Context, userID, deviceID string) (LibraryRunner, error) {
	h.mu.Lock()
	route, ok, err := h.config.Registry.Lookup(ctx, deviceID)
	if err != nil {
		h.mu.Unlock()
		return nil, err
	}
	if !ok || route.UserID != userID {
		h.mu.Unlock()
		return nil, ErrNoRoute
	}
	var library *libraryPeer
	if p := h.peers[route.Target.ConnectionID]; p != nil {
		library = p.library
	}
	h.mu.Unlock()
	if library == nil || library.ctx.Err() != nil || library.link.Err() != nil {
		return nil, ErrNoRoute
	}
	return library.run, nil
}

func (p *libraryPeer) run(ctx context.Context, order *pb.AttachmentTransfer, step LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	t := &libraryTransfer{order: order, step: step, ctx: work, cancel: cancel,
		started: make(chan struct{}), result: make(chan *pb.AttachmentTransferResult, 1), progress: make(chan struct{}, 1)}
	p.mu.Lock()
	if p.closed || p.ctx.Err() != nil || ctx.Err() != nil {
		p.mu.Unlock()
		return nil, ErrNoRoute
	}
	if order.GetTakeFile() != nil && p.full(t) {
		p.mu.Unlock()
		return nil, ErrLibraryBusy
	}
	p.active[order.GetTransferId()] = t
	if order.GetScan() != nil || order.GetPrepare() != nil {
		t.class = 1
	}
	p.queues[t.class] = append(p.queues[t.class], t)
	p.advance(t.class)
	p.mu.Unlock()

	var result *pb.AttachmentTransferResult
	var err error
	select {
	case <-t.started:
		result, err = p.await(ctx, t)
	case <-ctx.Done():
		err = ctx.Err()
	case <-p.ctx.Done():
		err = ErrNoRoute
	case <-p.link.Done():
		err = ErrNoRoute
	}
	draining := p.finish(t)
	t.work.Wait()
	closeRead()
	if draining && context.Cause(ctx) == ErrLibraryCanceled {
		select {
		case <-t.result:
		case <-p.ctx.Done():
		case <-p.link.Done():
		}
	}
	return result, err
}

// full counts canceled transfers until the daemon releases their slot.
func (p *libraryPeer) full(t *libraryTransfer) bool {
	n := 0
	for _, active := range p.active {
		if !active.running || active.class != t.class {
			continue
		}
		if t.order.GetTakeFile() != nil && active.order.GetTakeFile() != nil {
			return true
		}
		n++
	}
	return n >= [2]int{2, 4}[t.class]
}

// advance starts orders in arrival order within their class. Hold mu.
func (p *libraryPeer) advance(class int) {
	queue := &p.queues[class]
	for !p.closed && p.ctx.Err() == nil && len(*queue) != 0 {
		t := (*queue)[0]
		id := t.order.GetTransferId()
		if t.ctx.Err() != nil {
			delete(p.active, id)
		} else {
			if p.full(t) {
				return
			}
			message := &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_AttachmentTransfer{AttachmentTransfer: t.order}}
			if err := p.link.Send(t.ctx, message); err != nil {
				delete(p.active, id)
				t.result <- nil
			} else {
				t.running = true
			}
			close(t.started)
		}
		(*queue)[0] = nil
		*queue = (*queue)[1:]
	}
}

func (p *libraryPeer) await(ctx context.Context, t *libraryTransfer) (*pb.AttachmentTransferResult, error) {
	timer := time.NewTimer(p.stall)
	defer timer.Stop()
	for {
		select {
		case r := <-t.result:
			if r == nil {
				return nil, ErrNoRoute
			}
			return r, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-p.ctx.Done():
			return nil, ErrNoRoute
		case <-p.link.Done():
			return nil, ErrNoRoute
		case <-timer.C:
			if t.order.GetTakeFile() != nil {
				return nil, context.DeadlineExceeded
			}
			return nil, ErrNoRoute
		case <-t.progress:
			timer.Reset(p.stall)
		}
	}
}

func (p *libraryPeer) finish(t *libraryTransfer) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	id := t.order.GetTransferId()
	if p.active[id] != t {
		return false
	}
	t.ended = true
	t.cancel()
	if !t.running || p.closed || p.ctx.Err() != nil || p.link.Err() != nil {
		delete(p.active, id)
		queue := &p.queues[t.class]
		for i, queued := range *queue {
			if queued == t {
				copy((*queue)[i:], (*queue)[i+1:])
				(*queue)[len(*queue)-1] = nil
				*queue = (*queue)[:len(*queue)-1]
				break
			}
		}
		p.advance(t.class)
		return false
	}
	m := &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_CancelAttachmentTransfer{
		CancelAttachmentTransfer: &pb.CancelAttachmentTransfer{TransferId: id}}}
	if err := p.link.Send(p.ctx, m); err != nil {
		p.stop()
		return false
	}
	// A browser read can be stuck in a filesystem call that ignores cancel.
	// Retain only its slot until the result arrives. Timing out cleanup here
	// would disconnect every other operation on this device.
	if t.order.GetTakeFile() != nil {
		p.active[id] = &libraryTransfer{order: t.order, running: true, ended: true}
		return false
	}
	// The device still owns this slot until it acknowledges cleanup.
	t.draining = time.AfterFunc(p.stall, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.active[id] == t && !p.closed {
			p.stop()
		}
	})
	return true
}

func (p *libraryPeer) result(r *pb.AttachmentTransferResult) {
	p.mu.Lock()
	defer p.mu.Unlock()
	id := r.GetTransferId()
	t := p.active[id]
	if t == nil || !t.running {
		return
	}
	delete(p.active, id)
	if t.cancel == nil { // Canceled browser read.
		p.advance(t.class)
		return
	}
	t.ended = true
	t.cancel()
	if t.draining != nil {
		t.draining.Stop()
	}
	t.result <- r
	p.advance(t.class)
}

func endedTransferReply() *pb.AttachmentTransferReply {
	return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ended_{Ended: &pb.AttachmentTransferReply_Ended{}}}
}

func transferRefusal(code pb.AttachmentTransferReply_Rejected_Code) *pb.AttachmentTransferReply {
	return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Rejected_{Rejected: &pb.AttachmentTransferReply_Rejected{Code: code}}}
}

// releaseWritten returns slots only after the socket write; callers hold mu.
func (p *libraryPeer) releaseWritten() {
	for rid, pending := range p.inflight {
		select {
		case <-pending.written:
			delete(p.inflight, rid)
			if pending.transfer != nil {
				p.slots--
				pending.transfer.busy = false
			}
		default:
		}
	}
}

func (p *libraryPeer) request(id uint64, transferID string, req *pb.AttachmentTransferRequest) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.releaseWritten()
	if p.ctx.Err() != nil {
		return nil
	}
	if id == 0 || p.inflight[id] != nil || len(p.inflight) >= wire.LibraryOperations+wire.LibraryRefusals {
		return &wire.ProtocolError{Reason: "invalid Library request id or too many outstanding refusals"}
	}
	t := p.active[transferID]
	pending := &libraryRequest{}
	p.inflight[id] = pending
	if t == nil || !t.running || t.ended || t.ctx.Err() != nil {
		return p.reply(id, transferID, pending, endedTransferReply())
	}
	skipped := req == nil
	if p.slots >= wire.LibraryOperations || t.busy || skipped && t.order.GetUpload() == nil {
		return p.reply(id, transferID, pending, transferRefusal(pb.AttachmentTransferReply_Rejected_CODE_LIMIT))
	}
	if skipped {
		// The receive budget dropped the payload. Refresh the upload through
		// the normal progress step while leaving the refused data for retry.
		req = &pb.AttachmentTransferRequest{RequestId: id, TransferId: transferID,
			Op: &pb.AttachmentTransferRequest_Progress_{Progress: &pb.AttachmentTransferRequest_Progress{}}}
	}
	p.slots++
	t.busy = true
	pending.transfer = t
	t.work.Add(1)
	p.work.Go(func() {
		r := t.step(t.ctx, req, p.frame, t.markProgress)
		if skipped && r.GetOk() != nil {
			r = transferRefusal(pb.AttachmentTransferReply_Rejected_CODE_LIMIT)
		}
		if r.GetRejected() == nil && r.GetEnded() == nil {
			t.markProgress()
		}
		t.work.Done()
		p.mu.Lock()
		var err error
		if !p.closed && p.ctx.Err() == nil {
			if t.ended || t.ctx.Err() != nil {
				r = endedTransferReply()
			}
			err = p.reply(id, transferID, pending, r)
		}
		written := pending.written
		p.mu.Unlock()
		if err != nil {
			p.stop()
		}
		if written != nil {
			select {
			case <-written:
				p.mu.Lock()
				p.releaseWritten()
				p.mu.Unlock()
			case <-p.ctx.Done():
			case <-p.link.Done():
			}
		}
	})
	return nil
}

// reply submits a bounded frame without waiting for socket I/O. mu is held.
func (p *libraryPeer) reply(id uint64, transferID string, pending *libraryRequest, r *pb.AttachmentTransferReply) error {
	r.RequestId = id
	if proto.Size(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_AttachmentTransferReply{AttachmentTransferReply: r}}) > p.frame {
		r = transferRefusal(pb.AttachmentTransferReply_Rejected_CODE_TOO_LARGE)
		r.RequestId = id
	}
	written, err := p.link.SendAttachmentTransferReply(p.ctx, transferID, r)
	pending.written = written
	return err
}

func (p *libraryPeer) close() {
	p.detach()
	p.mu.Lock()
	p.closed = true
	for _, t := range p.active {
		if t.cancel == nil {
			continue
		}
		t.ended = true
		t.cancel()
		if t.draining != nil {
			t.draining.Stop()
		}
	}
	clear(p.active)
	p.queues = [2][]*libraryTransfer{}
	p.mu.Unlock()
	p.work.Wait()
}
