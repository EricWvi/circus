package terminal

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"google.golang.org/protobuf/proto"
)

func TestMain(m *testing.M) { os.Exit(leakcheck.Run(m, leakcheck.Config{})) }

type testStore struct {
	store.Store
	session       store.Session
	notifications []*pb.Notification
}

func (s *testStore) GetSessionIncludingDraft(_ context.Context, id string, _ int64) (store.Session, error) {
	if id != s.session.ID {
		return store.Session{}, store.ErrNotFound
	}
	return s.session, nil
}

func (s *testStore) GetIdentity(context.Context, store.PrincipalKind, string) (store.Identity, error) {
	return store.Identity{Name: "desk"}, nil
}

func (s *testStore) AppendNotification(_ context.Context, _ string, _ int64, data []byte) error {
	n := new(pb.Notification)
	s.notifications = append(s.notifications, n)
	return proto.Unmarshal(data, n)
}

func fixture(t *testing.T) (*Registry, *page, *testStore) {
	leakcheck.Track(t)
	st := &testStore{session: store.Session{UserID: "owner", DeviceID: "device", ID: "session", StartDirectory: "/home"}}
	r := New(st, clock.New())
	p := &page{user: "owner", ready: make(chan struct{}, 1), subs: map[string]*subscription{}, cancel: func() { t.Fatal("overflow") }}
	r.pages[p] = true
	return r, p, st
}

func record(id string) *pb.TerminalRecord {
	return &pb.TerminalRecord{Terminal: &pb.Terminal{TerminalId: id, SessionId: "session", Cols: 80, Rows: 24}, ClientRequestId: id}
}

func attach(t *testing.T, r *Registry, rep *pb.TerminalReport) (*wire.Link, func() *pb.DaemonDownlink) {
	t.Helper()
	a, b := wiretest.Pipe(wiretest.Options{})
	l, err := wire.New(a, wire.DaemonControlSide, wire.Options{DisableHeartbeat: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	r.Connect("owner", "device", r.highest["device"]+1, l, func() { t.Fatal("send failed") })
	if !r.Receive(t.Context(), "device", l, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalReport{TerminalReport: rep}}) {
		t.Fatal("report rejected")
	}
	return l, func() *pb.DaemonDownlink {
		buf, err := b.ReadMessage(wait.Ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		m := new(pb.DaemonDownlink)
		if err := proto.Unmarshal(buf, m); err != nil {
			t.Fatal(err)
		}
		return m
	}
}

func TestReconcile(t *testing.T) {
	r, p, st := fixture(t)
	report := &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("a"), record("b")}}
	l, read := attach(t, r, report)
	for range 2 {
		if p.pop().GetOpened() == nil {
			t.Fatal("not adopted")
		}
	}
	ids, release := r.FilterAutoArchive([]string{"session", "other"})
	release()
	if len(ids) != 1 || ids[0] != "other" {
		t.Fatal("auto-archive filter")
	}
	if !r.Has("session") {
		t.Fatal("missing auto-archive guard")
	}
	r.handle(p, &pb.TerminalClientMessage{Message: &pb.TerminalClientMessage_Subscribe{Subscribe: &pb.TerminalSubscribe{TerminalId: "a"}}})
	s := read().GetTerminalWatch()
	frame := &pb.TerminalFrame{SubscriptionId: s.SubscriptionId, ReplayPending: true, Output: &pb.TerminalOutput{TerminalId: "a", Reset_: true, Offset: 80, Data: []byte("123")}}
	if !r.Receive(t.Context(), "device", l, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalFrame{TerminalFrame: frame}}) || p.pop().GetOutput().Offset != 80 {
		t.Fatal("forwarding")
	}
	r.Disconnect("device", l)
	for range 2 {
		if p.pop().GetUpdated().Terminal.Reachable {
			t.Fatal("still reachable")
		}
	}
	if !r.Has("session") {
		t.Fatal("offline terminals must protect their session")
	}
	l, read = attach(t, r, report)
	q := read().GetTerminalWatch()
	if !q.ReplayPending || q.Subscribe.GetResumeOffset() != 83 || q.GetAcknowledged() != 80 {
		t.Fatal("lost position or unacknowledged bytes")
	}
	for range 2 {
		if !p.pop().GetUpdated().Terminal.Reachable {
			t.Fatal("not resumed")
		}
	}
	r.Disconnect("device", l)
	for range 2 {
		p.pop()
	}
	attach(t, r, &pb.TerminalReport{ProcessId: "two"})
	for range 2 {
		if p.pop().GetClosed().Reason != pb.TerminalClosed_REASON_DAEMON_EXITED {
			t.Fatal("restart reason")
		}
	}
	if len(st.notifications) != 1 || st.notifications[0].GetTerminalsEnded().Count != 2 || st.notifications[0].GetTerminalsEnded().DeviceName != "desk" {
		t.Fatal("wrong notification")
	}
}

