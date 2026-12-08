package storetest

import (
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func testCodexProviders(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	addWorker(t, s, "w2", "u1")
	chat := store.Provider{ID: "chat", UserID: "u1", Name: "ChatGPT", Kind: store.ProviderKindCodex,
		Credential: store.ProviderCredentialCodexChatGPT, CodexWorkerID: "w1", CreatedAt: t0, UpdatedAt: t0}
	mustIs(t, errOf(s.CreateProvider(ctx, chat)), store.ErrInvalid)
	_, err := s.SetConnected(ctx, store.KindWorker, "w1", "boot", t0)
	must(t, err)
	_, err = s.ReportWorkerAgents(ctx, "w1", store.AgentReporter{BootID: "boot", ConnID: "conn", ConnStart: "start", ConnSeq: 1, Attach: true},
		[]store.AgentStatus{{Agent: store.AgentCodex, State: store.AgentNotInstalled, TargetVersion: "1"}}, t0)
	must(t, err)
	chat = createProvider(t, s, chat)
	mustIs(t, errOf(s.SetWorkerAgentProvider(ctx, "u1", "w2", store.AgentCodex, chat.ID)), store.ErrProviderUnavailable)
	must(t, errOf(s.SetWorkerAgentProvider(ctx, "u1", "w1", store.AgentCodex, chat.ID)))
	mustIs(t, s.DeleteProvider(ctx, "u1", chat.ID, t0), store.ErrProviderInUse)

	report := store.CodexProviderReport{
		ConnID: "conn", CatalogAt: t0,
		Account: &store.CodexAccount{State: store.CodexLoggedIn, Email: "user@example.com", Plan: "plus"},
		Catalog: &store.CodexCatalog{Models: []store.CodexModel{
			{ID: "first", SupportedEfforts: []string{"none", "ultra"}}, {ID: "second", Default: true},
		}},
		Usage: &store.ProviderUsage{ObservedAt: t0, Windows: []store.UsageWindow{
			{Name: "five_hour", CodexLimitID: "codex", DurationMinutes: 300, Utilization: 0.2},
			{Name: "five_hour", CodexLimitID: "other", DurationMinutes: 300, Utilization: 0.4},
		}},
	}
	ok, err := s.SetCodexProviderReport(ctx, chat, report)
	must(t, err)
	mustEqual(t, "report written", ok, true)
	got := getProvider(t, s, chat.UserID, chat.ID, t0)
	mustEqual(t, "catalog is in report order", got.Models(), []string{"first", "second"})
	mustEqual(t, "usage", got.Usage, report.Usage)
	mustEqual(t, "account", got.CodexAccount, *report.Account)
	mustEqual(t, "account attachment", got.CodexAccountConnID, report.ConnID)
	mustEqual(t, "reported fields leave the version intact", got.UpdatedAt, chat.UpdatedAt)

	got.Name = "Renamed"
	updated, err := s.UpdateProvider(ctx, "u1", got, &got.UpdatedAt)
	must(t, err)
	mustEqual(t, "rename preserves catalog", updated.CodexCatalog, report.Catalog)
	ok, err = s.SetCodexProviderReport(ctx, chat, store.CodexProviderReport{Catalog: &store.CodexCatalog{}, CatalogAt: t0 + 1})
	must(t, err)
	mustEqual(t, "old configuration ignored", ok, false)
	must(t, errOf(s.SetCodexProviderReport(ctx, updated, store.CodexProviderReport{
		ConnID: "conn", Account: &store.CodexAccount{State: store.CodexNeedsLogin},
	})))
	got = getProvider(t, s, chat.UserID, chat.ID, t0)
	mustEqual(t, "needs login clears catalog", got.CodexCatalog, (*store.CodexCatalog)(nil))
	mustEqual(t, "needs login clears usage", got.Usage, (*store.ProviderUsage)(nil))
	mustEqual(t, "needs login clears account details", got.CodexAccount, store.CodexAccount{State: store.CodexNeedsLogin})
}
