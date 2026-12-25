package terminal

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/coder/websocket"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

type page struct {
	user                                string
	subs                                map[string]*subscription
	order                               uint64
	queue                               []*pb.TerminalServerMessage
	ready                               chan struct{}
	controls, controlBytes, outputBytes int
	cancel                              context.CancelFunc
}

type subscription struct {
	id        string
	next, ack *uint64
	replay    bool
}

// Keep a single FIFO for exit ordering. Output uses the byte windows,
// independently of the two limits on state and lifecycle messages.
func (p *page) enqueue(m *pb.TerminalServerMessage) {
	if o := m.GetOutput(); o != nil {
		p.outputBytes += max(1, len(o.Data))
		if p.outputBytes > 16*(256<<10) {
			p.cancel()
			return
		}
	} else {
		p.controls++
		p.controlBytes += proto.Size(m)
		if p.controls > 512 || p.controlBytes > 1<<20 {
			p.cancel()
			return
		}
	}
	p.queue = append(p.queue, m)
	select {
	case p.ready <- struct{}{}:
	default:
	}
}

func (p *page) pop() *pb.TerminalServerMessage {
	if len(p.queue) == 0 {
		return nil
	}
	m := p.queue[0]
	p.queue[0] = nil
	p.queue = p.queue[1:]
	if o := m.GetOutput(); o != nil {
		p.outputBytes -= max(1, len(o.Data))
	} else {
		p.controls--
		p.controlBytes -= proto.Size(m)
	}
	if len(p.queue) > 0 {
		select {
		case p.ready <- struct{}{}:
		default:
		}
	}
	return m
}

func (p *page) closed(id string, reason pb.TerminalClosed_Reason, code int32) {
	p.enqueue(&pb.TerminalServerMessage{Message: &pb.TerminalServerMessage_Closed{Closed: &pb.TerminalClosed{TerminalId: id, Reason: reason, ExitCode: code}}})
}

func (p *page) output(s *subscription, o *pb.TerminalOutput) bool {
	if o.Reset_ {
		outstanding := uint64(0)
		if s.next != nil && o.Offset >= *s.next {
			outstanding = *s.next - *s.ack
		}
		s.ack = proto.Uint64(o.Offset - outstanding)
	} else if s.next == nil || *s.next != o.Offset {
		return false
	}
	end := o.Offset + uint64(len(o.Data))
	if end < o.Offset || end-*s.ack > 256<<10 {
		return false
	}
	s.next = &end
	p.enqueue(&pb.TerminalServerMessage{Message: &pb.TerminalServerMessage_Output{Output: o}})
	return true
}

func (s *subscription) watch(d *device, id string) {
	d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalWatch{TerminalWatch: &pb.TerminalWatch{SubscriptionId: s.id, Subscribe: &pb.TerminalSubscribe{TerminalId: id, ResumeOffset: s.next}, Acknowledged: s.ack, ReplayPending: s.replay}}})
}

func (r *Registry) unsubscribe(p *page, id string) {
	s := p.subs[id]
	delete(p.subs, id)
	if e := r.live[id]; s != nil && e != nil && e.user == p.user {
		r.devices[e.device].send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalUnwatch{TerminalUnwatch: &pb.TerminalUnwatch{TerminalId: id, SubscriptionId: s.id}}})
	}
}

func (r *Registry) handle(p *page, m *pb.TerminalClientMessage) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.pages[p] {
		return false
	}
	var id string
	switch v := m.Message.(type) {
	case *pb.TerminalClientMessage_Subscribe:
		id = v.Subscribe.TerminalId
	case *pb.TerminalClientMessage_Unsubscribe:
		id = v.Unsubscribe.TerminalId
	case *pb.TerminalClientMessage_Ack:
		id = v.Ack.TerminalId
	case *pb.TerminalClientMessage_Input:
		id = v.Input.TerminalId
		if len(v.Input.Data) > 64<<10 {
			return false
		}
	case *pb.TerminalClientMessage_Resize:
		id = v.Resize.TerminalId
		if !validSize(v.Resize.Cols, v.Resize.Rows) {
			return false
		}
	default:
		return false
	}
	if len(id) > 64 {
		return false
	}
	if m.GetUnsubscribe() != nil {
		r.unsubscribe(p, id)
		return true
	}
	e := r.live[id]
	if e == nil || e.user != p.user {
		if m.GetAck() == nil {
			p.closed(id, pb.TerminalClosed_REASON_UNKNOWN, 0)
		}
		return true
	}
	d := r.devices[e.device]
	switch v := m.Message.(type) {
	case *pb.TerminalClientMessage_Subscribe:
		r.unsubscribe(p, id)
		if len(p.subs) >= 16 {
			return false
		}
		s := &subscription{id: uuid.NewString(), next: v.Subscribe.ResumeOffset, ack: v.Subscribe.ResumeOffset}
		p.subs[id] = s
		s.watch(d, id)
	case *pb.TerminalClientMessage_Input:
		d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalInput{TerminalInput: v.Input}})
	case *pb.TerminalClientMessage_Resize:
		d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalResize{TerminalResize: v.Resize}})
	case *pb.TerminalClientMessage_Ack:
		s := p.subs[id]
		if s != nil && s.next != nil && v.Ack.Offset <= *s.next && v.Ack.Offset > *s.ack {
			s.ack = proto.Uint64(v.Ack.Offset)
			d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalConsumed{TerminalConsumed: &pb.TerminalConsumed{SubscriptionId: s.id, Ack: v.Ack}}})
		}
	}
	return true
}

