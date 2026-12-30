// Package library executes attachment transfers on the session's device. Each
// link owns its transfers, and each transfer exchanges one request at a time.
package library

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/wire"
)

const libraryProgressInterval = 15 * time.Second

type sendFunc func(context.Context, *pb.DaemonUplink) error

// FileReaders bounds browser reads across reconnects. A blocked filesystem
// call may outlive its connection, but never consumes a query slot.
type FileReaders struct {
	StateDir string
	active   atomic.Int32
}

type Link struct {
	readers  *FileReaders
	ctx      context.Context
	send     sendFunc
	failed   func(error)
	frame    int
	mu       sync.Mutex
	closed   bool
	stopping bool
	next     uint64
	active   map[string]*operation
	replies  map[uint64]chan *pb.AttachmentTransferReply
	work     sync.WaitGroup
	disk     diskReservations
	copies   copyLocks
}

type operation struct {
	*Link
	ctx           context.Context
	cancel        context.CancelCauseFunc
	order         *pb.AttachmentTransfer
	steps         atomic.Uint64
	heldCopy      *copyLock // owned by the file-work goroutine
	requestMu     sync.Mutex
	lastRequest   time.Time
	reportedSteps uint64
}

func NewLink(ctx context.Context, frame int, send sendFunc, failed func(error), readers *FileReaders) *Link {
	return &Link{readers: readers, ctx: ctx, frame: min(frame, wire.DefaultMaxFragmentBytes), send: send, failed: failed,
		active: make(map[string]*operation), replies: make(map[uint64]chan *pb.AttachmentTransferReply)}
}

// Start admits an order on the reader and moves device work into a bounded
// goroutine. An outstanding ID continues to refer to its original order.
func (l *Link) Start(order *pb.AttachmentTransfer) {
	id := order.GetTransferId()
	l.mu.Lock()
	if l.closed || l.active[id] != nil {
		l.mu.Unlock()
		return
	}
	var err error
	switch {
	case l.stopping:
		err = failure(pb.AttachmentDeviceError_CODE_SHUTTING_DOWN, "daemon is shutting down")
	case !identifier.Valid(id, false) || !identifier.Valid(order.GetSessionId(), false) ||
		!validPath(order.GetCwd()) || !filepath.IsAbs(order.GetCwd()) || order.GetOp() == nil:
		err = failure(pb.AttachmentDeviceError_CODE_INVALID, "invalid attachment transfer order")
	default:
		check := libraryCheck(order)
		n := 0
		browserBusy := false
		for _, active := range l.active {
			if libraryCheck(active.order) == check {
				n++
			}
			if active.order.GetTakeFile() != nil {
				browserBusy = true
			}
		}
		if check && n >= 4 || !check && n >= 2 || order.GetTakeFile() != nil && browserBusy {
			err = failure(pb.AttachmentDeviceError_CODE_BUSY, "device attachment transfer limit")
		} else if order.GetTakeFile() != nil && l.readers.active.Add(1) > 2 {
			l.readers.active.Add(-1)
			err = failure(pb.AttachmentDeviceError_CODE_BUSY, "device attachment transfer limit")
		}
	}
	if err != nil {
		l.mu.Unlock()
		if !identifier.Valid(id, false) {
			id = ""
		}
		l.sendResult(&pb.AttachmentTransferResult{TransferId: id}, err)
		return
	}
	ctx, cancel := context.WithCancelCause(l.ctx)
	op := &operation{Link: l, ctx: ctx, cancel: cancel, order: order, lastRequest: time.Now()}
	l.active[id] = op
	run := func() {
		progressDone := make(chan struct{})
		go func() {
			defer close(progressDone)
			op.reportProgress()
		}()
		result, err := op.run()
		if ctx.Err() != nil && err != nil {
			err = context.Cause(ctx)
		}
		cancel(nil)
		<-progressDone
		l.mu.Lock()
		delete(l.active, id)
		if order.GetTakeFile() != nil {
			l.readers.active.Add(-1)
		}
		l.mu.Unlock()
		l.sendResult(result, err)
	}
	if order.GetTakeFile() != nil {
		// A hung mount must not block Close and the next connection.
		go run()
	} else {
		l.work.Go(run)
	}
	l.mu.Unlock()
}

func libraryCheck(order *pb.AttachmentTransfer) bool {
	return order.GetScan() != nil || order.GetPrepare() != nil
}

