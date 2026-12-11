package sessions_test

import (
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestWorkerModelsScheduling(t *testing.T) {
	t.Run("either provider can run the ID", func(t *testing.T) {
		f := newFixture(t)
		p := f.provider(f.cfg.Secrets, "second", 0, 1)
		c0 := f.dial(0, "first")
		ev0 := f.attach(c0, 1)
		f.session("first", -1)
		f.input("first", "1", store.InputNormal)
		offerTo(t, ev0, "first")
		acquire(t, c0, "first")
		if got := f.lease("first").ProviderID; got != baseProvider {
			t.Fatalf("provider for first lease = %q", got)
		}

		c1 := f.dial(1, "second")
		ev1 := f.attach(c1, 1)
		f.session("second", -1)
		f.input("second", "1", store.InputNormal)
		offerTo(t, ev1, "second")
		acquire(t, c1, "second")
		if got := f.lease("second").ProviderID; got != p.ID {
			t.Fatalf("provider for second lease = %q", got)
		}
	})

	t.Run("a worker needs its own report", func(t *testing.T) {
		f := newFixture(t)
		p := f.storeProvider(f.cfg.Secrets, "shared", 0)
		f.use(p.ID, 0, 1)
		f.workerModels(p, 0, "m")
		c0, c1 := f.dial(0, "reported"), f.dial(1, "unreported")
		ev0, ev1 := f.attach(c0, 2), f.attach(c1, 2)
		f.session("unpinned", -1)
		f.input("unpinned", "1", store.InputNormal)
		offerTo(t, ev0, "unpinned")
		acquire(t, c0, "unpinned")
		noOffer(t, ev1)

		f.session("pinned", 1)
		f.input("pinned", "1", store.InputNormal)
		f.waitReason("pinned", pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
		noOffer(t, ev1)
		sendModels(t, c1, p, []*pb.OfferedModel{{ModelId: "m"}})
		offerTo(t, ev1, "pinned")
		acquire(t, c1, "pinned")
	})
}

func TestProviderConfigurationHidesPriorReports(t *testing.T) {
	f := newFixture(t)
	p := f.provider(f.cfg.Secrets, "changing", 0, 0)
	c := f.dial(0, "worker")
	ev := f.attach(c, 2)
	first, err := ev.NextEvent(wait.Ctx(t))
	must(t, err)
	if first.GetAgentsWanted() == nil {
		t.Fatalf("first Attach event = %v", first)
	}
	wanted := func(provider store.Provider, version string) {
		t.Helper()
		for {
			e, err := ev.NextEvent(wait.Ctx(t))
			must(t, err)
			for _, entry := range e.GetProvidersWanted().GetProviders() {
				if entry.GetProviderId() == provider.ID && entry.GetProviderUpdatedAtUnixMs() == provider.UpdatedAt {
					if entry.GetKind() != pb.Provider_KIND_CLAUDE_CODE || entry.GetReportedAgentVersion() != version {
						t.Fatalf("provider wanted = %v, expected Claude Code with reported version %q", entry, version)
					}
					return
				}
			}
		}
	}
	wanted(p, "fixture")
	current := p
	current.Name = "Changed"
	current = f.update(current)
	wanted(current, "")
	if env := workerLaunchEnv(t, c, current.ID).GetLaunchEnv(); env.GetProviderUpdatedAtUnixMs() != current.UpdatedAt {
		t.Fatalf("launch env version = %d, want %d", env.GetProviderUpdatedAtUnixMs(), current.UpdatedAt)
	}
	f.session("session", -1)
	f.input("session", "1", store.InputNormal)
	f.waitReason("session", pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	sendModels(t, c, p, []*pb.OfferedModel{{ModelId: "m"}})
	noOffer(t, ev)

	sendModels(t, c, current, []*pb.OfferedModel{{ModelId: "m"}})
	offerSeen, wantSeen := false, false
	for !offerSeen || !wantSeen {
		e, err := ev.NextEvent(wait.Ctx(t))
		must(t, err)
		offerSeen = offerSeen || e.GetOffer().GetSessionId() == "session"
		for _, entry := range e.GetProvidersWanted().GetProviders() {
			wantSeen = wantSeen || entry.GetProviderId() == current.ID && entry.GetProviderUpdatedAtUnixMs() == current.UpdatedAt &&
				entry.GetReportedAgentVersion() == "1"
		}
	}
	acquire(t, c, "session")
}

func TestCacheProviderAffinity(t *testing.T) {
	for _, tc := range []struct {
		name    string
		full    bool
		expired bool
		local   bool
		want    int
	}{
		{name: "valid cache prefers busier provider"},
		{name: "unpinned local session keeps cache affinity", local: true},
		{name: "full affinity provider falls back without reclaim", full: true, want: 1},
		{name: "expired cache uses least loaded provider", expired: true, want: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			first, second := 0, 1
			if tc.local {
				first, second = f.localWorker("first"), f.localWorker("second")
			}
			capacity := 2
			if tc.full {
				capacity = 1
			}
			p := f.provider(f.cfg.Secrets, "affinity", capacity, first)
			other := f.provider(f.cfg.Secrets, "other", 0, second)
			c0 := f.dial(first, "affinity")
			ev0 := f.attach(c0, 2)
			// Leave an idle lease that gives the affinity worker more load
			// and is eligible for reclaim if the provider runs out of room.
			f.heldIdle(c0, ev0, "idle")
			c1 := f.dial(second, "other")
			clients := []*wc.Client{c0, c1}
			events := []wc.Events{ev0, f.attach(c1, 2)}

			if tc.local {
				f.localSession("cached", -1)
			} else {
				f.session("cached", -1)
			}
			expires := ms(f) + 60_000
			if tc.expired {
				expires = ms(f)
			}
			must(t, f.st.SaveSessionCache(t.Context(), "cached", false, store.SessionCache{ProviderID: p.ID, ExpiresAt: expires}))
			f.input("cached", "1", store.InputNormal)
			offerTo(t, events[tc.want], "cached")
			acquire(t, clients[tc.want], "cached")
			if got, want := f.lease("cached").ProviderID, []string{p.ID, other.ID}[tc.want]; got != want {
				t.Fatalf("leased with %q, want %q", got, want)
			}
			if tc.full {
				f.noReleaseIdle(clients[0], events[0])
			}
		})
	}
}

func TestCacheProviderAffinityChoosesLeastLoadedWorker(t *testing.T) {
	f := newFixture(t)
	p := f.provider(f.cfg.Secrets, "affinity", 0, 0, 1)
	extra := f.localWorker("other")
	f.provider(f.cfg.Secrets, "other", 0, extra)

	c1 := f.dial(1, "less-loaded")
	ev1 := f.attach(c1, 3)
	f.heldIdle(c1, ev1, "load-1")

	c0 := f.dial(0, "more-loaded")
	ev0 := f.attach(c0, 3)
	for _, id := range []string{"load-2", "load-3"} {
		f.session(id, 0)
		f.input(id, "1", store.InputNormal)
		offerTo(t, ev0, id)
		acquire(t, c0, id)
	}
	f.attach(f.dial(extra, "no-load"), 3)

	f.session("cached", -1)
	must(t, f.st.SaveSessionCache(t.Context(), "cached", false, store.SessionCache{
		ProviderID: p.ID, ExpiresAt: ms(f) + 60_000,
	}))
	f.input("cached", "1", store.InputNormal)
	offerTo(t, ev1, "cached")
	acquire(t, c1, "cached")
	if lease := f.lease("cached"); lease.ProviderID != p.ID || lease.WorkerID != f.workers[1].Identity.ID {
		t.Fatalf("cached session lease = %+v, want worker %s with %s", lease, f.workers[1].Identity.ID, p.ID)
	}
}
