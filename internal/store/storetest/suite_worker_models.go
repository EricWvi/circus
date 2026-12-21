package storetest

import (
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func testWorkerProviderModels(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	addWorker(t, s, "w2", "u1")
	p := createProvider(t, s, newProvider("p1", "u1", "Claude"))
	claude := []store.OfferedModel{
		{ModelID: "claude-sonnet-5-5", DisplayName: "Sonnet 5.5"},
		{ModelID: "claude-opus-5-5"},
		{ModelID: "claude-opus-5-5[1m]"},
	}
	set := func(worker string, v int64, version string, models []store.OfferedModel, at int64, want bool) {
		t.Helper()
		ok, err := s.SetWorkerProviderModels(ctx, worker, p.ID, v, version, models, at)
		must(t, err)
		mustEqual(t, "report accepted", ok, want)
	}
	set("w2", p.UpdatedAt, "2", claude, t0+5, true)
	set("w1", p.UpdatedAt, "1", claude[:1], t0+6, true)
	set("w1", p.UpdatedAt-1, "2", claude, t0+7, false)
	set("w1", p.UpdatedAt+1, "2", claude, t0+7, false)
	set("w1", p.UpdatedAt, "2", claude, t0+5, false)
	got := getProvider(t, s, "u1", p.ID, t0)
	mustEqual(t, "unassigned workers' reports in worker ID order", got.WorkerModels, []store.WorkerModels{
		{WorkerID: "w1", AgentVersion: "1", Models: claude[:1], ReportedAt: t0 + 6},
		{WorkerID: "w2", AgentVersion: "2", Models: claude, ReportedAt: t0 + 5},
	})
	mustEqual(t, "Claude checks effort and checks worker", []bool{
		got.OffersOn("w1", claude[0].ModelID, "max"), got.OffersOn("w1", claude[1].ModelID, ""),
		got.OffersAny(claude[1].ModelID, []string{"w1"}), got.OffersAny(claude[1].ModelID, []string{"w1", "w2"}),
		got.OffersOn("w2", claude[1].ModelID, ""), got.OffersOn("w2", claude[2].ModelID, ""),
		got.OffersOn("w1", claude[2].ModelID, ""),
	}, []bool{false, false, false, true, true, true, false})

	p.Name = "Renamed"
	newConfig, err := s.UpdateProvider(ctx, "u1", p, &p.UpdatedAt)
	must(t, err)
	mustEqual(t, "prior version hidden", newConfig.WorkerModels, []store.WorkerModels(nil))
	set("w1", p.UpdatedAt, "2", claude, t0+8, false)
	set("w1", newConfig.UpdatedAt, "2", claude, t0+5, true)
	set("w1", newConfig.UpdatedAt, "1", claude[:1], t0+4, false)
	mustEqual(t, "current configuration accepts an earlier receipt", getProvider(t, s, "u1", p.ID, t0).WorkerModels,
		[]store.WorkerModels{{WorkerID: "w1", AgentVersion: "2", ReportedAt: t0 + 5, Models: claude}})
	set("w1", newConfig.UpdatedAt, "3", nil, t0+7, true)
	got = getProvider(t, s, "u1", p.ID, t0)
	mustEqual(t, "empty snapshot replaces all models", got.WorkerModels,
		[]store.WorkerModels{{WorkerID: "w1", AgentVersion: "3", ReportedAt: t0 + 7, Models: []store.OfferedModel{}}})
	_, err = s.DeleteIdentity(ctx, store.KindWorker, "w1", t0+10)
	must(t, err)
	mustEqual(t, "worker delete drops models", getProvider(t, s, "u1", p.ID, t0).WorkerModels, []store.WorkerModels(nil))
	mustIs(t, errOf(s.SetWorkerProviderModels(ctx, "w1", p.ID, newConfig.UpdatedAt, "3", claude, t0+11)), store.ErrNotFound)

	set("w2", newConfig.UpdatedAt, "2", claude, t0+8, true)
	must(t, s.DeleteProvider(ctx, "u1", p.ID, t0+10))
	p = createProvider(t, s, p)
	mustEqual(t, "provider delete drops models", p.WorkerModels, []store.WorkerModels(nil))
	set("w2", p.UpdatedAt, "1", claude, t0+1, true)

	codex := createProvider(t, s, store.Provider{ID: "codex", UserID: "u1", Name: "Codex",
		Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey,
		Secrets: []byte("sealed"), CreatedAt: t0, UpdatedAt: t0})
	p = codex
	model := store.OfferedModel{ModelID: "gpt-6.2-sol", SupportedEfforts: []string{"none", "ultra"},
		DefaultEffort: "none", SupportedSpeeds: []string{"fast", "ultrafast"}, IsDefault: true}
	set("w2", p.UpdatedAt, "0.1", []store.OfferedModel{model}, t0+7, true)
	got = getProvider(t, s, "u1", p.ID, t0)
	mustEqual(t, "Codex checks effort on its worker", []bool{
		got.OffersOn("w2", model.ModelID, ""), got.OffersOn("w2", model.ModelID, "ultra"),
		got.OffersOn("w2", model.ModelID, "high"), got.OffersOn("w1", model.ModelID, "ultra"),
	}, []bool{true, true, false, false})
	for name, invalid := range map[string][]store.OfferedModel{
		"too many":         make([]store.OfferedModel, store.MaxOfferedModels+1),
		"duplicate model":  {{ModelID: "a"}, {ModelID: "a"}},
		"two defaults":     {{ModelID: "a", IsDefault: true}, {ModelID: "b", IsDefault: true}},
		"invalid name":     {{ModelID: "a", DisplayName: "a\u200bb"}},
		"long name":        {{ModelID: "a", DisplayName: strings.Repeat("n", 129)}},
		"invalid id":       {{ModelID: "two words"}},
		"invalid effort":   {{ModelID: "a", SupportedEfforts: []string{"nope"}}},
		"duplicate effort": {{ModelID: "a", SupportedEfforts: []string{"low", "low"}}},
		"invalid default":  {{ModelID: "a", DefaultEffort: "nope"}},
		"standard speed":   {{ModelID: "a", SupportedSpeeds: []string{"standard"}}},
		"duplicate fast":   {{ModelID: "a", SupportedSpeeds: []string{"fast", "fast"}}},
		"duplicate tier":   {{ModelID: "a", SupportedSpeeds: []string{"x", "x"}}},
		"invalid tier":     {{ModelID: "a", SupportedSpeeds: []string{"two words"}}},
		"long tier":        {{ModelID: "a", SupportedSpeeds: []string{strings.Repeat("x", 33)}}},
		"too many tiers":   {{ModelID: "a", SupportedSpeeds: []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"}}},
	} {
		t.Run(name, func(t *testing.T) {
			mustIs(t, errOf(s.SetWorkerProviderModels(ctx, "w2", p.ID, p.UpdatedAt, "0.2", invalid, t0+8)), store.ErrInvalid)
		})
	}
	mustIs(t, errOf(s.SetWorkerProviderModels(ctx, "w2", p.ID, p.UpdatedAt, strings.Repeat("x", 65), nil, t0+8)), store.ErrInvalid)
	mustEqual(t, "rejected writes leave the list alone", getProvider(t, s, "u1", p.ID, t0).WorkerModels, got.WorkerModels)
}
