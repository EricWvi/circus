package terminal

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

type Manager struct {
	mu       sync.Mutex
	clock    clock.Clock
	boot     string
	link     *wire.Link
	fail     func(error)
	live     map[string]*term
	starting map[string]*opening
	lookup   func(context.Context) string
	exited   map[string]*pb.TerminalClosed
	stopping bool
	wg       sync.WaitGroup
}

type opening struct {
	replied bool
	session string
	cancel  context.CancelFunc
}

type term struct {
	record        *pb.TerminalRecord
	master        *os.File
	cmd           *exec.Cmd
	pid           int
	done          chan struct{}
	inputReady    chan struct{}
	input         []byte
	writing       int
	eof           bool
	stopping      bool
	closeRequests []string
	title         string
	titleTimer    bool
	nextTitle     time.Time
	// Reading the master never waits for a wire write or process operation.
	mu   sync.Mutex
	ring ring
	subs map[string]*subscription
}

type subscription struct {
	cursor
	wake, stop, drained chan struct{}
	first               time.Time
}

func (s *subscription) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func New(clk clock.Clock, boot string) *Manager {
	return &Manager{lookup: loginShell, starting: map[string]*opening{}, clock: clk, boot: boot, live: map[string]*term{}, exited: map[string]*pb.TerminalClosed{}}
}

func (m *Manager) send(u *pb.DaemonUplink) {
	if m.link != nil {
		if err := m.link.Send(context.Background(), u); err != nil {
			m.fail(err)
		}
	}
}

func (m *Manager) result(r *pb.TerminalResult) {
	m.send(&pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalResult{TerminalResult: r}})
}

func (m *Manager) Connect(l *wire.Link, fail func(error)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cancelStarts()
	m.link = l
	m.fail = fail
	rep := &pb.TerminalReport{ProcessId: m.boot}
	for _, t := range m.live {
		t.clear()
		rep.Live = append(rep.Live, t.record)
	}
	for _, e := range m.exited {
		rep.Exited = append(rep.Exited, e)
	}
	m.send(&pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalReport{TerminalReport: rep}})
}

func (t *term) clear() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, s := range t.subs {
		close(s.stop)
	}
	clear(t.subs)
}

func (m *Manager) Disconnect(l *wire.Link) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l == m.link {
		m.cancelStarts()
		m.link = nil
		for _, t := range m.live {
			t.clear()
		}
	}
}

func (t *term) stop() {
	if t.stopping {
		return
	}
	t.stopping = true
	t.clear()
	_ = t.cmd.Process.Signal(syscall.SIGUSR1)
	_ = t.master.Close()
}

func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.stopping = true
	m.cancelStarts()
	m.link = nil
	for _, t := range m.live {
		t.stop()
	}
	m.mu.Unlock()
	m.wg.Wait()
}

func (m *Manager) Handle(l *wire.Link, d *pb.DaemonDownlink) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.link != l || m.stopping {
		return
	}
	switch v := d.Payload.(type) {
	case *pb.DaemonDownlink_TerminalOpen:
		o := v.TerminalOpen
		m.open(l, o)
	case *pb.DaemonDownlink_TerminalForgetExit:
		delete(m.exited, v.TerminalForgetExit.TerminalId)
	case *pb.DaemonDownlink_TerminalCheck:
		q := v.TerminalCheck
		r := &pb.TerminalResult{RequestId: q.GetRequestId()}
		for _, id := range q.GetCheck().GetTerminalIds() {
			if t := m.live[id]; t != nil && t.record.Terminal.SessionId == q.Check.SessionId && t.busy() {
				r.BusyTerminalIds = append(r.BusyTerminalIds, id)
			}
		}
		m.result(r)
	case *pb.DaemonDownlink_TerminalStop:
		q := v.TerminalStop
		r := &pb.TerminalResult{RequestId: q.RequestId}
		if start := m.starting[q.Close.TerminalId]; start != nil {
			start.cancel()
		}
		if t := m.live[q.Close.TerminalId]; t != nil {
			if !q.Close.Force && t.busy() {
				r.Busy = true
			} else {
				t.stop()
				// The link reader stays available while the guard reaps the shell.
				// An online close succeeds only after that cleanup has finished.
				if q.RequestId != "" {
					t.closeRequests = append(t.closeRequests, q.RequestId)
				}
				return
			}
		}
		m.result(r)
	case *pb.DaemonDownlink_TerminalResize:
		q := v.TerminalResize
		if t := m.live[q.TerminalId]; t != nil && t.resize(q.Cols, q.Rows) == nil {
			t.record.Terminal.Cols = q.Cols
			t.record.Terminal.Rows = q.Rows
			m.state(t)
		}
	case *pb.DaemonDownlink_TerminalInput:
		q := v.TerminalInput
		if t := m.live[q.TerminalId]; t != nil && !t.stopping {
			t.enqueue(q.Data)
		}
	case *pb.DaemonDownlink_TerminalWatch:
		q := v.TerminalWatch
		if t := m.live[q.Subscribe.TerminalId]; t != nil && !t.stopping {
			s := &subscription{drained: make(chan struct{}), wake: make(chan struct{}, 1), stop: make(chan struct{})}
			s.replay = q.ReplayPending
			s.pos = q.Subscribe.GetResumeOffset()
			s.reset = q.Subscribe.ResumeOffset == nil
			s.ack = s.pos
			if q.Acknowledged != nil {
				s.ack = min(s.pos, *q.Acknowledged)
			}
			t.mu.Lock()
			if old := t.subs[q.SubscriptionId]; old != nil {
				close(old.stop)
			}
			t.subs[q.SubscriptionId] = s
			t.mu.Unlock()
			fail := m.fail
			m.wg.Go(func() { m.stream(l, t, s, q.SubscriptionId, fail) })
		}
	case *pb.DaemonDownlink_TerminalUnwatch:
		q := v.TerminalUnwatch
		if t := m.live[q.TerminalId]; t != nil {
			t.mu.Lock()
			if s := t.subs[q.SubscriptionId]; s != nil {
				delete(t.subs, q.SubscriptionId)
				close(s.stop)
			}
			t.mu.Unlock()
		}
	case *pb.DaemonDownlink_TerminalConsumed:
		q := v.TerminalConsumed
		if t := m.live[q.Ack.TerminalId]; t != nil {
			t.mu.Lock()
			if s := t.subs[q.SubscriptionId]; s != nil && q.Ack.Offset > s.ack && q.Ack.Offset <= s.pos {
				s.ack = q.Ack.Offset
				s.signal()
			}
			t.mu.Unlock()
		}
	}
}