func TestOfflineExitAndDeletion(t *testing.T) {
	r, p, st := fixture(t)
	rep := &pb.TerminalReport{ProcessId: "same", Live: []*pb.TerminalRecord{record("t")}}
	l, _ := attach(t, r, rep)
	p.pop()
	r.Disconnect("device", l)
	p.pop()
	l, read := attach(t, r, &pb.TerminalReport{ProcessId: "same", Exited: []*pb.TerminalClosed{{TerminalId: "t", ExitCode: 134}}})
	if c := p.pop().GetClosed(); c.ExitCode != 134 || c.Reason != pb.TerminalClosed_REASON_EXITED || len(st.notifications) != 0 {
		t.Fatal("offline exit")
	}
	if read().GetTerminalForgetExit().TerminalId != "t" {
		t.Fatal("exit not acknowledged")
	}
	r.Disconnect("device", l)
	l, _ = attach(t, r, rep)
	p.pop()
	r.Disconnect("device", l)
	p.pop()
	r.End("session", pb.TerminalClosed_REASON_SESSION_DELETED)
	if p.pop().GetClosed().Reason != pb.TerminalClosed_REASON_SESSION_DELETED || r.Has("session") {
		t.Fatal("delete")
	}
	l, read = attach(t, r, rep)
	if !read().GetTerminalStop().Close.Force {
		t.Fatal("lost close mark")
	}
	r.Disconnect("device", l)
	st.session.ArchivedAt = 1
	_, read = attach(t, r, &pb.TerminalReport{ProcessId: "same", Live: []*pb.TerminalRecord{record("another")}})
	if read().GetTerminalStop().Close.TerminalId != "another" || r.Has("session") {
		t.Fatal("adopted archived session")
	}
	if p.pop().GetClosed().GetReason() != pb.TerminalClosed_REASON_SESSION_ARCHIVED {
		t.Fatal("missing archive reason")
	}
}

func TestOwnershipAndLimits(t *testing.T) {
	r, p, st := fixture(t)
	rep := &pb.TerminalReport{ProcessId: "one"}
	for _, id := range []string{"a", "b", "c", "d", "e", "f", "g", "h"} {
		rep.Live = append(rep.Live, record(id))
	}
	attach(t, r, rep)
	for range 8 {
		p.pop()
	}
	p.user = "other"
	for _, m := range []*pb.TerminalClientMessage{
		{Message: &pb.TerminalClientMessage_Subscribe{Subscribe: &pb.TerminalSubscribe{TerminalId: "a"}}},
		{Message: &pb.TerminalClientMessage_Input{Input: &pb.TerminalInput{TerminalId: "a"}}},
		{Message: &pb.TerminalClientMessage_Resize{Resize: &pb.TerminalResize{TerminalId: "a", Cols: 2, Rows: 1}}},
	} {
		if !r.handle(p, m) || p.pop().GetClosed().Reason != pb.TerminalClosed_REASON_UNKNOWN {
			t.Fatal("foreign terminal exposed")
		}
	}
	req := &pb.CreateTerminalRequest{SessionId: "session", Cols: 2, Rows: 1}
	check := func(code connect.Code, reason string) {
		_, _, err := r.open(t.Context(), "owner", req)
		if connect.CodeOf(err) != code || err.(*connect.Error).Message() != reason {
			t.Fatalf("unexpected error %v", err)
		}
	}
	check(connect.CodeFailedPrecondition, "TERMINAL_LIMIT")
	req.ClientRequestId = "b"
	if _, info, err := r.open(t.Context(), "owner", req); err != nil || info.TerminalId != "b" {
		t.Fatal("retry at limit")
	}
	st.session.ParentSessionID = "main"
	check(connect.CodeInvalidArgument, "TERMINAL_MAIN_SESSION_ONLY")
	st.session.ParentSessionID = ""
	st.session.ArchivedAt = 1
	check(connect.CodeFailedPrecondition, "TERMINAL_SESSION_ARCHIVED")
	if validSize(1, 1) || validSize(2, 0) || validSize(1001, 1) || validSize(2, 501) || !validSize(1000, 500) || !validSize(2, 1) {
		t.Fatal("invalid size bounds")
	}
}

