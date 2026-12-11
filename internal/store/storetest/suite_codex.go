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
		ConnID:  "conn",
		Account: &store.CodexAccount{State: store.CodexLoggedIn, Email: "user@example.com", Plan: "plus"},
		Usage: &store.ProviderUsage{ObservedAt: t0, Windows: []store.UsageWindow{
			{Name: "five_hour", CodexLimitID: "codex", DurationMinutes: 300, Utilization: 0.2},
			{Name: "five_hour", CodexLimitID: "other", DurationMinutes: 300, Utilization: 0.4},
		}},
	}
	ok, err := s.SetCodexProviderReport(ctx, chat, report)
	must(t, err)
	mustEqual(t, "report written", ok, true)
	got := getProvider(t, s, chat.UserID, chat.ID, t0)
	mustEqual(t, "usage", got.Usage, report.Usage)
	mustEqual(t, "account", got.CodexAccount, *report.Account)
	mustEqual(t, "account attachment", got.CodexAccountConnID, report.ConnID)
	mustEqual(t, "reported fields leave the version intact", got.UpdatedAt, chat.UpdatedAt)

	got.Name = "Renamed"
	updated, err := s.UpdateProvider(ctx, "u1", got, &got.UpdatedAt)
	must(t, err)
	must(t, err)
	ok, err = s.SetCodexProviderReport(ctx, chat, report)
	must(t, err)
	mustEqual(t, "old configuration ignored", ok, false)
	must(t, errOf(s.SetCodexProviderReport(ctx, updated, store.CodexProviderReport{
		ConnID: "conn", Account: &store.CodexAccount{State: store.CodexNeedsLogin},
	})))
	got = getProvider(t, s, chat.UserID, chat.ID, t0)
	mustEqual(t, "needs login clears usage", got.Usage, (*store.ProviderUsage)(nil))
	mustEqual(t, "needs login clears account details", got.CodexAccount, store.CodexAccount{State: store.CodexNeedsLogin})
}

func testCodexLeaseRollout(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	createSession(t, s, f, "parent")
	for _, worker := range []string{"w1", "w2"} {
		p := createProvider(t, s, store.Provider{ID: "codex-" + worker, UserID: "u1", Name: "Codex " + worker,
			Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey, Secrets: []byte("sealed"), CreatedAt: t0, UpdatedAt: t0})
		must(t, errOf(s.SetWorkerAgentProvider(ctx, "u1", worker, store.AgentCodex, p.ID)))
		reportModels(t, s, p, worker, "model")
	}
	child := newSession("child", f)
	child.Name, child.ParentSessionID, child.Agent, child.PermissionMode = "child", "parent", store.AgentCodex, ""
	child.ClientRequestID = ""
	child.AgentInfo.Preparing = true
	created, err := s.CreateSession(ctx, child, nil, store.DefaultMaxSessionsPerUser)
	must(t, err)
	must(t, s.FinishAgentPreparation(ctx, created.Session, store.AgentInfo{Path: "/work"}, "", false, false, t0))
	placement := func(now int64) []any {
		t.Helper()
		got, err := s.GetSession(ctx, child.ID, now)
		must(t, err)
		return []any{got.PinnedWorkerID, got.PinDerived, got.LastLeaseWorkerID, got.LastLeaseProviderID, got.LeaseWorkerID, got.LeaseProviderID}
	}
	mustEqual(t, "first placement", placement(t0), []any{"", false, "", "", "", ""})
	first := acquire(t, s, child.ID, "w1", "b1", t0)
	mustEqual(t, "held", placement(t0), []any{"", false, "w1", "codex-w1", "w1", "codex-w1"})
	const rollout = "codex-rollout"
	line := entry("", `{"type":"session_meta"}`)
	appendEntries(t, s, first, rollout, 1, line)
	expired := []any{"", false, "w1", "codex-w1", "", ""}
	mustEqual(t, "expired", placement(t0+ttl), expired)
	must(t, errOf(s.SettleSession(ctx, child.ID, t0+ttl)))
	mustEqual(t, "settled", placement(t0+ttl), expired)

	second := acquire(t, s, child.ID, "w2", "b2", t0+ttl+1)
	want := store.TranscriptPageRequest{Subpath: rollout, Limit: 10, MaxBytes: 1 << 20}
	page, err := s.LoadTranscript(ctx, second, want)
	must(t, err)
	mustEqual(t, "rollout after move", entryBodies(page.Entries), []string{string(line.JSON)})
	appendEntries(t, s, second, rollout, 1, line)
	charge := store.TranscriptCharge(line)
	full, err := s.AppendTranscript(ctx, second, store.TranscriptBatch{Subpath: rollout, BatchSeq: 2, Entries: []store.TranscriptEntry{line}},
		store.TranscriptQuota{MaxEntryBytes: charge, MaxSessionBytes: 3 * charge})
	must(t, err)
	mustEqual(t, "full rollout", []any{full.Full, full.BecameReadOnly, getSession(t, s, child.ID).State}, []any{true, true, store.SessionReadOnly})
	must(t, errOf(s.ReleaseLease(ctx, second)))
	mustEqual(t, "released on second worker", placement(second.Now), []any{"", false, "w2", "codex-w2", "", ""})
	must(t, s.MarkSessionDeleting(ctx, child.ID, second.Now))
	must(t, s.DeleteSession(ctx, child.ID, second.Now))
	bytes, err := s.UserTranscriptBytes(ctx, "u1")
	must(t, err)
	mustEqual(t, "deleted rollout charge", bytes, int64(0))
	lines, err := s.ReadPackEntries(ctx, child.ID, want)
	must(t, err)
	mustEqual(t, "deleted rollout entries", len(lines), 0)
}