func (m *Manager) cancelStarts() {
	for _, op := range m.starting {
		op.cancel()
	}
}

// Reserve the slot on the link reader. Only the startup goroutine owns
// the PTY until the guard reports that the shell was started.
func (m *Manager) open(l *wire.Link, o *pb.TerminalOpen) {
	info := o.Record.Terminal
	id := info.TerminalId
	count := 0
	for _, other := range m.live {
		if other.record.Terminal.SessionId == info.SessionId && !other.stopping {
			count++
		}
	}
	for _, op := range m.starting {
		if op.session == info.SessionId {
			count++
		}
	}
	if count >= 8 || m.live[id] != nil || m.starting[id] != nil || len(m.starting) >= 4 {
		m.result(&pb.TerminalResult{RequestId: id, Error: "terminal start limit reached"})
		return
	}
	ctx, cancel := clock.WithTimeout(context.Background(), m.clock, 10*time.Second)
	op := &opening{session: info.SessionId, cancel: cancel}
	m.starting[id] = op
	// Report the deadline even if the OS is still unwinding the failed
	// start. The slot remains occupied until the startup routine returns.
	m.wg.Go(func() {
		<-ctx.Done()
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.starting[id] == op && m.link == l && !m.stopping {
			op.replied = true
			m.result(&pb.TerminalResult{RequestId: id, Error: "terminal start cancelled or timed out"})
		}
	})
	m.wg.Go(func() {
		defer cancel()
		t := &term{record: proto.CloneOf(o.Record), done: make(chan struct{}), inputReady: make(chan struct{}, 1), subs: map[string]*subscription{}}
		// Let the child's chdir follow links and check directory access at startup.
		cwd := o.Cwd
		if filepath.IsAbs(o.Directory) {
			cwd = o.Directory
		} else if o.Directory != "" {
			cwd = filepath.Join(cwd, o.Directory)
		}
		err := t.start(ctx, cwd, m.lookup(ctx))
		m.mu.Lock()
		active := m.starting[id] == op && m.link == l && !m.stopping && !op.replied
		delete(m.starting, id)
		if active && ctx.Err() == nil && err == nil {
			m.live[id] = t
			m.result(&pb.TerminalResult{RequestId: id, Terminal: t.record.Terminal})
			m.mu.Unlock()
			cancel()
			m.run(t)
			return
		}
		if active {
			msg := "terminal start cancelled or timed out"
			if ctx.Err() == nil && err != nil {
				msg = err.Error()
			}
			m.result(&pb.TerminalResult{RequestId: id, Error: msg})
		}
		m.mu.Unlock()
		if err == nil {
			t.stop()
			_ = t.cmd.Wait()
		}
	})
}

func (t *term) enqueue(data []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(data) == 0 || len(data) > wire.TerminalInputBudget-len(t.input)-t.writing {
		return
	}
	t.input = append(t.input, data...)
	select {
	case t.inputReady <- struct{}{}:
	default:
	}
}

func (t *term) writeInput() {
	for {
		select {
		case <-t.done:
			return
		case <-t.inputReady:
			t.mu.Lock()
			data := t.input
			t.input = nil
			t.writing = len(data)
			t.mu.Unlock()
			_, err := t.master.Write(data)
			t.mu.Lock()
			t.writing = 0
			t.mu.Unlock()
			if err != nil {
				return
			}
		}
	}
}

func (m *Manager) state(t *term) {
	m.send(&pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalState{TerminalState: t.record.Terminal}})
}