func TestRevokeAndGenerationFence(t *testing.T) {
	r, p, _ := fixture(t)
	l, _ := attach(t, r, &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("t")}})
	p.pop()
	r.Disconnect("device", l)
	p.pop()
	r.Connect("owner", "device", 1, l, func() { t.Fatal("late registration") })
	if r.devices["device"] != nil {
		t.Fatal("late link registered after disconnect")
	}
	r.Revoke("device", 0)
	if p.pop().GetClosed().GetReason() != pb.TerminalClosed_REASON_DAEMON_EXITED || r.Has("session") {
		t.Fatal("offline identity retained")
	}
	l, _ = attach(t, r, &pb.TerminalReport{ProcessId: "new", Live: []*pb.TerminalRecord{record("new")}})
	p.pop()
	op, _, err := r.open(t.Context(), "owner", &pb.CreateTerminalRequest{SessionId: "session", Cols: 80, Rows: 24})
	check(t, err)
	r.closing["old"] = "device"
	r.Revoke("device", 1)
	if !r.Has("session") {
		t.Fatal("stale revocation")
	}
	aborted := false
	r.devices["device"].abort = func() { aborted = true }
	r.Revoke("device", 2)
	wait.Recv(t, op.done)
	if !aborted || r.Has("session") || len(r.closing) != 0 || len(r.pending) != 0 || p.pop().GetClosed().GetReason() != pb.TerminalClosed_REASON_DAEMON_EXITED {
		t.Fatal("incomplete cleanup")
	}
	r.Disconnect("device", l)
}

func TestLostCloseConfirmation(t *testing.T) {
	r, p, _ := fixture(t)
	rep := &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("a")}}
	l, _ := attach(t, r, rep)
	p.pop()
	op := &operation{device: "device", closeID: "a", done: make(chan struct{})}
	r.pending["close"] = op
	r.Disconnect("device", l)
	wait.Recv(t, op.done)
	if op.result == nil || p.pop().GetClosed().GetReason() != pb.TerminalClosed_REASON_CLOSED || r.Has("session") {
		t.Fatal("unconfirmed close lost")
	}
	_, read := attach(t, r, rep)
	if !read().GetTerminalStop().GetClose().GetForce() {
		t.Fatal("missing stop on return")
	}
}

type checkedStore struct {
	*testStore
	r           *Registry
	t           *testing.T
	reads       int
	onWorkspace func()
}

func (s *checkedStore) unlocked() {
	if !s.r.mu.TryLock() {
		s.t.Fatal("store accessed under registry mutex")
	}
	s.r.mu.Unlock()
}

func (s *checkedStore) GetSessionIncludingDraft(ctx context.Context, id string, now int64) (store.Session, error) {
	s.unlocked()
	s.reads++
	return s.testStore.GetSessionIncludingDraft(ctx, id, now)
}

func (s *checkedStore) GetWorkspace(context.Context, string, string) (store.Workspace, error) {
	s.unlocked()
	s.onWorkspace()
	return store.Workspace{WorkspacePatch: store.WorkspacePatch{State: store.WorkspaceReady, Path: "/home"}}, nil
}

func (s *checkedStore) GetIdentity(ctx context.Context, k store.PrincipalKind, id string) (store.Identity, error) {
	s.unlocked()
	return s.testStore.GetIdentity(ctx, k, id)
}

func (s *checkedStore) AppendNotification(ctx context.Context, id string, now int64, data []byte) error {
	s.unlocked()
	return s.testStore.AppendNotification(ctx, id, now, data)
}

func TestStoreOutsideRegistryLock(t *testing.T) {
	r, _, st := fixture(t)
	checked := &checkedStore{testStore: st, r: r, t: t}
	r.st = checked
	l, _ := attach(t, r, &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("a"), record("b")}})
	if checked.reads != 1 {
		t.Fatal("repeated session lookup")
	}
	st.session.Workspace = true
	checked.onWorkspace = func() { r.Disconnect("device", l) }
	if _, _, err := r.open(t.Context(), "owner", &pb.CreateTerminalRequest{SessionId: "session", Cols: 80, Rows: 24}); connect.CodeOf(err) != connect.CodeUnavailable || len(r.pending) != 0 {
		t.Fatal("open survived link loss")
	}
	l, _ = attach(t, r, &pb.TerminalReport{ProcessId: "two"})
	r.Disconnect("device", l)
	attach(t, r, &pb.TerminalReport{ProcessId: "two"})
	if len(st.notifications) != 1 {
		t.Fatal("duplicate or lost notification")
	}
}