func (l *Link) sendResult(result *pb.AttachmentTransferResult, err error) {
	if err != nil {
		result.Outcome = &pb.AttachmentTransferResult_Error{Error: deviceError(err)}
	}
	m := &pb.DaemonUplink{Payload: &pb.DaemonUplink_AttachmentTransferResult{AttachmentTransferResult: result}}
	if err := l.send(l.ctx, m); err != nil && l.ctx.Err() == nil && !errors.Is(err, wire.ErrClosing) {
		l.failed(err)
	}
}

func (l *Link) Cancel(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if op := l.active[id]; op != nil {
		op.cancel(nil)
	}
}

func (l *Link) Reply(r *pb.AttachmentTransferReply) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if ch := l.replies[r.GetRequestId()]; ch != nil {
		delete(l.replies, r.GetRequestId())
		ch <- r
	}
}

// Stop refuses new transfers and cancels work before a graceful link drain.
func (l *Link) Stop() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stopping = true
	for _, op := range l.active {
		op.cancel(nil)
	}
}

// Close joins worker file work after the connection reader stops.
func (l *Link) Close() {
	l.Stop()
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
	l.work.Wait()
}

func (op *operation) run() (*pb.AttachmentTransferResult, error) {
	out := &pb.AttachmentTransferResult{TransferId: op.order.GetTransferId()}
	switch {
	case op.order.GetDownload() != nil:
		got, err := op.download()
		out.Outcome = &pb.AttachmentTransferResult_Downloaded_{Downloaded: got}
		return out, err
	case op.order.GetPrepare() != nil:
		cwd := op.order.GetCwd()
		script := op.order.GetPrepare().SetupScript
		prepared := &pb.AttachmentTransferResult_Prepared{}
		dir, err := prepareWorkspace(cwd)
		if err == nil {
			defer dir.Close()
			if err := privateDirectory(dir, "attachments"); err != nil {
				prepared.WorkspaceError = deviceError(err).Message
			}
			prepared.DevicePath = dir.Name()
		} else if script == nil {
			return out, err
		} else {
			prepared.WorkspaceError = deviceError(err).Message
		}
		if script != nil {
			path, setupErr := installSetupScript(op.ctx, cwd, *script)
			if setupErr != nil {
				prepared.SetupError = deviceError(setupErr).Message
			} else {
				prepared.SetupPath = path
			}
		}
		out.Outcome = &pb.AttachmentTransferResult_Prepared_{Prepared: prepared}
		return out, nil
	case op.order.GetScan() != nil:
		plan, err := op.walkUpload(op.order.GetCwd(), op.order.GetScan().GetPath())
		if err == nil {
			out.Outcome = &pb.AttachmentTransferResult_Scanned_{Scanned: plan.scan()}
		}
		return out, err
	case op.order.GetTakeFile() != nil:
		err := op.takeFile(op.order.GetTakeFile().Path)
		out.Outcome = &pb.AttachmentTransferResult_Taken_{Taken: &pb.AttachmentTransferResult_Taken{}}
		return out, err
	case op.order.GetUpload() != nil:
		err := op.upload()
		out.Outcome = &pb.AttachmentTransferResult_Uploaded_{Uploaded: &pb.AttachmentTransferResult_Uploaded{}}
		return out, err
	}
	return out, failure(pb.AttachmentDeviceError_CODE_INVALID, "missing attachment transfer operation")
}

func (op *operation) advance() {
	op.steps.Add(1)
	if op.heldCopy != nil {
		// A download waiting for this copy can report the holder's work.
		op.copies.mu.Lock()
		for waiter := range op.heldCopy.waiters {
			waiter.steps.Add(1)
		}
		op.copies.mu.Unlock()
	}
}

// reportProgress takes the same request lock as file operations. A
// pending request already tells the control plane the transfer is alive.
func (op *operation) reportProgress() {
	tick := time.NewTicker(libraryProgressInterval / 5)
	defer tick.Stop()
	for {
		select {
		case <-op.ctx.Done():
			return
		case <-tick.C:
			if err := op.progressIfIdle(); err != nil {
				op.cancel(err)
				return
			}
		}
	}
}

