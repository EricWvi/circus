package sessions

import (
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// agentViewOf returns worker's view with agent installed and using provider.
func agentViewOf(worker string, agent store.AgentKind, provider string) agentView {
	installed := store.AgentStatus{Agent: agent, State: store.AgentInstalled, InstalledVersion: "1", TargetVersion: "1"}
	return agentView{agents: store.WorkerAgents{WorkerID: worker, Agents: []store.WorkerAgent{{
		WorkerID: worker, Agent: agent, Status: installed, Wished: true, Wanted: true, WantedVersion: "1",
		ProviderID: provider}}}}
}

// stickyService is a service with an attached connection (one free slot
// unless full) for each worker, whose Codex uses provider providers[i].
func stickyService(workers, providers []string, full map[string]bool) *Service {
	s := &Service{conns: map[string]*Conn{}, boots: map[string]bootRec{}, agents: map[string]agentView{},
		codexAttachment: map[string]uint64{}}
	for i, w := range workers {
		c := &Conn{id: "c-" + w, workerID: w, bootID: "b", userID: "u1", attached: true, seq: uint64(i + 1), max: 1}
		if full[w] {
			c.leases = 1
		}
		s.conns[c.id] = c
		s.boots[w] = bootRec{boot: "b"}
		s.codexAttachment[w] = c.seq
		s.agents[w] = agentViewOf(w, store.AgentCodex, providers[i])
	}
	return s
}

// TestCodexStickiness: a queued Codex session prefers its last (provider,
// worker) pair, then its last provider on any worker, then the usual
// ranking; both levels go while that provider is excluded or its tightest
// window is above 90%, and a full last worker gives way at once.
func TestCodexStickiness(t *testing.T) {
	workers := []string{"last", "same-provider", "better"}
	codex := func() store.Provider {
		p := store.Provider{Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey, WorkerIDs: workers}
		for _, w := range workers {
			p.WorkerModels = append(p.WorkerModels, store.WorkerModels{WorkerID: w, Models: []store.OfferedModel{{ModelID: "m"}}})
		}
		return p
	}
	sess := store.Session{UserID: "u1", Agent: store.AgentCodex, Model: "m",
		LastLeaseProviderID: "sticky", LastLeaseWorkerID: "last"}
	for _, tc := range []struct {
		name    string
		sticky  store.QuotaFacts
		offline string
		full    map[string]bool
		want    string
	}{
		{name: "the last pair", sticky: store.QuotaFacts{Scored: true, Score: 0.2, Tightest: 0.5}, want: "last"},
		{name: "the last worker full: its provider elsewhere", sticky: store.QuotaFacts{Scored: true, Score: 0.2, Tightest: 0.5},
			full: map[string]bool{"last": true}, want: "same-provider"},
		{name: "the last worker offline: its provider elsewhere", sticky: store.QuotaFacts{Scored: true, Score: 0.2, Tightest: 0.5},
			offline: "last", want: "same-provider"},
		{name: "above 90%: the ranking", sticky: store.QuotaFacts{Scored: true, Score: 0.05, Tightest: 0.95}, want: "better"},
		{name: "excluded: the ranking", sticky: store.QuotaFacts{Excluded: true, Tightest: 1}, want: "better"},
		{name: "at 90%: still sticky", sticky: store.QuotaFacts{Scored: true, Score: 0.1, Tightest: 0.9}, want: "last"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := stickyService(workers, []string{"sticky", "sticky", "other"}, tc.full)
			if tc.offline != "" {
				delete(s.conns, "c-"+tc.offline)
			}
			g := gate{providers: map[string]provFacts{
				"sticky": {provider: codex(), quota: tc.sticky},
				"other":  {provider: codex(), quota: store.QuotaFacts{Scored: true, Score: 0.9, Tightest: 0.1}},
			}}
			got := s.pick(sess, g, nil, 0)
			if got.conn == nil || got.conn.workerID != tc.want {
				t.Fatalf("picked %+v, want worker %s", got.conn, tc.want)
			}
		})
	}
}

// TestKeepaliveWorkerUsesTheCacheModel: the keepalive fork goes to a
// worker whose provider offers the cache's model, even when it does not
// offer the session's current model and another, newer connection does.
func TestKeepaliveWorkerUsesTheCacheModel(t *testing.T) {
	s := &Service{conns: map[string]*Conn{}, boots: map[string]bootRec{}, agents: map[string]agentView{}}
	p := store.Provider{ID: "p", Kind: store.ProviderKindClaudeCode, WorkerModels: []store.WorkerModels{
		{WorkerID: "cache", Models: []store.OfferedModel{{ModelID: "cached"}}},
		{WorkerID: "current", Models: []store.OfferedModel{{ModelID: "m"}}},
	}}
	for i, w := range []string{"cache", "current"} {
		c := &Conn{id: "c-" + w, workerID: w, bootID: "b", userID: "u1", attached: true, seq: uint64(i + 1), max: 1}
		s.conns[c.id] = c
		s.boots[w] = bootRec{boot: "b"}
		s.agents[w] = agentViewOf(w, store.AgentClaudeCode, p.ID)
	}
	sess := store.Session{UserID: "u1", Agent: store.AgentClaudeCode, Model: "m", Cache: store.SessionCache{Model: "cached", ProviderID: p.ID}}
	if c := s.keepaliveWorker(sess, gate{}, p, sess.Cache.Model); c == nil || c.workerID != "cache" {
		t.Fatalf("keepalive worker = %+v, want the one offering the cache's model", c)
	}
	sess.Cache.Model = "gone"
	if c := s.keepaliveWorker(sess, gate{}, p, sess.Cache.Model); c != nil {
		t.Fatalf("keepalive worker = %+v for a cache model nobody offers", c)
	}
}