func TestCheckTerminalBusy(t *testing.T) {
	r, p, st := fixture(t)
	q := &pb.CheckTerminalBusyRequest{SessionId: "session", TerminalIds: []string{"b", "gone", "a", "b", "elsewhere", "idle"}}
	if _, err := r.CheckTerminalBusy(t.Context(), connect.NewRequest(q)); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("anonymous check: %v", err)
	}
	for _, tc := range []struct{ user, session string }{{"other", "session"}, {"owner", "missing"}} {
		if _, err := r.checkBusy(t.Context(), tc.user, &pb.CheckTerminalBusyRequest{SessionId: tc.session}); connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("foreign or missing session: %v", err)
		}
	}
	st.session.ParentSessionID = "parent"
	if _, err := r.checkBusy(t.Context(), "owner", q); connect.CodeOf(err) != connect.CodeInvalidArgument || err.(*connect.Error).Message() != "TERMINAL_MAIN_SESSION_ONLY" {
		t.Fatalf("agent session: %v", err)
	}
	st.session.ParentSessionID = ""
	rep := &pb.TerminalReport{ProcessId: "boot", Live: []*pb.TerminalRecord{record("a"), record("b"), record("idle")}}
	l, read := attach(t, r, rep)
	for range rep.Live {
		p.pop()
	}
	r.live["elsewhere"] = &entry{user: "owner", device: "device", info: &pb.Terminal{TerminalId: "elsewhere", SessionId: "other"}}
	if got, err := r.checkBusy(t.Context(), "owner", &pb.CheckTerminalBusyRequest{SessionId: "session"}); err != nil || !proto.Equal(got, &pb.CheckTerminalBusyResponse{}) {
		t.Fatalf("empty check: %v %v", got, err)
	}
	type answer struct {
		msg *pb.CheckTerminalBusyResponse
		err error
	}
	start := func(ctx context.Context) (*pb.TerminalCheck, chan answer) {
		done := make(chan answer, 1)
		go func() {
			msg, err := r.checkBusy(ctx, "owner", q)
			done <- answer{msg, err}
		}()
		order := read().GetTerminalCheck()
		want := &pb.CheckTerminalBusyRequest{SessionId: "session", TerminalIds: []string{"b", "a", "idle"}}
		if order.GetRequestId() == "" || !proto.Equal(order.GetCheck(), want) {
			t.Fatalf("unexpected check: %v", order)
		}
		return order, done
	}
	order, done := start(t.Context())
	result := &pb.TerminalResult{RequestId: order.RequestId, BusyTerminalIds: []string{"a", "elsewhere", "b", "a", "gone"}}
	if !r.Receive(t.Context(), "device", l, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalResult{TerminalResult: result}}) {
		t.Fatal("result refused")
	}
	if got := wait.Recv(t, done); got.err != nil || !proto.Equal(got.msg, &pb.CheckTerminalBusyResponse{BusyTerminalIds: []string{"b", "a"}}) {
		t.Fatalf("busy: %v %v", got.msg, got.err)
	}
	if len(r.live) != 4 || len(r.closing) != 0 || p.pop() != nil {
		t.Fatal("check affected terminals")
	}
	ctx, cancel := context.WithCancel(t.Context())
	_, done = start(ctx)
	cancel()
	if got := wait.Recv(t, done); got.err != context.Canceled || len(r.pending) != 0 {
		t.Fatalf("canceled check: %v, %d pending", got.err, len(r.pending))
	}
	_, done = start(t.Context())
	r.Disconnect("device", l)
	unknown := &pb.CheckTerminalBusyResponse{UnknownTerminalIds: []string{"b", "a", "idle"}}
	if got := wait.Recv(t, done); got.err != nil || !proto.Equal(got.msg, unknown) {
		t.Fatalf("disconnect: %v %v", got.msg, got.err)
	}
	if got, err := r.checkBusy(t.Context(), "owner", q); err != nil || !proto.Equal(got, unknown) {
		t.Fatalf("offline: %v %v", got, err)
	}
	if len(r.live) != 4 || len(r.closing) != 0 || len(r.pending) != 0 {
		t.Fatal("offline check scheduled a close or leaked a request")
	}
}

