package sessions

import (
	"slices"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// TestQueueReason: a queued session's reason is WORKER_OFFLINE without a
// live connection that may run it, else that of the online worker that got
// furthest through the checks, in the order AGENT_NOT_INSTALLED,
// NO_PROVIDER, MODEL_UNAVAILABLE, PROVIDER_SECRETS_UNREADABLE,
// PROVIDER_FULL; UNSPECIFIED when one could run it. PROVIDER_FULL names
// the full providers of the workers that stopped there.
func TestQueueReason(t *testing.T) {
	offers := store.Provider{Kind: store.ProviderKindClaudeCode}
	for _, worker := range []string{"w1", "w2", "w3", "w4"} {
		offers.WorkerModels = append(offers.WorkerModels, store.WorkerModels{WorkerID: worker, Models: []store.OfferedModel{{ModelID: "m"}}})
	}
	others := store.Provider{Kind: store.ProviderKindClaudeCode}
	g := gate{providers: map[string]provFacts{
		"ok":         {provider: offers},
		"other":      {provider: others},
		"unreadable": {provider: offers, unreadable: true},
		// Neither offers the model nor opens: the model is checked first.
		"unreadable-other": {provider: others, unreadable: true},
		"quota":            {provider: offers, full: true, quota: store.QuotaFacts{Excluded: true, ResetsAt: 100}},
		"full":             {provider: offers, full: true},
		"full2":            {provider: offers, full: true},
		"refused":          {provider: offers},
	}}
	// worker → its agent view: "" no agent, "none" no provider, else the
	// provider id.
	type worker struct{ id, provider string }
	const (
		offline     = circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE
		noAgent     = circusv1.QueueReason_QUEUE_REASON_AGENT_NOT_INSTALLED
		noProvider  = circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER
		noModel     = circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE
		unreadable  = circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE
		quota       = circusv1.QueueReason_QUEUE_REASON_QUOTA_EXHAUSTED
		full        = circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL
		runnable    = circusv1.QueueReason_QUEUE_REASON_UNSPECIFIED
		noneChosen  = "none"
		notInstalls = ""
	)
	cases := []struct {
		name     string
		workers  []worker
		pin      string
		want     circusv1.QueueReason
		wantFull []string
	}{
		{"no worker online", nil, "", offline, nil},
		{"agent missing", []worker{{"w1", notInstalls}}, "", noAgent, nil},
		{"no provider", []worker{{"w1", notInstalls}, {"w2", noneChosen}}, "", noProvider, nil},
		{"a provider the session cannot use is as none", []worker{{"w1", "deleted"}}, "", noProvider, nil},
		{"model unavailable", []worker{{"w1", noneChosen}, {"w2", "other"}}, "", noModel, nil},
		{"unreadable", []worker{{"w1", "other"}, {"w2", "unreadable"}}, "", unreadable, nil},
		{"a model not offered comes before unreadable secrets", []worker{{"w1", "unreadable-other"}}, "", noModel, nil},
		{"a standing refusal is the worker's reason", []worker{{"w1", "refused"}}, "", noModel, nil},
		{"a refusal of another worker is not", []worker{{"w1", "refused"}, {"w2", "ok"}}, "", runnable, nil},
		{"quota precedes capacity on the worker", []worker{{"w1", "unreadable"}, {"w2", "quota"}}, "", quota, nil},
		{"a provider with quota can wait for capacity", []worker{{"w1", "quota"}, {"w2", "full"}}, "", full, []string{"full"}},
		{"full", []worker{{"w1", "unreadable"}, {"w2", "full2"}, {"w3", "full"}, {"w4", "full"}}, "", full, []string{"full", "full2"}},
		{"runnable", []worker{{"w1", "full"}, {"w2", "ok"}}, "", runnable, nil},
		{"pinned to a worker without a provider", []worker{{"w1", noneChosen}, {"w2", "ok"}}, "w1", noProvider, nil},
		{"pinned to an offline worker", []worker{{"w2", "ok"}}, "w1", offline, nil},
	}
	for _, tc := range cases {
		s := &Service{conns: map[string]*Conn{}, boots: map[string]bootRec{}, agents: map[string]agentView{}}
		for _, w := range tc.workers {
			s.conns["c-"+w.id] = &Conn{id: "c-" + w.id, workerID: w.id, bootID: "b", userID: "u1", attached: true}
			s.boots[w.id] = bootRec{boot: "b"}
			switch w.provider {
			case notInstalls:
			case noneChosen:
				s.agents[w.id] = installedView(w.id, "")
			default:
				s.agents[w.id] = installedView(w.id, w.provider)
			}
		}
		sess := store.Session{UserID: "u1", Model: "m", Agent: store.AgentClaudeCode, PinnedWorkerID: tc.pin}
		e := &entry{refused: []refusal{{worker: "w1", agentRev: s.agents["w1"].agents.Rev, model: modelHash("m"),
			reason: circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE}}}
		if s.agents["w1"].agents.Agents == nil || s.agentProvider("w1", store.AgentClaudeCode) != "refused" {
			e = nil
		}
		picked := s.pick(sess, g, e, 0, false)
		got, gotFull := picked.reason, picked.full
		if got != tc.want || !slices.Equal(gotFull, tc.wantFull) {
			t.Errorf("%s: queueReason = %v %v, want %v %v", tc.name, got, gotFull, tc.want, tc.wantFull)
		}
	}
}

// TestRefusalStands: a worker's refusal stands while the provider epoch,
// the worker's agents revision and the session's model stand still, and
// goes when any of them moves.
func TestRefusalStands(t *testing.T) {
	const model = circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE
	for _, tc := range []struct {
		name  string
		move  func(s *Service, sess *store.Session)
		stand bool
	}{
		{"nothing moved", func(*Service, *store.Session) {}, true},
		{"provider epoch", func(s *Service, _ *store.Session) { s.provEpoch++ }, false},
		{"agents revision", func(s *Service, _ *store.Session) {
			v := s.agents["w1"]
			v.agents.Rev++
			s.agents["w1"] = v
		}, false},
		{"session model", func(_ *Service, sess *store.Session) { sess.Model = "m2" }, false},
	} {
		c := &Conn{id: "c1", workerID: "w1", bootID: "b", userID: "u1", attached: true}
		s := &Service{conns: map[string]*Conn{"c1": c}, boots: map[string]bootRec{"w1": {boot: "b"}},
			agents: map[string]agentView{"w1": installedView("w1", "p")}}
		sess := store.Session{Model: "m"}
		e := &entry{}
		s.refuse(e, "w1", "m", s.provEpoch, s.agents["w1"].agents.Rev, model)
		tc.move(s, &sess)
		if got := s.refusal(e, "w1", sess); (got == model) != tc.stand {
			t.Errorf("%s: refusal = %v, want standing %v", tc.name, got, tc.stand)
		}
		if !tc.stand && len(e.refused) != 0 {
			t.Errorf("%s: a refusal that no longer stands is kept", tc.name)
		}
	}
	// A new refusal replaces the worker's own and drops those of workers
	// without a live connection.
	c := &Conn{id: "c1", workerID: "w1", bootID: "b", userID: "u1", attached: true}
	s := &Service{conns: map[string]*Conn{"c1": c}, boots: map[string]bootRec{"w1": {boot: "b"}}, agents: map[string]agentView{}}
	e := &entry{refused: []refusal{{worker: "gone"}, {worker: "w1"}}}
	s.refuse(e, "w1", "m1", 0, 0, model)
	if len(e.refused) != 1 || e.refused[0].worker != "w1" || e.refused[0].model != modelHash("m1") {
		t.Fatalf("refusals %+v", e.refused)
	}
}

// TestProviderFactsDecryptOncePerVersion: a provider's secrets are
// decrypted once per version, however many evaluations read it, again
// after it changes, and the cache forgets providers the user no longer
// has.
func TestProviderFactsDecryptOncePerVersion(t *testing.T) {
	decrypted := map[string]int{}
	s := &Service{provCache: map[string]provRead{}, readableHook: func(p store.Provider) bool {
		decrypted[p.ID]++
		return p.ID != "locked"
	}}
	ps := []store.Provider{{ID: "a", UpdatedAt: 1, WorkerModels: []store.WorkerModels{{WorkerID: "w", Models: []store.OfferedModel{{ModelID: "o"}}}}}, {ID: "locked", UpdatedAt: 1}}
	for range 100 {
		f := s.providerFacts("u1", ps)
		if f["locked"].unreadable != true || f["a"].unreadable || !f["a"].provider.OffersOn("w", "o", "") {
			t.Fatalf("facts %+v", f)
		}
	}
	if decrypted["a"] != 1 || decrypted["locked"] != 1 {
		t.Fatalf("decrypted %v, want each once", decrypted)
	}
	ps[0].WorkerModels[0].Models = []store.OfferedModel{{ModelID: "o2"}}
	if f := s.providerFacts("u1", ps); !f["a"].provider.OffersOn("w", "o2", "") || decrypted["a"] != 1 {
		t.Fatalf("after a report: facts %+v, decrypted %v", f, decrypted)
	}
	ps[0].UpdatedAt = 2
	ps[0].WorkerModels = nil
	if f := s.providerFacts("u1", ps); f["a"].provider.OffersOn("w", "o2", "") || decrypted["a"] != 2 || decrypted["locked"] != 1 {
		t.Fatalf("after a change: facts %+v, decrypted %v", f, decrypted)
	}
	s.providerFacts("u1", ps[:1])
	if _, ok := s.provCache["locked"]; ok {
		t.Fatal("a deleted provider stays cached")
	}
}

// TestRefusalGivesWayToLeases fills the table with a lease and an entry
// kept only by its refusal. The existing lease stays when a new one needs
// its own entry.
func TestRefusalGivesWayToLeases(t *testing.T) {
	held := &entry{holder: holder{epoch: 1}}
	s := &Service{maxTracked: 2, entries: map[string]*entry{
		"held":    held,
		"refused": {refused: []refusal{{worker: "w1", reason: circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE}}},
	}}
	if s.track("new", "user") == nil {
		t.Fatal("a refusal-only entry prevented tracking the new lease")
	}
	if s.entries["held"] != held || s.entries["refused"] != nil {
		t.Fatal("expected the refusal-only entry to give way")
	}
}
