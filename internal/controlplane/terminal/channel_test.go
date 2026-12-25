package terminal

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"github.com/coder/websocket"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestOrigin(t *testing.T) {
	for _, tc := range []struct {
		public, origin string
		want           bool
	}{
		{"https://public.example", "https://public.example", true},
		{"https://public.example", "http://public.example", false},
		{"https://public.example", "https://proxy:8080", false},
		{"https://public.example", "", false},
		{"", "", false}, {"", "null", false}, {"", "https://proxy", false},
		{"", "https://elsewhere:8080", false}, {"", "https://proxy:8080", true},
		{"", "http://proxy:8080", true}, {"", "https://proxy:8080/path", false},
	} {
		req := httptest.NewRequest("GET", "http://proxy:8080/", nil)
		req.Header.Set("Origin", tc.origin)
		if allowedOrigin(req, tc.public) != tc.want {
			t.Errorf("public=%q origin=%q", tc.public, tc.origin)
		}
	}
}

func TestBrowserLifetimeAndLimits(t *testing.T) {
	r, _, st := fixture(t)
	db, err := sqlite.Open(t.Context(), sqlitetest.Path(t), sqlite.Options{})
	check(t, err)
	t.Cleanup(func() { db.Close() })
	st.Store = db
	clk := r.clock.(*clock.Fake)
	now := clk.Now().UnixMilli()
	check(t, db.CreateSuperUser(t.Context(), store.User{ID: "owner", Name: "owner", Email: "owner@example.com", Role: store.RoleSuper, CreatedAt: now}, nil))
	token, err := auth.NewToken()
	check(t, err)
	check(t, db.CreateWebSession(t.Context(), store.WebSession{UserID: "owner", TokenHash: auth.HashToken(token), CreatedAt: now, LastUsedAt: now, ExpiresAt: now + store.WebSessionIdleTimeout.Milliseconds()}))
	web, err := auth.NewWebService(t.Context(), db, auth.WebConfig{DevInsecure: true, Now: clk.Now, BcryptCost: bcrypt.MinCost})
	check(t, err)
	mux := http.NewServeMux()
	web.Register(mux)
	mux.Handle("/terminal", web.RequireWeb(r.Channel("")))
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	_, read := attach(t, r, &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("a")}})
	ctx := wait.Ctx(t)
	cookie := auth.SessionCookie + "=" + token
	dial := func() *websocket.Conn {
		c, _, err := websocket.Dial(ctx, server.URL+"/terminal", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {cookie}, "Origin": {server.URL}}})
		check(t, err)
		t.Cleanup(func() { c.CloseNow() })
		_, _, err = c.Read(ctx)
		check(t, err)
		return c
	}
	expectPolicy := func(c *websocket.Conn) {
		_, _, err := c.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatalf("close status: %v", err)
		}
	}
	// Unknown protobuf fields keep the boundary messages valid.
	padded := func(size int) []byte {
		data, _ := proto.Marshal(subscribe("missing"))
		data = protowire.AppendTag(data, 77, protowire.BytesType)
		data = protowire.AppendBytes(data, make([]byte, size-len(data)-3))
		if len(data) != size || proto.Unmarshal(data, new(pb.TerminalClientMessage)) != nil {
			t.Fatal("invalid boundary fixture")
		}
		return data
	}
	c := dial()
	check(t, c.Write(ctx, websocket.MessageBinary, padded(128<<10)))
	_, _, err = c.Read(ctx)
	check(t, err)
	check(t, c.Write(ctx, websocket.MessageBinary, padded((128<<10)+1)))
	expectPolicy(c)
	c = dial()
	for _, size := range []int{64 << 10, (64 << 10) + 1} {
		data, err := proto.Marshal(input("a", size))
		check(t, err)
		check(t, c.Write(ctx, websocket.MessageBinary, data))
		if size == 64<<10 && len(read().GetTerminalInput().GetData()) != size {
			t.Fatal("lost input at limit")
		}
	}
	expectPolicy(c)
	c = dial()
	clk.Advance(66 * time.Minute)
	expectPolicy(c)
	c = dial()
	data, err := proto.Marshal(subscribe("a"))
	check(t, err)
	check(t, c.Write(ctx, websocket.MessageBinary, data))
	sub := read().GetTerminalWatch()
	if sub == nil {
		t.Fatal("subscription not established")
	}
	req := connect.NewRequest(&pb.LogoutRequest{})
	req.Header().Set("Cookie", cookie)
	_, err = api.NewAuthServiceClient(server.Client(), server.URL).Logout(ctx, req)
	check(t, err)
	clk.Advance(webapi.DefaultWatchRecheck)
	expectPolicy(c)
	if read().GetTerminalUnwatch().GetSubscriptionId() != sub.SubscriptionId {
		t.Fatal("logout did not release subscription")
	}
}

func subscribe(id string) *pb.TerminalClientMessage {
	return &pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Subscribe{Subscribe: &pb.TerminalSubscribe{TerminalId: id}}}
}

