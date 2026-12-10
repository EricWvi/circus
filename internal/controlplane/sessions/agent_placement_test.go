package sessions_test

import (
	"context"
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
	nearIndex := f.localCodexWorker("near")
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
			parent := store.Session{UserID: f.user.ID, DefaultDeviceID: f.device.ID, Local: true, PinnedWorkerID: near}
			ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
			must(t, err)
			models := []sessions.AgentModel{{Kind: store.AgentCodex, Model: codexTestModel, Effort: tc.effort}}
			got, err := f.svc.PreviewAgentPlacements(ctx, f.st, parent, ps, models, ms(f))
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
	parent := store.Session{UserID: f.user.ID, DefaultDeviceID: f.device.ID}
	ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
	must(t, err)
	got, err := f.svc.PreviewAgentPlacements(ctx, f.st, parent, ps, []sessions.AgentModel{{Kind: store.AgentClaudeCode, Model: "m"}}, ms(f))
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

func TestAgentPlacementAcrossQuotaStates(t *testing.T) {
	f := newFixture(t)
	far := f.provider(f.cfg.Secrets, "remote", 0, 0)
	nearIndex := f.localCodexWorker("local")
	near := f.provider(f.cfg.Secrets, "local", 0, nearIndex)
	f.attach(f.dial(0, "far"), 1)
	f.attach(f.dial(nearIndex, "near"), 1)
	ctx := t.Context()
	parent := store.Session{UserID: f.user.ID, DefaultDeviceID: f.device.ID}
	models := []sessions.AgentModel{{Kind: store.AgentClaudeCode, Model: "m"}}
	remoteReset, localReset := ms(f)+60_000, ms(f)+120_000

	for _, tc := range []struct {
		name             string
		localUse, farUse float64
		want             sessions.AgentPlacement
	}{
		{
			name:     "local quota available",
			localUse: 0.8, farUse: 0.1,
			want: sessions.AgentPlacement{ProviderID: near.ID, WorkerID: f.workers[nearIndex].Identity.ID, Local: true},
		},
		{
			name:     "local exhausted with remote quota available",
			localUse: 1, farUse: 0.1,
			want: sessions.AgentPlacement{ProviderID: far.ID, WorkerID: f.workers[0].Identity.ID},
		},
		{
			name:     "both exhausted with earlier remote reset",
			localUse: 1, farUse: 1,
			want: sessions.AgentPlacement{ProviderID: far.ID, ResetsAt: remoteReset, Local: true},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.putUsage(near.ID, store.UsageWindow{Name: "five_hour", Utilization: tc.localUse, ResetsAt: localReset})
			f.putUsage(far.ID, store.UsageWindow{Name: "five_hour", Utilization: tc.farUse, ResetsAt: remoteReset})
			ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
			must(t, err)
			got, err := f.svc.PreviewAgentPlacements(ctx, f.st, parent, ps, models, ms(f))
			must(t, err)
			if len(got) != 1 || got[0] != tc.want {
				t.Fatalf("placement = %+v, want %+v", got, tc.want)
			}
		})
	}
}
