package controlplane

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/timers"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func TestDailyAutoArchive(t *testing.T) {
	for _, name := range []string{"scheduled", "catch-up"} {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			st, err := sqlite.Open(ctx, sqlitetest.Path(t), sqlite.Options{})
			must(err)
			t.Cleanup(func() { _ = st.Close() })
			due := time.Date(2026, 7, 22, 1, 45, 0, 0, time.Local)
			clk := clock.New()
			start := due.Add(-time.Minute)
			if name == "catch-up" {
				start = due.Add(time.Minute)
			}
			clk.Advance(start.Sub(clk.Now()))
			nowMS := func() int64 { return clk.Now().UnixMilli() }
			// The last completion is recent. Only the persisted, missed 01:45
			// timer should make the catch-up run start immediately.
			must(st.BeginColdStorage(ctx))
			must(st.FinishColdStorage(ctx, due.Add(-23*time.Hour).UnixMilli()))
			must(st.SetTimer(ctx, timers.ColdStorage, coldStorageSubject, due.UnixMilli()))
			old := due.Add(-20 * 24 * time.Hour).UnixMilli()
			must(st.CreateUser(ctx, store.User{ID: "user", Name: "user", CreatedAt: old}))
			must(st.CreateIdentity(ctx, store.Identity{ID: "device", Kind: store.KindDevice, UserID: "user", Name: "device", MachineID: "machine", CreatedAt: old}))
			_, err = st.CreateProject(ctx, store.Project{ID: "project", UserID: "user", Name: "Project", CreatedAt: old, UpdatedAt: old})
			must(err)
			for _, id := range []string{"session", "watched"} {
				_, err = st.CreateSession(ctx, store.Session{ID: id, ClientRequestID: id, UserID: "user", ProjectID: "project",
					DefaultDeviceID: "device", ClaudeSessionID: id, CreatedAt: old}, nil, 10)
				must(err)
			}
			s, err := New(ctx, st, Config{Listen: "127.0.0.1:0", DevInsecure: true,
				Now: clk.Now, LogOutput: io.Discard})
			must(err)
			// Drive the timer claimant and the daily job from the same clock.
			s.runner, err = timers.New(timers.Config{Store: st, Clock: clk, InstanceID: s.instanceID,
				Lease: 5 * time.Second, PollInterval: time.Second, BatchSize: 64, Handler: s.handleTimer})
			must(err)
			t.Cleanup(func() { must(s.Shutdown(context.Background())) })
			w, err := s.bus.Watch("watched", "user")
			must(err)
			defer w.Close()
			must(s.Start())
			if name == "scheduled" {
				ss, err := st.GetSession(ctx, "session", nowMS())
				must(err)
				if ss.ArchivedAt != 0 {
					t.Fatalf("archived before the timer was due: %d", ss.ArchivedAt)
				}
				wait.For(t, func() bool { return clk.Waiters() > 0 })
				clk.Advance(due.Sub(clk.Now()))
			}
			wait.For(t, func() bool {
				job, err := st.ColdStorageJob(ctx)
				must(err)
				return job.FinishedAt == nowMS() && !job.InProgress
			})
			ss, err := st.GetSession(ctx, "session", nowMS())
			must(err)
			if ss.ArchivedAt != nowMS() || ss.StorageStage != store.StoragePacked {
				t.Fatalf("daily job left archive time=%d and storage stage=%s", ss.ArchivedAt, ss.StorageStage)
			}
			watched, err := st.GetSession(ctx, "watched", nowMS())
			must(err)
			if watched.ArchivedAt != 0 {
				t.Fatalf("daily job archived a watched session at %d", watched.ArchivedAt)
			}
		})
	}
}

func TestAutoArchiveWaitsForEveryWatchStream(t *testing.T) {
	ctx := wait.Ctx(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	const userID, sessionID = "user", "session"
	clk := clock.New()
	st, err := sqlite.Open(ctx, sqlitetest.Path(t), sqlite.Options{})
	must(err)
	t.Cleanup(func() { _ = st.Close() })
	now := clk.Now().UnixMilli()
	old := clk.Now().Add(-20 * 24 * time.Hour).UnixMilli()
	must(st.CreateUser(ctx, store.User{ID: userID, Email: "user@example.com", Role: store.RoleUser, CreatedAt: old}))
	must(st.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "device", UserID: userID, Name: "device", MachineID: "machine", CreatedAt: old}))
	_, err = st.CreateProject(ctx, store.Project{ID: "project", UserID: userID, Name: "Project", CreatedAt: old, UpdatedAt: old})
	must(err)
	_, err = st.CreateSession(ctx, store.Session{ID: sessionID, ClientRequestID: sessionID, UserID: userID, ProjectID: "project",
		DefaultDeviceID: "device", ClaudeSessionID: sessionID, CreatedAt: old}, nil, 10)
	must(err)
	token, err := auth.NewToken()
	must(err)
	must(st.CreateWebSession(ctx, store.WebSession{UserID: userID, TokenHash: auth.HashToken(token), CreatedAt: now,
		LastUsedAt: now, ExpiresAt: now + store.WebSessionIdleTimeout.Milliseconds()}))

	s, err := New(ctx, st, Config{Listen: "127.0.0.1:0", DevInsecure: true, Now: clk.Now, LogOutput: io.Discard})
	must(err)
	t.Cleanup(func() { must(s.Shutdown(context.Background())) })
	httpServer := httptest.NewServer(s.mux)
	t.Cleanup(httpServer.Close)
	api := circusv1connect.NewSessionServiceClient(httpServer.Client(), httpServer.URL)
	watch := func() *connect.ServerStreamForClient[circusv1.SessionEvent] {
		t.Helper()
		req := connect.NewRequest(&circusv1.WatchSessionRequest{SessionId: sessionID})
		req.Header().Set("Cookie", (&http.Cookie{Name: auth.SessionCookie, Value: token}).String())
		stream, err := api.WatchSession(ctx, req)
		must(err)
		t.Cleanup(func() { _ = stream.Close() })
		// The first keepalive confirms the stream registered its watcher.
		if !stream.Receive() || !stream.Msg().GetEphemeral() {
			t.Fatalf("first watch message = %v, %v", stream.Msg(), stream.Err())
		}
		return stream
	}

	check := func(watchers int, wantArchivedAt int64) {
		t.Helper()
		wait.For(t, func() bool { return s.bus.Watchers() == watchers })
		_, err := s.cold.RunDaily(ctx, s.bus.Watching)
		must(err)
		got, err := st.GetSession(ctx, sessionID, now)
		must(err)
		if got.ArchivedAt != wantArchivedAt {
			t.Fatalf("with %d open streams, archived_at = %d, want %d", watchers, got.ArchivedAt, wantArchivedAt)
		}
	}

	first, second := watch(), watch()
	check(2, 0)
	must(first.Close())
	check(1, 0)
	must(second.Close())
	check(0, now)
}