func input(id string, size int) *pb.TerminalClientMessage {
	return &pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Input{Input: &pb.TerminalInput{TerminalId: id, Data: make([]byte, size)}}}
}

func TestPageLimits(t *testing.T) {
	r, p, _ := fixture(t)
	for i := range 17 {
		id := fmt.Sprint(i)
		r.live[id] = &entry{user: p.user, info: record(id).Terminal}
		if r.handle(p, subscribe(id)) != (i < 16) {
			t.Fatalf("subscription %d", i+1)
		}
	}
	if r.handle(p, subscribe(strings.Repeat("a", 65))) || !r.handle(p, subscribe(strings.Repeat("a", 64))) {
		t.Fatal("id length")
	}
	p.pop()
	var cancelled bool
	p.cancel = func() { cancelled = true }
	for range 16 {
		r.join(&page{user: p.user, cancel: func() { t.Error("wrong page closed") }})
	}
	if !cancelled || len(r.pages) != 16 || len(p.subs) != 0 {
		t.Fatal("oldest page retained")
	}
	for _, large := range []bool{false, true} {
		cancelled = false
		q := &page{cancel: func() { cancelled = true }}
		for range 2048 {
			q.enqueue(&pb.TerminalServerMessage{Message: &pb.TerminalServerMessage_Output{Output: &pb.TerminalOutput{Data: []byte("x")}}})
		}
		if cancelled {
			t.Fatal("output used state slots")
		}
		if large {
			for range 128 {
				q.closed(strings.Repeat("x", 8192), pb.TerminalClosed_REASON_UNKNOWN, 0)
			}
		} else {
			for range 512 {
				q.closed("a", pb.TerminalClosed_REASON_UNKNOWN, 0)
			}
			if cancelled {
				t.Fatal("premature eviction")
			}
			q.closed("a", pb.TerminalClosed_REASON_UNKNOWN, 0)
		}
		if !cancelled {
			t.Fatal("unbounded state queue")
		}
	}
}

func TestPageCreditAndRouting(t *testing.T) {
	r, p, _ := fixture(t)
	q := &page{user: "owner", subs: map[string]*subscription{}, cancel: func() { t.Fatal("overflow") }}
	r.join(q)
	l, read := attach(t, r, &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("a")}})
	p.pop()
	q.pop()
	r.handle(p, subscribe("a"))
	id := read().GetTerminalWatch().SubscriptionId
	r.handle(q, subscribe("a"))
	other := read().GetTerminalWatch().SubscriptionId
	send := func(sub string, pos uint64, n int, reset bool) bool {
		f := &pb.TerminalFrame{SubscriptionId: sub, Output: &pb.TerminalOutput{TerminalId: "a", Offset: pos, Data: make([]byte, n), Reset_: reset}}
		return r.Receive(t.Context(), "device", l, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalFrame{TerminalFrame: f}})
	}
	if !send("obsolete", 0, 1, true) || len(p.queue)+len(q.queue) != 0 {
		t.Fatal("obsolete subscription reached a page")
	}
	for i := range 8 {
		if !send(id, uint64(i*32768), 32768, i == 0) {
			t.Fatal("valid window")
		}
	}
	if send(id, 256<<10, 1, false) || len(q.queue) != 0 || len(p.queue) != 8 {
		t.Fatal("invalid window or cross-page delivery")
	}
	if !send(other, 0, 4, true) || len(q.queue) != 1 {
		t.Fatal("second page stalled")
	}
	ack := func(n uint64) {
		r.handle(p, &pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Ack{Ack: &pb.TerminalAck{TerminalId: "a", Offset: n}}})
	}
	ack(100)
	ack(99)
	ack(100)
	ack((256 << 10) + 1)
	ack(101)
	for _, n := range []uint64{100, 101} {
		if read().GetTerminalConsumed().GetAck().GetOffset() != n {
			t.Fatal("invalid ack forwarded")
		}
	}
	if !send(id, 1<<20, 101, true) || send(id, (1<<20)+101, 1, false) {
		t.Fatal("reset created new credit")
	}
	r.leave(p)
	if read().GetTerminalUnwatch().SubscriptionId != id {
		t.Fatal("wrong subscription released")
	}
}

func TestInputQueueIsolation(t *testing.T) {
	a, _ := wiretest.Pipe(wiretest.Options{AtoB: wiretest.Faults{BlockWrites: true}})
	l, err := wire.New(a, wire.DaemonControlSide, wire.Options{DisableHeartbeat: true})
	check(t, err)
	t.Cleanup(func() { l.Close() })
	d := &device{boot: "b", link: l, abort: func() { t.Fatal("failed shared link") }}
	send := func(id string, n int) bool {
		return d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalInput{TerminalInput: input(id, n).GetInput()}})
	}
	for range 16 {
		if !send("slow", 64<<10) {
			t.Fatal("dropped before byte limit")
		}
	}
	if send("slow", 1) || !send("fast", 1) {
		t.Fatal("downlink limit not isolated")
	}
	for range 1024 {
		send("fast", 1)
	}
	check(t, l.Send(context.Background(), &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_ListJobs{ListJobs: &pb.ListJobs{}}}))
}
