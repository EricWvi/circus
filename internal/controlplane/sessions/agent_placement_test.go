package sessions_test

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestAgentPlacementUsesDeviceAndCodexBinding(t *testing.T) {
	f := newFixture(t)
	far := f.workers[0].Identity.ID
	nearIndex := f.localWorker("near")
	near := f.workers[nearIndex].Identity.ID
	farLink := f.dial(0, "far")
	farEvents := f.attachWith(farLink, codexAttach())
	codexDiscovery(t, farEvents)
	chat := f.codexProvider("chat", far)
	api := f.codexProvider("api", "")
	f.useCodex(far, chat.ID)
	f.useCodex(near, api.ID)
	nearLink := f.dial(nearIndex, "near")
	f.attachWith(nearLink, codexAttach())
	sendModels(t, nearLink, api, codexModels("low"))
	report := &pb.CodexProviderReport{
		ProviderId: chat.ID, ProviderUpdatedAtUnixMs: chat.UpdatedAt,
		Account: &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN},
		Usage: &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{{
			Name: "five_hour", CodexLimitId: "codex", Utilization: 0.2, ResetsAtUnixMs: ms(f) + 3600_000,
		}}},
	}
	codexReport(t, farLink, report)
	sendModels(t, farLink, chat, codexModels("ultra"))
	wait.For(t, func() bool {
		return f.stored(chat.ID).OffersOn(far, codexTestModel, "ultra") && f.stored(api.ID).OffersOn(near, codexTestModel, "low")
	})

	ctx := t.Context()
	for _, tc := range []struct {
		name, worker, provider, effort string
		local                          bool
	}{
		{name: "chatgpt-far", worker: far, provider: chat.ID, effort: "ultra"},
		{name: "local uses the device machine", worker: near, provider: api.ID, effort: "low", local: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
			must(t, err)
			models := []sessions.AgentModel{{Kind: store.AgentCodex, Model: codexTestModel, Effort: tc.effort}}
			got, err := f.svc.PreviewSessionPlacements(ctx, f.st, f.user.ID, f.device.ID, ps, models, ms(f))
			must(t, err)
			if len(got) != 1 || got[0].WorkerID != tc.worker || got[0].ProviderID != tc.provider || got[0].Local != tc.local {
				t.Fatalf("placement = %+v, want worker %s on %s with local %t", got, tc.worker, tc.provider, tc.local)
			}
		})
	}
}

