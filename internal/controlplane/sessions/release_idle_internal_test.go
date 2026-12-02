package sessions

import (
	"context"
	"fmt"
	"slices"
	"testing"

	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
)

// releaseCase builds a service with worker w1's current boot b1, an
// attached connection c1 of it and session s's entry holding the lease at
// epoch 3 under provider p, bound to c1; mutate changes it before a check.
func releaseCase(mutate func(s *Service, e *entry, c *Conn)) (*Service, *entry, *Conn, store.IdleLease) {
	c := &Conn{id: "c1", workerID: "w1", bootID: "b1", attached: true}
	e := &entry{user: "u1", holder: holder{conn: "c1", worker: "w1", boot: "b1", epoch: 3, provider: "p"}, bound: c}
	s := &Service{clk: clock.New(), reclaims: make(map[string]struct{}), entries: map[string]*entry{"s": e}, conns: map[string]*Conn{"c1": c}, boots: map[string]bootRec{"w1": {boot: "b1"}}}
	l := store.IdleLease{Lease: store.Lease{SessionID: "s", Epoch: 3, WorkerID: "w1", BootID: "b1", ConnID: "c1", ProviderID: "p", ExpiresAt: 2_000_000}}
	if mutate != nil {
		mutate(s, e, c)
	}
	return s, e, c, l
}

// TestAskable: a lease the store found idle gets a ReleaseIdle only while
// the entry still names it and it is bound to a live, attached connection
// of the current boot, delivered, unreserved, without pending reasons and
// without a request outstanding; the same checks, where they apply, hold
// when the request is about to be sent.
func TestAskable(t *testing.T) {
	const now = 1_000_000
	cases := []struct {
		name   string
		mutate func(s *Service, e *entry, c *Conn)
		ok     bool
	}{
		{"eligible", nil, true},
		{"another epoch", func(_ *Service, e *entry, _ *Conn) { e.holder.epoch = 4 }, false},
		{"another worker", func(_ *Service, e *entry, _ *Conn) { e.holder.worker = "w2" }, false},
		{"another boot", func(_ *Service, e *entry, _ *Conn) { e.holder.boot = "b0" }, false},
		{"another provider", func(_ *Service, e *entry, _ *Conn) { e.holder.provider = "q" }, false},
		{"unbound", func(_ *Service, e *entry, _ *Conn) { e.bound = nil }, false},
		{"bound elsewhere", func(_ *Service, _ *entry, c *Conn) { c.id = "c2" }, false},
		{"closed", func(_ *Service, _ *entry, c *Conn) { c.closed = true }, false},
		{"not attached", func(_ *Service, _ *entry, c *Conn) { c.attached = false }, false},
		{"stale boot", func(s *Service, _ *entry, _ *Conn) { s.boots["w1"] = bootRec{boot: "b2"} }, false},
		{"reason pending", func(_ *Service, e *entry, _ *Conn) { e.reasons = reasonJob }, false},
		{"reply not delivered", func(_ *Service, e *entry, _ *Conn) { e.pending = true }, false},
		{"reply abandoned", func(_ *Service, e *entry, _ *Conn) { e.abandoned = true }, false},
		{"reserved", func(_ *Service, e *entry, _ *Conn) { e.reserved = 1 }, false},
		{"asked", func(_ *Service, e *entry, _ *Conn) { e.askedAt = now - 1 }, false},
		{"asked long ago", func(_ *Service, e *entry, _ *Conn) { e.askedAt = now - ReleaseIdleTimeout.Milliseconds() }, true},
	}
	for _, tc := range cases {
		s, e, _, l := releaseCase(tc.mutate)
		if got := s.askable(e, l, now); got != tc.ok {
			t.Errorf("%s: askable = %v, want %v", tc.name, got, tc.ok)
		}
	}

	// At send time: the request goes out only for the bound connection,
	// the same epoch, a delivered reply and no pending reason.
	send := []struct {
		name   string
		mutate func(s *Service, e *entry, c *Conn)
		epoch  int64
		ok     bool
	}{
		{"eligible", nil, 3, true},
		{"older epoch", nil, 2, false},
		{"reason raised meanwhile", func(_ *Service, e *entry, _ *Conn) { e.reasons = reasonInput }, 3, false},
		{"reply not delivered", func(_ *Service, e *entry, _ *Conn) { e.pending = true }, 3, false},
		{"reply abandoned", func(_ *Service, e *entry, _ *Conn) { e.abandoned = true }, 3, false},
		{"rebound", func(_ *Service, e *entry, _ *Conn) { e.bound = &Conn{id: "c2"} }, 3, false},
	}
	for _, tc := range send {
		s, e, c, _ := releaseCase(tc.mutate)
		e.askedAt = s.nowMs()
		events := s.hintEvents(c, "s", &hint{release: tc.epoch})
		got := len(events) == 1 && events[0].GetReleaseIdle().GetEpoch() == uint64(tc.epoch) && events[0].GetReleaseIdle().GetSessionId() == "s"
		if got != tc.ok || (!tc.ok && len(events) != 0) {
			t.Errorf("%s: events %v, want a request: %v", tc.name, events, tc.ok)
		}
	}
}

