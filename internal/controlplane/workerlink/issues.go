package workerlink

import (
	"context"
	"errors"
	"math"
	"sync"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

type issueOperations struct {
	ctx       context.Context
	cancel    context.CancelFunc
	link      *wire.Link
	ops       *operations
	wg        *sync.WaitGroup
	session   *sessions.Conn
	principal auth.Principal
	boot      string
	limit     int
	handler   *Handler

	mu    sync.Mutex
	slots int
	tails map[string]chan struct{}
}

// Reserve in receive order. Unwatch retires the request ID separately, so it
// cannot shorten the ordering chain or release a still-running issue slot.
func (o *issueOperations) reserve(session string) (previous, done chan struct{}) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.slots == 4 {
		return nil, nil
	}
	o.slots++
	previous, done = o.tails[session], make(chan struct{})
	o.tails[session] = done
	return previous, done
}

func (o *issueOperations) processed(session string, done chan struct{}) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.tails[session] == done {
		delete(o.tails, session)
	}
	close(done)
}

func (o *issueOperations) release() {
	o.mu.Lock()
	o.slots--
	o.mu.Unlock()
}

func rejectIssue(code pb.IssueReply_Rejected_Code, message string) *pb.IssueReply {
	return &pb.IssueReply{Result: &pb.IssueReply_Rejected_{Rejected: &pb.IssueReply_Rejected{Code: code, Message: message}}}
}

func (o *issueOperations) reply(rid uint64, op *operation, req *pb.IssueRequest) {
	id, epoch := req.GetSessionId(), req.GetEpoch()
	valid := store.CheckID("session id", id) == nil && epoch != 0 && epoch <= math.MaxInt64 && req.GetOp() != nil
	var previous, done chan struct{}
	if valid {
		previous, done = o.reserve(id)
	}
	o.wg.Go(func() {
		defer op.cancel()
		var reply *pb.IssueReply
		switch {
		case !valid:
			reply = rejectIssue(pb.IssueReply_Rejected_CODE_INVALID, "give a valid session id, lease epoch and issue operation")
		case done == nil:
			reply = rejectIssue(pb.IssueReply_Rejected_CODE_LIMIT, "at most four issue operations may be in flight; retry after one finishes")
		default:
			reply = o.run(rid, id, epoch, req, previous, done)
			o.release()
		}
		// The client may refill its slot as soon as it sees the reply.
		if o.ops.end(rid, op) && reply != nil {
			o.send(rid, op, reply)
		}
	})
}

func (o *issueOperations) run(rid uint64, id string, epoch uint64, req *pb.IssueRequest, previous, done chan struct{}) *pb.IssueReply {
	defer o.processed(id, done)
	if previous != nil {
		select {
		case <-previous:
		case <-o.ctx.Done():
			return nil
		}
	}
	fence := store.Fence{SessionID: id, Epoch: int64(epoch), WorkerID: o.principal.ID, BootID: o.boot, ConnID: o.session.ID()}
	return o.handler.cfg.Issue(o.ctx, o.principal.UserID, fence, req, rid, o.limit)
}

func (o *issueOperations) send(rid uint64, op *operation, reply *pb.IssueReply) {
	payload := &pb.WorkerDownlink_IssueReply{IssueReply: reply}
	m := &pb.WorkerDownlink{RequestId: rid, Payload: payload}
	err := o.handler.sendWithBusyRetry(op.ctx, func(ctx context.Context) error {
		err := o.link.Send(ctx, m)
		if errors.Is(err, wire.ErrTooLarge) {
			payload.IssueReply = rejectIssue(pb.IssueReply_Rejected_CODE_LIMIT, "issue reply exceeds the link limit")
			return o.link.Send(ctx, m)
		}
		return err
	})
	if err != nil && op.ctx.Err() == nil {
		o.handler.cfg.Logger.WarnContext(o.ctx, "worker issue reply closed link", "error", err)
		o.cancel()
	}
}