func TestTerminalDirectory(t *testing.T) {
	r, _, _ := fixture(t)
	l, read := attach(t, r, &pb.TerminalReport{ProcessId: "one"})
	q := &pb.CreateTerminalRequest{SessionId: "session", ClientRequestId: "key", Cols: 80, Rows: 24}
	for _, dir := range []string{".", "..", "a/../b", "/a/./b", "a//b", "//a", "dir/", "a\x00b", "\xff", strings.Repeat("a", 4097)} {
		q.Directory = dir
		_, _, err := r.open(t.Context(), "owner", q)
		if connect.CodeOf(err) != connect.CodeInvalidArgument || err.(*connect.Error).Message() != "FILES_INVALID_PATH" || len(r.pending) != 0 {
			t.Fatalf("invalid directory %.32q: %v", dir, err)
		}
	}
	q.Directory = "docs/sub dir"
	first, _, err := r.open(t.Context(), "owner", q)
	check(t, err)
	order := read().GetTerminalOpen()
	if order.GetCwd() != "/home" || order.GetDirectory() != q.Directory {
		t.Fatal(order)
	}
	q.Directory = "/another"
	pending, _, err := r.open(t.Context(), "owner", q)
	check(t, err)
	if pending != first {
		t.Fatal("retry did not share the pending start")
	}
	info := order.Record.Terminal
	result := &pb.TerminalResult{RequestId: info.TerminalId, Terminal: info}
	if !r.Receive(t.Context(), "device", l, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalResult{TerminalResult: result}}) {
		t.Fatal("start rejected")
	}
	_, live, err := r.open(t.Context(), "owner", q)
	check(t, err)
	if live.GetTerminalId() != info.TerminalId {
		t.Fatal("retry created another terminal")
	}
}

func TestDraftMove(t *testing.T) {
	r, p, st := fixture(t)
	st.session.Draft = true
	report := &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("shell")}}
	link, read := attach(t, r, report)
	if p.pop().GetOpened().GetTerminal().GetTerminalId() != "shell" {
		t.Fatal("draft terminal was not adopted")
	}
	release := r.LockAdmission()
	r.EndLocked("session", pb.TerminalClosed_REASON_SESSION_MOVED)
	release()
	if p.pop().GetClosed().GetReason() != pb.TerminalClosed_REASON_SESSION_MOVED || r.Has("session") {
		t.Fatal("moved terminal still live or wrong reason")
	}
	if !read().GetTerminalStop().GetClose().GetForce() {
		t.Fatal("missing force stop")
	}
	r.Disconnect("device", link)
	_, read = attach(t, r, report)
	if read().GetTerminalStop().GetClose().GetTerminalId() != "shell" || r.Has("session") {
		t.Fatal("old terminal adopted on reconnect")
	}
}