// TestProviderForWaiter: a waiting session counts as demand for provider p only
// while a live, attached connection of its user and of its worker's
// current boot may run it (pin and local mode honoured, the session's
// agent installed and wanted there) and that worker's provider for the
// agent is p.
func TestProviderForWaiter(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(s *Service, e *entry, c *Conn)
		p      string
		ok     bool
	}{
		{"runnable", nil, "p", true},
		{"the worker uses another provider", nil, "q", false},
		{"the worker chose none", func(s *Service, _ *entry, _ *Conn) { s.agents["w1"].agents.Agents[0].ProviderID = "" }, "p", false},
		{"not attached", func(_ *Service, _ *entry, c *Conn) { c.attached = false }, "p", false},
		{"closed", func(_ *Service, _ *entry, c *Conn) { c.closed = true }, "p", false},
		{"stale boot", func(s *Service, _ *entry, _ *Conn) { s.boots["w1"] = bootRec{boot: "b2"} }, "p", false},
		{"another user", func(_ *Service, e *entry, _ *Conn) { e.user = "u2" }, "p", false},
		{"pinned elsewhere", func(_ *Service, e *entry, _ *Conn) { e.pin = "w2" }, "p", false},
		{"pinned here", func(_ *Service, e *entry, _ *Conn) { e.pin = "w1" }, "p", true},
		{"local-only connection, session not local", func(_ *Service, _ *entry, c *Conn) { c.localOnly = true }, "p", false},
		{"agent not installed", func(s *Service, _ *entry, _ *Conn) { s.agents["w1"] = agentView{} }, "p", false},
		{"agent not wanted", func(s *Service, _ *entry, _ *Conn) { s.agents["w1"].agents.Agents[0].Wanted = false }, "p", false},
	}
	for _, tc := range cases {
		c := &Conn{id: "c1", workerID: "w1", bootID: "b1", userID: "u1", attached: true}
		s := &Service{conns: map[string]*Conn{"c1": c}, boots: map[string]bootRec{"w1": {boot: "b1"}},
			agents: map[string]agentView{"w1": installedView("w1", "p")}}
		e := &entry{user: "u1", agent: store.AgentClaudeCode}
		if tc.mutate != nil {
			tc.mutate(s, e, c)
		}
		if got := s.providerForWaiter(e, c) == tc.p; got != tc.ok {
			t.Errorf("%s: runnable = %v, want %v", tc.name, got, tc.ok)
		}
	}
}

// installedView is worker's view with Claude Code installed, wanted and
// using provider.
func installedView(worker, provider string) agentView {
	installed := store.AgentStatus{Agent: store.AgentClaudeCode, State: store.AgentInstalled, InstalledVersion: "1", TargetVersion: "1"}
	return agentView{agents: store.WorkerAgents{WorkerID: worker, Agents: []store.WorkerAgent{{
		WorkerID: worker, Agent: store.AgentClaudeCode, Status: installed, Wished: true, Wanted: true, WantedVersion: "1",
		ProviderID: provider}}}}
}

// TestDetachVoidsRequests: when a connection's hint stream ends, the
// ReleaseIdle requests queued for its leases no longer count.
func TestDetachVoidsRequests(t *testing.T) {
	s, e, c, _ := releaseCase(func(_ *Service, e *entry, _ *Conn) { e.askedAt = 1 })
	other := &entry{holder: holder{epoch: 1}, bound: &Conn{id: "c2"}, askedAt: 1}
	s.entries["o"] = other
	c.s = s
	c.detach()
	if e.askedAt != 0 || other.askedAt != 1 {
		t.Fatalf("after detach: asked %d, other connection's %d", e.askedAt, other.askedAt)
	}
}

type idleLeasePages struct {
	store.Store
	ids   []string
	calls int
}

func (p *idleLeasePages) ListUserIdleLeases(_ context.Context, _ string, _ int64, after *store.SessionCursor, _ int) ([]store.IdleLease, error) {
	if p.calls > 0 {
		want := store.SessionCursor{LastActivityAt: int64(p.calls), ID: p.ids[p.calls-1]}
		if after == nil || *after != want {
			return nil, fmt.Errorf("idle lease cursor %v, want %v", after, want)
		}
	}
	if p.calls == len(p.ids) {
		return nil, nil
	}
	id := p.ids[p.calls]
	p.calls++
	return []store.IdleLease{{Lease: store.Lease{SessionID: id}, LastActivityAt: int64(p.calls)}}, nil
}

func TestIdleLeaseScanBoundsAndDeduplicatesPages(t *testing.T) {
	pages := &idleLeasePages{ids: []string{"a", "a", "b", "b", "c", "d"}}
	s := &Service{cfg: Config{Store: pages}, clk: clock.New(), idlePage: 1}
	got, err := s.readIdleLeases(t.Context(), "user")
	if err != nil {
		t.Fatal(err)
	}
	// The same lease can move past the cursor when its activity increases
	// between queries. Only the first occurrence is kept.
	var ids []string
	for _, l := range got {
		ids = append(ids, l.SessionID)
	}
	if !slices.Equal(ids, []string{"a", "b", "c"}) {
		t.Errorf("idle leases %v, want [a b c]", ids)
	}
	if pages.calls != 5 {
		t.Errorf("read %d pages, want 5", pages.calls)
	}
}