func allowedOrigin(req *http.Request, public string) bool {
	origin := req.Header.Get("Origin")
	if origin == "" || len(req.Header.Values("Origin")) != 1 {
		return false
	}
	if public != "" {
		return origin == strings.TrimRight(public, "/")
	}
	u, err := url.Parse(origin)
	return err == nil && u.Scheme != "" && u.Host != "" && u.User == nil && u.Path == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && strings.EqualFold(u.Host, req.Host)
}

func (r *Registry) leave(p *page) {
	delete(r.pages, p)
	for id := range p.subs {
		r.unsubscribe(p, id)
	}
}

func (r *Registry) join(p *page) {
	var oldest *page
	n := 0
	for other := range r.pages {
		if other.user == p.user {
			n++
			if oldest == nil || oldest.order > other.order {
				oldest = other
			}
		}
	}
	if n >= 16 {
		r.leave(oldest)
		oldest.cancel()
	}
	r.pageOrder++
	p.order = r.pageOrder
	r.pages[p] = true
}

func (r *Registry) Channel(public string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if !allowedOrigin(req, public) {
			http.Error(w, "untrusted origin", 403)
			return
		}
		u, ok := auth.WebUser(req.Context())
		if !ok {
			http.Error(w, "unauthorized", 401)
			return
		}
		// Origin was checked above, including the TLS proxy case.
		c, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx, cancel := context.WithCancel(req.Context())
		p := &page{user: u.ID, subs: map[string]*subscription{}, ready: make(chan struct{}, 1), cancel: cancel}
		r.mu.Lock()
		list := &pb.TerminalList{}
		for _, e := range r.live {
			if e.user == u.ID {
				list.Terminals = append(list.Terminals, e.info)
			}
		}
		sort.Slice(list.Terminals, func(i, j int) bool {
			a, b := list.Terminals[i], list.Terminals[j]
			if a.CreatedAtUnixMs == b.CreatedAtUnixMs {
				return a.TerminalId < b.TerminalId
			}
			return a.CreatedAtUnixMs < b.CreatedAtUnixMs
		})
		p.enqueue(&pb.TerminalServerMessage{Message: &pb.TerminalServerMessage_List{List: list}})
		r.join(p)
		r.mu.Unlock()
		var wg sync.WaitGroup
		recheck := r.clock.After(webapi.DefaultWatchRecheck)
		expiry := r.clock.After(webapi.WatchLifetime())
		wg.Go(func() { defer cancel(); r.write(ctx, c, p) })
		wg.Go(func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-expiry:
				case <-recheck:
					recheck = r.clock.After(webapi.DefaultWatchRecheck)
					valid, err := webapi.StillSignedIn(ctx, r.st, req.Header, p.user, r.clock.Now())
					if valid || err != nil {
						continue
					}
				}
				r.mu.Lock()
				r.leave(p)
				r.mu.Unlock()
				_ = c.Close(websocket.StatusPolicyViolation, "browser session ended")
				return
			}
		})
		defer func() { cancel(); r.mu.Lock(); r.leave(p); r.mu.Unlock(); wg.Wait() }()
		// Enforce the limit here to return policy violation instead of 1009.
		c.SetReadLimit(-1)
		for {
			kind, reader, err := c.Reader(ctx)
			if err != nil {
				return
			}
			data, err := io.ReadAll(io.LimitReader(reader, (128<<10)+1))
			m := &pb.TerminalClientMessage{}
			if err != nil || kind != websocket.MessageBinary || len(data) > 128<<10 || (proto.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(data, m) != nil || !r.handle(p, m) {
				_ = c.Close(websocket.StatusPolicyViolation, "invalid terminal message")
				return
			}
		}
	})
}

func (r *Registry) write(ctx context.Context, c *websocket.Conn, p *page) {
	ping := r.clock.After(20 * time.Second)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ping:
			timeout, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := c.Ping(timeout)
			cancel()
			if err != nil {
				return
			}
			ping = r.clock.After(20 * time.Second)
		case <-p.ready:
			r.mu.Lock()
			m := p.pop()
			r.mu.Unlock()
			if m == nil {
				continue
			}
			b, err := proto.Marshal(m)
			if err != nil {
				return
			}
			timeout, cancel := context.WithTimeout(ctx, 10*time.Second)
			err = c.Write(timeout, websocket.MessageBinary, b)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

func (r *Registry) Shutdown(context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for p := range r.pages {
		p.cancel()
	}
	return nil
}