func (m *Manager) title(t *term, title string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t.title = title
	if t.titleTimer || t.record.Terminal.Title == title {
		return
	}
	t.titleTimer = true
	at := t.nextTitle
	m.wg.Go(func() {
		if at.After(m.clock.Now()) {
			select {
			case <-t.done:
				return
			case <-clock.Until(m.clock, at):
			}
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		t.titleTimer = false
		if t.title != t.record.Terminal.Title && m.live[t.record.Terminal.TerminalId] == t {
			t.record.Terminal.Title = t.title
			t.nextTitle = m.clock.Now().Add(time.Second)
			m.state(t)
		}
	})
}

func (m *Manager) run(t *term) {
	readDone, writeDone := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(readDone)
		var parser osc
		buf := make([]byte, frameSize)
		for {
			n, err := t.master.Read(buf)
			if n > 0 {
				t.mu.Lock()
				was := t.ring.end
				t.ring.append(buf[:n])
				for _, s := range t.subs {
					if s.pos == was {
						s.first = m.clock.Now()
						s.signal()
					}
				}
				t.mu.Unlock()
				parser.feed(buf[:n], func(title string) { m.title(t, title) })
			}
			if err != nil {
				return
			}
		}
	}()
	go func() { defer close(writeDone); t.writeInput() }()
	_ = t.cmd.Wait()
	close(t.done)
	// A slave close can leave unread bytes in the kernel. Let the reader
	// reach EOF before closing the master, then wait for socket receipts.
	deadline := m.clock.After(500 * time.Millisecond)
	select {
	case <-readDone:
		t.mu.Lock()
		t.eof = true
		var draining []*subscription
		for _, s := range t.subs {
			s.signal()
			draining = append(draining, s)
		}
		t.mu.Unlock()
	drain:
		for _, s := range draining {
			select {
			case <-s.drained:
			case <-deadline:
				break drain
			}
		}
	case <-deadline:
	}
	t.master.Close()
	<-readDone
	<-writeDone
	m.mu.Lock()
	defer m.mu.Unlock()
	t.clear()
	id := t.record.Terminal.TerminalId
	delete(m.live, id)
	e := &pb.TerminalClosed{TerminalId: id, Reason: pb.TerminalClosed_REASON_EXITED, ExitCode: int32(t.cmd.ProcessState.ExitCode())}
	if t.stopping {
		e.Reason = pb.TerminalClosed_REASON_CLOSED
	}
	for _, request := range t.closeRequests {
		m.result(&pb.TerminalResult{RequestId: request})
	}
	m.exited[id] = e
	m.send(&pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalExit{TerminalExit: e}})
}

// Each subscriber may have one write in flight. Coalesce small live reads
// from the first wakeup. Space full frames to leave room for interactive traffic.
func (m *Manager) stream(l *wire.Link, t *term, s *subscription, id string, fail func(error)) {
	defer close(s.drained)
	for {
		select {
		case <-s.stop:
			return
		default:
		}
		t.mu.Lock()
		// A timer belongs to the first byte of a live burst. Acks and
		// stale wakeups cannot start a timer for a future keystroke.
		if !s.first.IsZero() && t.ring.end-s.pos < frameSize && s.pos-s.ack < window {
			at := s.first.Add(time.Millisecond)
			s.first = time.Time{}
			t.mu.Unlock()
			select {
			case <-s.stop:
				return
			case <-clock.Until(m.clock, at):
			}
			continue
		}
		o := s.next(&t.ring)
		if o != nil {
			s.first = time.Time{}
		}
		caughtUp := s.pos == t.ring.end
		if o == nil && t.eof && caughtUp {
			t.mu.Unlock()
			return
		}
		repaint := o != nil && s.replay && caughtUp
		if repaint {
			s.replay = false
		}
		replayPending := s.replay
		t.mu.Unlock()
		if o == nil {
			select {
			case <-s.stop:
				return
			case <-s.wake:
			}
			continue
		}
		o.TerminalId = t.record.Terminal.TerminalId
		u := &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalFrame{TerminalFrame: &pb.TerminalFrame{SubscriptionId: id, Output: o, ReplayPending: replayPending}}}
		for {
			written, err := l.SendTunnel(u, nil)
			if errors.Is(err, wire.ErrBusy) {
				select {
				case <-s.stop:
					return
				case <-m.clock.After(time.Millisecond):
					continue
				}
			}
			if err != nil {
				fail(err)
				return
			}
			select {
			case <-s.stop:
				return
			case <-l.Done():
				return
			case <-written:
			}
			break
		}
		if repaint {
			m.mu.Lock()
			info := t.record.Terminal
			if !t.stopping && m.live[info.TerminalId] == t {
				_ = t.resize(info.Cols, repaintRows(info.Rows))
				_ = t.resize(info.Cols, info.Rows)
			}
			m.mu.Unlock()
		}
		if len(o.Data) == frameSize {
			select {
			case <-s.stop:
				return
			case <-m.clock.After(6 * time.Millisecond):
			}
		}
	}
}

func repaintRows(rows uint32) uint32 {
	if rows == 1 {
		return 2
	}
	return rows - 1
}