func (op *operation) progressIfIdle() error {
	if !op.requestMu.TryLock() {
		return nil
	}
	defer op.requestMu.Unlock()
	if op.steps.Load() == op.reportedSteps || time.Since(op.lastRequest) < libraryProgressInterval {
		return nil
	}
	r, err := op.exchange(&pb.AttachmentTransferRequest{TransferId: op.order.GetTransferId(),
		Op: &pb.AttachmentTransferRequest_Progress_{Progress: &pb.AttachmentTransferRequest_Progress{}}})
	if err != nil {
		return err
	}
	if r.GetOk() != nil || r.GetRejected().GetCode() == pb.AttachmentTransferReply_Rejected_CODE_LIMIT {
		return nil
	}
	return requestRefused()
}

func requestRefused() error {
	return failure(pb.AttachmentDeviceError_CODE_REFUSED, "control plane refused the attachment request")
}

func (op *operation) request(r *pb.AttachmentTransferRequest) (*pb.AttachmentTransferReply, error) {
	return op.requestChecked(r, nil)
}

func (op *operation) requestChecked(r *pb.AttachmentTransferRequest, beforeSend func() error) (*pb.AttachmentTransferReply, error) {
	r.TransferId = op.order.GetTransferId()
	var waited time.Duration
	delay := 25 * time.Millisecond
	maxDelay := 500 * time.Millisecond
	if r.GetCommitUpload() != nil {
		// A commit retry repeats the whole filesystem walk.
		delay, maxDelay = 250*time.Millisecond, 5*time.Second
	}
	for {
		if beforeSend != nil {
			if err := beforeSend(); err != nil {
				return nil, err
			}
		}
		op.requestMu.Lock()
		reply, err := op.exchange(r)
		op.requestMu.Unlock()
		if err != nil {
			return nil, err
		}
		if reply.GetRejected().GetCode() == pb.AttachmentTransferReply_Rejected_CODE_LIMIT {
			waited += delay
			if waited > 30*time.Second {
				return nil, failure(pb.AttachmentDeviceError_CODE_BUSY, "Attachment transfer throttled for 30 seconds. Retry later.")
			}
			timer := time.NewTimer(delay)
			select {
			case <-timer.C:
			case <-op.ctx.Done():
				timer.Stop()
				return nil, context.Cause(op.ctx)
			}
			delay = min(maxDelay, 2*delay)
			continue
		}
		if reply.GetEnded() != nil || reply.GetRejected() != nil {
			return nil, requestRefused()
		}
		return reply, nil
	}
}

func (op *operation) exchange(r *pb.AttachmentTransferRequest) (*pb.AttachmentTransferReply, error) {
	if err := op.ctx.Err(); err != nil {
		return nil, err
	}
	ch := make(chan *pb.AttachmentTransferReply, 1)
	op.mu.Lock()
	op.next++
	id := op.next
	r.RequestId = id
	op.replies[id] = ch
	op.mu.Unlock()
	defer func() {
		op.mu.Lock()
		delete(op.replies, id)
		op.mu.Unlock()
	}()
	op.lastRequest = time.Now()
	op.reportedSteps = op.steps.Load()
	m := &pb.DaemonUplink{Payload: &pb.DaemonUplink_AttachmentTransferRequest{AttachmentTransferRequest: r}}
	if err := op.send(op.ctx, m); err != nil {
		return nil, err
	}
	select {
	case <-op.ctx.Done():
		return nil, op.ctx.Err()
	case reply := <-ch:
		return reply, nil
	}
}

type transferError struct {
	code pb.AttachmentDeviceError_Code
	text string
}

func (e *transferError) Error() string { return e.text }

func failure(code pb.AttachmentDeviceError_Code, format string, args ...any) error {
	return &transferError{code: code, text: fmt.Sprintf(format, args...)}
}

func deviceError(err error) *pb.AttachmentDeviceError {
	code := pb.AttachmentDeviceError_CODE_IO
	var transfer *transferError
	switch {
	case errors.Is(err, context.Canceled):
		code = pb.AttachmentDeviceError_CODE_CANCELED
	case errors.As(err, &transfer):
		code = transfer.code
	case errors.Is(err, os.ErrNotExist):
		code = pb.AttachmentDeviceError_CODE_NOT_FOUND
	}
	message := strings.ToValidUTF8(err.Error(), "�")
	for len(message) > 1024 {
		message = message[:1024]
		for !utf8.ValidString(message) {
			message = message[:len(message)-1]
		}
	}
	return &pb.AttachmentDeviceError{Code: code, Message: message}
}

func validPath(path string) bool {
	return path != "" && len(path) <= 4096 && utf8.ValidString(path) && !strings.ContainsRune(path, 0)
}