func TestAgentPlacementPreviewIgnoresCapacityWithoutSideEffects(t *testing.T) {
	f := newFixture(t)
	preferred := f.provider(f.cfg.Secrets, "subscription", 1, 0)
	f.provider(f.cfg.Secrets, "api", 0, 1)
	c0 := f.dial(0, "full")
	ev0 := f.attach(c0, 1)
	f.heldIdle(c0, ev0, "held")
	c1 := f.dial(1, "available")
	ev1 := f.attach(c1, 1)
	f.putUsage(preferred.ID, store.UsageWindow{Name: "five_hour", Utilization: 0.2, ResetsAt: ms(f) + 3600_000})
	f.session("waiting", -1)
	f.setModel("waiting", "unavailable")
	f.waitReason("waiting", pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	f.settle()
	prior := f.lease("held")
	announced := len(f.bus.live())

	ctx := t.Context()
	ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
	must(t, err)
	got, err := f.svc.PreviewSessionPlacements(ctx, f.st, f.user.ID, f.device.ID, ps, []sessions.AgentModel{{Kind: store.AgentClaudeCode, Model: "m"}}, ms(f))
	must(t, err)
	if len(got) != 1 || got[0].ProviderID != preferred.ID || got[0].WorkerID != f.workers[0].Identity.ID {
		t.Fatalf("preview lost the best provider when full: %+v", got)
	}
	for _, ev := range []wc.Events{ev0, ev1} {
		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		for {
			hint, err := ev.Next(ctx)
			if err != nil {
				break
			}
			if hint.GetReleaseIdle() != nil || hint.GetOffer() != nil {
				t.Errorf("preview dispatched a hint: %v", hint)
			}
		}
		cancel()
	}
	if f.reason("waiting") != pb.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE ||
		len(f.bus.live()) != announced || f.lease("held") != prior {
		t.Fatal("preview changed a queue reason, announced an event or changed a lease")
	}
}

func TestSessionPlacementAcrossQuotaStates(t *testing.T) {
	f := newFixture(t)
	far := f.provider(f.cfg.Secrets, "remote", 0, 0)
	nearIndex, secondIndex := f.localWorker("local"), f.localWorker("local-second")
	near := f.provider(f.cfg.Secrets, "local", 0, nearIndex)
	second := f.provider(f.cfg.Secrets, "local-second", 0, secondIndex)
	f.attach(f.dial(0, "far"), 1)
	f.attach(f.dial(nearIndex, "near"), 1)
	f.attach(f.dial(secondIndex, "second"), 1)
	ctx := t.Context()
	models := []sessions.AgentModel{{Kind: store.AgentClaudeCode, Model: "m"}}
	remote := sessions.SessionPlacement{ProviderID: far.ID, WorkerID: f.workers[0].Identity.ID}
	local := sessions.SessionPlacement{ProviderID: near.ID, WorkerID: f.workers[nearIndex].Identity.ID, Local: true}
	otherLocal := sessions.SessionPlacement{ProviderID: second.ID, WorkerID: f.workers[secondIndex].Identity.ID, Local: true}
	window := func(use float64, reset time.Duration) store.UsageWindow {
		return store.UsageWindow{Name: "five_hour", Utilization: use, ResetsAt: ms(f) + reset.Milliseconds()}
	}

	for _, tc := range []struct {
		name              string
		near, second, far store.UsageWindow
		want              sessions.SessionPlacement
	}{
		{
			name: "healthy local wins over better remote",
			near: window(0.8, time.Hour), second: window(0.85, time.Hour), far: window(0.1, time.Hour),
			want: local,
		},
		{
			name: "healthy local wins over better unhealthy local",
			near: window(0.85, time.Hour), second: window(0.75, 5*time.Hour), far: window(0.1, time.Hour),
			want: otherLocal,
		},
		{
			name: "free choice chooses remote",
			near: window(0.85, time.Hour), second: window(0.85, 5*time.Hour), far: window(0.1, time.Hour),
			want: remote,
		},
		{
			name: "free choice chooses local",
			near: window(0.85, time.Hour), second: window(0.9, time.Hour), far: window(0.95, time.Hour),
			want: local,
		},
		{
			name: "near reset ignored for local health",
			near: window(0.85, 20*time.Minute), second: window(0.9, time.Hour), far: window(0.1, time.Hour),
			want: local,
		},
		{
			name: "hard exclusion still applies to near resets",
			near: window(1, 20*time.Minute), second: window(1, time.Hour), far: window(0.1, time.Hour),
			want: remote,
		},
		{
			name: "all excluded with connected local workers",
			near: window(1, time.Hour), second: window(1, time.Hour), far: window(1, 20*time.Minute),
			want: sessions.SessionPlacement{ProviderID: far.ID, ResetsAt: ms(f) + (20 * time.Minute).Milliseconds(), Local: true},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.putUsage(near.ID, tc.near)
			f.putUsage(second.ID, tc.second)
			f.putUsage(far.ID, tc.far)
			ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
			must(t, err)
			got, err := f.svc.PreviewSessionPlacements(ctx, f.st, f.user.ID, f.device.ID, ps, models, ms(f))
			must(t, err)
			if len(got) != 1 || got[0] != tc.want {
				t.Fatalf("placement = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestSessionPlacementOfflineWorkerAndDevice(t *testing.T) {
	var deviceOnline atomic.Bool
	deviceOnline.Store(true)
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.DeviceAttached = func(string) bool { return deviceOnline.Load() }
	})
	far := f.provider(f.cfg.Secrets, "remote", 0, 0)
	index := f.localWorker("local")
	near := f.provider(f.cfg.Secrets, "local", 0, index)
	f.attach(f.dial(0, "remote"), 1)
	at := ms(f) + time.Hour.Milliseconds()
	f.putUsage(far.ID, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: at})
	ctx := t.Context()
	models := []sessions.AgentModel{{Kind: store.AgentClaudeCode, Model: "m"}}
	check := func(want sessions.SessionPlacement) {
		t.Helper()
		ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
		must(t, err)
		got, err := f.svc.PreviewSessionPlacements(ctx, f.st, f.user.ID, f.device.ID, ps, models, ms(f))
		must(t, err)
		if len(got) != 1 || got[0] != want {
			t.Fatalf("placement = %+v, want %+v", got, want)
		}
	}
	check(sessions.SessionPlacement{ProviderID: far.ID, ResetsAt: at})

	// When the device is unavailable, only connected local workers are usable.
	f.putUsage(far.ID, store.UsageWindow{Name: "five_hour", Utilization: 0.1, ResetsAt: at})
	f.putUsage(near.ID, store.UsageWindow{Name: "five_hour", Utilization: 0.85, ResetsAt: at})
	f.attach(f.dial(index, "local"), 1)
	deviceOnline.Store(false)
	check(sessions.SessionPlacement{ProviderID: near.ID, WorkerID: f.workers[index].Identity.ID, Local: true})
}