func TestLateDraftReportAfterPromotion(t *testing.T) {
	ctx := t.Context()
	db, err := sqlite.Open(ctx, sqlitetest.Path(t), sqlite.Options{})
	check(t, err)
	defer db.Close()
	clk := clock.New()
	now := func() int64 { return clk.Now().UnixMilli() }
	check(t, db.CreateUser(ctx, store.User{ID: "owner", Name: "User", CreatedAt: now()}))
	check(t, db.CreateIdentity(ctx, store.Identity{ID: "device", Kind: store.KindDevice, UserID: "owner", Name: "desk", MachineID: "desk", CreatedAt: now()}))
	_, err = db.CreateProject(ctx, store.Project{ID: "project", UserID: "owner", Name: "Project", CreatedAt: now(), UpdatedAt: now()})
	check(t, err)
	sess := store.Session{ID: "session", ProjectID: "project", UserID: "owner", DeviceID: "device", ClaudeSessionID: "cli", Draft: true, Model: "model", StartDirectory: "/first", CreatedAt: now()}
	_, err = db.CreateSession(ctx, sess, 1)
	check(t, err)
	r := New(db, clk)
	link, receive := attach(t, r, &pb.TerminalReport{ProcessId: "one"})
	open := func(key string) *pb.TerminalRecord {
		t.Helper()
		q := &pb.CreateTerminalRequest{SessionId: sess.ID, ClientRequestId: key, Cols: 80, Rows: 24}
		op, _, err := r.open(ctx, "owner", q)
		check(t, err)
		rec := receive().GetTerminalOpen().GetRecord()
		clk.Advance(time.Second)
		result := &pb.TerminalResult{RequestId: rec.Terminal.TerminalId, Terminal: rec.Terminal}
		if !r.Receive(ctx, "device", link, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalResult{TerminalResult: result}}) {
			t.Fatal("open rejected")
		}
		wait.Recv(t, op.done)
		check(t, op.err)
		openedAt := now()
		clk.Advance(time.Second)
		_, live, err := r.open(ctx, "owner", q)
		check(t, err)
		got, err := db.GetDraftSession(ctx, "owner", "project", now())
		check(t, err)
		if live.GetTerminalId() != rec.Terminal.TerminalId || got.LastActivityAt != openedAt {
			t.Fatalf("open or retry changed activity incorrectly: %v %d", live, got.LastActivityAt)
		}
		return rec
	}
	old := open("first")
	r.End(sess.ID, pb.TerminalClosed_REASON_SESSION_MOVED)
	if receive().GetTerminalStop().GetClose().GetTerminalId() != old.Terminal.TerminalId {
		t.Fatal("missing stop on move")
	}
	sess.StartDirectory = "/second"
	_, err = db.MoveDraftSession(ctx, sess, now())
	check(t, err)
	kept := open("second")
	r.Disconnect("device", link)

	// A fresh registry has lost the pending stop. Both shells come back
	// in one report after promotion, from the same device.
	restarted, p, _ := fixture(t)
	restarted.st = db
	sess.Draft, sess.ClientRequestID, sess.CreatedAt = false, "promote", now()
	_, err = db.PromoteDraftSession(ctx, sess)
	check(t, err)
	_, read := attach(t, restarted, &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{old, kept}})
	if read().GetTerminalStop().GetClose().GetTerminalId() != old.Terminal.TerminalId || p.pop().GetClosed().GetReason() != pb.TerminalClosed_REASON_SESSION_MOVED {
		t.Fatal("old location adopted")
	}
	if p.pop().GetOpened().GetTerminal().GetTerminalId() != kept.Terminal.TerminalId {
		t.Fatal("same location lost on promotion")
	}
}

func TestDraftExpiryWaitsForTerminalReport(t *testing.T) {
	r, _, st := fixture(t)
	st.session.Draft = true
	eligible := func(want bool) {
		t.Helper()
		release := r.LockAdmission()
		defer release()
		if got := r.CanExpireDraft("session", "device"); got != want {
			t.Fatalf("expiry eligibility = %v, want %v", got, want)
		}
	}
	eligible(false)
	a, _ := wiretest.Pipe(wiretest.Options{})
	link, err := wire.New(a, wire.DaemonControlSide, wire.Options{DisableHeartbeat: true})
	check(t, err)
	defer link.Close()
	r.Connect("owner", "device", 1, link, func() { t.Fatal("send failed") })
	eligible(false)
	if !r.Receive(t.Context(), "device", link, &pb.DaemonUplink{Payload: &pb.DaemonUplink_TerminalReport{TerminalReport: &pb.TerminalReport{ProcessId: "one"}}}) {
		t.Fatal("report rejected")
	}
	eligible(true)
	r.Disconnect("device", link)
	eligible(false)
	attach(t, r, &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("shell")}})
	eligible(false)
}

func TestTerminalReportedOnWrongDevice(t *testing.T) {
	for _, tc := range []struct {
		name   string
		draft  bool
		reason pb.TerminalClosed_Reason
	}{
		{"ordinary", false, pb.TerminalClosed_REASON_SESSION_DELETED},
		{"draft", true, pb.TerminalClosed_REASON_SESSION_MOVED},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, p, st := fixture(t)
			st.session.Draft = tc.draft
			report := &pb.TerminalReport{ProcessId: "one", Live: []*pb.TerminalRecord{record("shell")}}
			link, _ := attach(t, r, report)
			p.pop()
			r.Disconnect("device", link)
			p.pop()
			st.session.DeviceID = "different"
			_, read := attach(t, r, report)
			if read().GetTerminalStop().GetClose().GetTerminalId() != "shell" || r.Has("session") {
				t.Fatal("wrong device adopted")
			}
			if got := p.pop().GetClosed().GetReason(); got != tc.reason {
				t.Fatalf("closed with %v, want %v", got, tc.reason)
			}
		})
	}
}
