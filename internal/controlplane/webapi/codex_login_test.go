package webapi_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

func codexKey(name, key string) *pb.Provider {
	return &pb.Provider{Name: name, Kind: pb.Provider_KIND_CODEX,
		Credential: &pb.Provider_CodexApiKey_{CodexApiKey: &pb.Provider_CodexApiKey{Key: key}}}
}

func codexAccount(name, worker string) *pb.Provider {
	return &pb.Provider{Name: name, Kind: pb.Provider_KIND_CODEX,
		Credential: &pb.Provider_CodexChatgpt_{CodexChatgpt: &pb.Provider_CodexChatgpt{WorkerId: worker}}}
}

func TestCodexProviderCRUD(t *testing.T) {
	h, browser := newHarness(t)
	for _, w := range []localWorker{{id: "bound", machine: "m1"}, {id: "second", machine: "m2"}, {id: "foreign", machine: "m3", other: true}} {
		h.addWorker(t, w)
	}
	h.reportAgents(t, "bound", store.AgentStatus{Agent: store.AgentCodex, State: store.AgentNotInstalled, TargetVersion: "1"})
	for _, tc := range []struct {
		worker string
		code   connect.Code
	}{{"", connect.CodeNotFound}, {"foreign", connect.CodeNotFound}, {"second", connect.CodeInvalidArgument}} {
		_, err := browser.createProvider(t, codexAccount("ChatGPT", tc.worker))
		wantField(t, err, tc.code, "codex_chatgpt.worker_id")
	}
	chatGPT := browser.mustProvider(t, codexAccount("ChatGPT", "bound"))
	if chatGPT.GetCodexChatgpt().GetAccount().GetState() != pb.CodexAccount_STATE_NOT_LOGGED_IN || chatGPT.GetSecretsUnreadable() {
		t.Fatalf("new ChatGPT provider = %v", chatGPT)
	}
	assign := func(worker string) error {
		_, err := browser.machines.SetWorkerAgentProvider(t.Context(), connect.NewRequest(&pb.SetWorkerAgentProviderRequest{
			WorkerId: worker, Agent: pb.AgentKind_AGENT_KIND_CODEX, ProviderId: chatGPT.GetProviderId(),
		}))
		return err
	}
	wantCode(t, assign("second"), connect.CodeFailedPrecondition)
	if err := assign("bound"); err != nil {
		t.Fatal(err)
	}
	wantCode(t, browser.deleteProvider(t, chatGPT.GetProviderId()), connect.CodeFailedPrecondition)
	changed := proto.CloneOf(chatGPT)
	changed.GetCodexChatgpt().WorkerId = "second"
	_, err := browser.updateProvider(t, changed, nil)
	wantField(t, err, connect.CodeInvalidArgument, "codex_chatgpt.worker_id")

	in := codexKey("Platform", fakeKey)
	in.WorkerModels = []*pb.WorkerModels{{WorkerId: "ignored"}}
	in.Env = []*pb.Provider_EnvVar{{Name: "INVALID"}}
	_, err = browser.createProvider(t, in)
	wantField(t, err, connect.CodeInvalidArgument, "env")
	in.Env = nil
	p := browser.mustProvider(t, in)
	if len(p.GetWorkerModels()) != 0 || p.GetCodexApiKey().GetKeyLast4() != "6789" {
		t.Fatalf("new API provider = %v", p)
	}
	stored, err := h.st.GetProvider(t.Context(), h.owner.ID, p.GetProviderId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	_, err = browser.machines.SetWorkerAgentProvider(t.Context(), connect.NewRequest(&pb.SetWorkerAgentProviderRequest{
		WorkerId: "bound", Agent: pb.AgentKind_AGENT_KIND_CODEX, ProviderId: stored.ID,
	}))
	if err != nil {
		t.Fatal(err)
	}
	models := []store.OfferedModel{{ModelID: "codex-test", SupportedEfforts: []string{"ultra"}}}
	if ok, err := h.st.SetWorkerProviderModels(t.Context(), "bound", stored.ID, stored.UpdatedAt, "test", models, h.clock.Load()); !ok || err != nil {
		t.Fatalf("store catalog = %t, %v", ok, err)
	}
	h.mu.Lock()
	h.workers["bound"] = true
	h.mu.Unlock()
	kept, err := browser.updateProvider(t, p, &p.UpdatedAtUnixMs)
	if err != nil || kept.GetUpdatedAtUnixMs() != p.GetUpdatedAtUnixMs() || len(kept.GetWorkerModels()) != 1 {
		t.Fatalf("unchanged update = %v, %v", kept, err)
	}
	p.GetCodexApiKey().Key = fakeKey2
	updated, err := browser.updateProvider(t, p, nil)
	if err != nil || updated.GetCodexApiKey().GetKeyLast4() != "9876" || len(updated.GetWorkerModels()) != 0 {
		t.Fatalf("key rotation = %v, %v", updated, err)
	}
	changed = codexAccount("Platform", "bound")
	changed.ProviderId = p.GetProviderId()
	_, err = browser.updateProvider(t, changed, nil)
	wantField(t, err, connect.CodeInvalidArgument, "credential")
}

func TestCodexLoginRPCs(t *testing.T) {
	clk := clock.New()
	var service *sessions.Service
	h, browser := newHarness(t, func(cfg *webapi.Config) {
		var err error
		service, err = sessions.New(sessions.Config{Store: cfg.Store, Bus: cfg.Bus, Secrets: cfg.Secrets,
			Clock: clk, InstanceID: "codex-login-test", MaxMessageBytes: 1 << 20})
		if err != nil {
			t.Fatal(err)
		}
		cfg.Scheduler = service
	})
	h.addWorker(t, localWorker{id: "bound", machine: "m"})
	commands := make(chan *pb.CodexAccountCommand, 16)
	ctx := wait.Ctx(t)
	boot, err := uuid.NewV7()
	if err != nil {
		t.Fatal(err)
	}
	attach := func() *sessions.Conn {
		t.Helper()
		conn, err := service.Connect(ctx, sessions.ConnInfo{WorkerID: "bound", UserID: h.owner.ID, BootID: boot.String(),
			Fail: func(reason string) { t.Error(reason) }})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(conn.Close)
		err = conn.AttachWithCodex(t.Context(), &pb.Attach{MaxSessions: 2, Agents: []*pb.AgentStatus{{
			Agent: pb.AgentKind_AGENT_KIND_CODEX, State: pb.AgentStatus_STATE_INSTALLED, InstalledVersion: "1", TargetVersion: "1",
		}}}, func(context.Context, *pb.WorkerEvent) error { return nil },
			func(_ context.Context, cmd *pb.CodexAccountCommand) error { commands <- cmd; return nil })
		if err != nil {
			t.Fatal(err)
		}
		return conn
	}
	conn := attach()
	in := codexAccount("ChatGPT", "bound")
	in.GetCodexChatgpt().LoginId = "client-supplied"
	p := browser.mustProvider(t, in)
	id := p.GetProviderId()
	checkAccount := func(p *pb.Provider, login string, state pb.CodexAccount_State) {
		t.Helper()
		account := p.GetCodexChatgpt()
		if account.GetLoginId() != login || account.GetAccount().GetState() != state {
			t.Fatalf("provider login = %q, account state = %v; want %q, %v",
				account.GetLoginId(), account.GetAccount().GetState(), login, state)
		}
	}
	checkAccount(p, "", pb.CodexAccount_STATE_NOT_LOGGED_IN)
	checkProviders := func(login string, state pb.CodexAccount_State) {
		t.Helper()
		got, err := browser.getProvider(t, id)
		if err != nil {
			t.Fatal(err)
		}
		checkAccount(got, login, state)
		list, err := browser.provs.ListProviders(ctx, connect.NewRequest(&pb.ListProvidersRequest{}))
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range list.Msg.GetProviders() {
			if row.GetProviderId() == id {
				checkAccount(row, login, state)
				return
			}
		}
		t.Fatal("provider missing from ListProviders")
	}
	start := func() string {
		t.Helper()
		reply, err := browser.provs.StartCodexLogin(ctx, connect.NewRequest(&pb.StartCodexLoginRequest{ProviderId: id}))
		if err != nil || reply.Msg.GetLogin().GetState() != pb.CodexLogin_STATE_STARTING {
			t.Fatalf("start = %v, %v", reply, err)
		}
		login := reply.Msg.GetLogin().GetLoginId()
		cmd := wait.Recv(t, commands)
		if cmd.GetProviderId() != id || cmd.GetOperationId() != login || cmd.GetAction() != pb.CodexAccountCommand_ACTION_START_LOGIN {
			t.Fatalf("start command = %v", cmd)
		}
		return login
	}
	read := func(login string) *pb.CodexLogin {
		t.Helper()
		reply, err := browser.provs.GetCodexLogin(ctx, connect.NewRequest(&pb.GetCodexLoginRequest{ProviderId: id, LoginId: login}))
		if err != nil {
			t.Fatal(err)
		}
		return reply.Msg.GetLogin()
	}
	cancel := func(login string) *pb.CodexLogin {
		t.Helper()
		reply, err := browser.provs.CancelCodexLogin(ctx, connect.NewRequest(&pb.CancelCodexLoginRequest{ProviderId: id, LoginId: login}))
		if err != nil {
			t.Fatal(err)
		}
		return reply.Msg.GetLogin()
	}
	challenge := func(c *sessions.Conn, login string, valid uint32) {
		c.CodexAccountUpdate(ctx, &pb.CodexAccountUpdate{ProviderId: id, OperationId: login, Update: &pb.CodexAccountUpdate_DeviceCode_{
			DeviceCode: &pb.CodexAccountUpdate_DeviceCode{VerificationUrl: "https://login.example/code", UserCode: "device-code", ValidForMs: valid},
		}})
	}
	succeeded := func(c *sessions.Conn, login string) {
		c.CodexAccountUpdate(ctx, &pb.CodexAccountUpdate{ProviderId: id, OperationId: login, Update: &pb.CodexAccountUpdate_LoginResult_{
			LoginResult: &pb.CodexAccountUpdate_LoginResult{State: pb.CodexLogin_STATE_SUCCEEDED,
				Account: &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN, Email: "codex@example.com", Plan: "plus"}},
		}})
	}

	for _, update := range []*pb.CodexAccountUpdate{
		{Update: &pb.CodexAccountUpdate_DeviceCode_{DeviceCode: &pb.CodexAccountUpdate_DeviceCode{
			VerificationUrl: "http://login.example/code", UserCode: "code", ValidForMs: 60000}}},
		{Update: &pb.CodexAccountUpdate_LoginResult_{LoginResult: &pb.CodexAccountUpdate_LoginResult{
			State: pb.CodexLogin_STATE_FAILED, Error: strings.Repeat("e", 1025)}}},
		{Update: &pb.CodexAccountUpdate_LoginResult_{LoginResult: &pb.CodexAccountUpdate_LoginResult{
			State: pb.CodexLogin_STATE_SUCCEEDED, Account: &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN, Email: strings.Repeat("e", 321)}}}},
	} {
		update.ProviderId, update.OperationId = id, start()
		conn.CodexAccountUpdate(ctx, update)
		if cmd := wait.Recv(t, commands); cmd.GetAction() != pb.CodexAccountCommand_ACTION_CANCEL_LOGIN ||
			cmd.GetOperationId() != update.OperationId || cmd.GetProviderId() != id {
			t.Fatalf("invalid update cancellation command = %v", cmd)
		}
		if got := read(update.OperationId); got.GetState() != pb.CodexLogin_STATE_FAILED || got.GetError() != "invalid worker update" {
			t.Fatalf("invalid update produced %v", got)
		}
		checkProviders("", pb.CodexAccount_STATE_NOT_LOGGED_IN)
	}

	login := start()
	checkProviders(login, pb.CodexAccount_STATE_LOGGING_IN)
	p.GetCodexChatgpt().LoginId = "client-supplied"
	updated, err := browser.updateProvider(t, p, nil)
	if err != nil {
		t.Fatal(err)
	}
	checkAccount(updated, login, pb.CodexAccount_STATE_LOGGING_IN)
	_, err = browser.provs.StartCodexLogin(ctx, connect.NewRequest(&pb.StartCodexLoginRequest{ProviderId: id}))
	wantCode(t, err, connect.CodeFailedPrecondition)
	wantCode(t, browser.deleteProvider(t, id), connect.CodeFailedPrecondition)
	_, err = browser.provs.LogoutCodex(ctx, connect.NewRequest(&pb.LogoutCodexRequest{ProviderId: id}))
	wantCode(t, err, connect.CodeFailedPrecondition)
	stream, err := browser.provs.WatchCodexLogin(ctx, connect.NewRequest(&pb.WatchCodexLoginRequest{ProviderId: id, LoginId: login}))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if !stream.Receive() || stream.Msg().GetLogin().GetState() != pb.CodexLogin_STATE_STARTING {
		t.Fatalf("initial watch snapshot = %v, %v", stream.Msg(), stream.Err())
	}
	challenge(conn, login, 60_000)
	checkProviders(login, pb.CodexAccount_STATE_LOGGING_IN)
	if !stream.Receive() || stream.Msg().GetLogin().GetUserCode() != "device-code" ||
		stream.Msg().GetLogin().GetExpiresAtUnixMs() != clk.Now().Add(time.Minute).UnixMilli() {
		t.Fatalf("challenge = %v, %v", stream.Msg(), stream.Err())
	}
	if got := cancel(login); got.GetState() != pb.CodexLogin_STATE_CANCELING || got.GetUserCode() != "" {
		t.Fatalf("cancel snapshot = %v", got)
	}
	checkProviders(login, pb.CodexAccount_STATE_LOGGING_IN)
	if cmd := wait.Recv(t, commands); cmd.GetAction() != pb.CodexAccountCommand_ACTION_CANCEL_LOGIN {
		t.Fatalf("cancel command = %v", cmd)
	}
	succeeded(conn, login)
	for _, state := range []pb.CodexLogin_State{pb.CodexLogin_STATE_CANCELING, pb.CodexLogin_STATE_SUCCEEDED} {
		if !stream.Receive() || stream.Msg().GetLogin().GetState() != state {
			t.Fatalf("watch = %v, %v, want %v", stream.Msg(), stream.Err(), state)
		}
	}
	if stream.Receive() || stream.Err() != nil {
		t.Fatalf("watch did not end: %v", stream.Err())
	}
	if got := cancel(login); got.GetState() != pb.CodexLogin_STATE_SUCCEEDED {
		t.Fatalf("repeated cancel = %v", got)
	}
	checkProviders("", pb.CodexAccount_STATE_LOGGED_IN)

	logout := func() <-chan error {
		done := make(chan error, 1)
		go func() {
			reply, err := browser.provs.LogoutCodex(ctx, connect.NewRequest(&pb.LogoutCodexRequest{ProviderId: id}))
			if err == nil && reply.Msg.GetProvider().GetCodexChatgpt().GetAccount().GetState() != pb.CodexAccount_STATE_NOT_LOGGED_IN {
				t.Error("logout did not clear the account")
			}
			done <- err
		}()
		return done
	}
	done := logout()
	cmd := wait.Recv(t, commands)
	if cmd.GetAction() != pb.CodexAccountCommand_ACTION_LOGOUT || cmd.GetOperationId() == login {
		t.Fatalf("logout command = %v", cmd)
	}
	wantCode(t, browser.deleteProvider(t, id), connect.CodeFailedPrecondition)
	conn.CodexAccountUpdate(ctx, &pb.CodexAccountUpdate{ProviderId: id, OperationId: cmd.GetOperationId(), Update: &pb.CodexAccountUpdate_LogoutResult_{
		LogoutResult: &pb.CodexAccountUpdate_LogoutResult{},
	}})
	if err := wait.Recv(t, done); err != nil {
		t.Fatal(err)
	}

	for i, duration := range []time.Duration{2 * time.Minute, time.Minute, 2 * time.Minute, 15 * time.Minute} {
		login = start()
		switch i {
		case 1:
			challenge(conn, login, 60_000)
		case 2:
			challenge(conn, login, 900_000)
			if got := cancel(login); got.GetState() != pb.CodexLogin_STATE_CANCELING {
				t.Fatalf("cancel snapshot = %v", got)
			}
			_ = wait.Recv(t, commands)
		case 3:
			clk.Advance(time.Minute)
			challenge(conn, login, 900_000)
			if got := read(login).GetExpiresAtUnixMs(); got != clk.Now().Add(14*time.Minute).UnixMilli() {
				t.Fatalf("unclamped attempt deadline = %d", got)
			}
			duration -= time.Minute
		}
		clk.Advance(duration)
		checkProviders("", pb.CodexAccount_STATE_NOT_LOGGED_IN)
		if got := read(login); got.GetState() != pb.CodexLogin_STATE_EXPIRED || got.GetUserCode() != "" {
			t.Fatalf("expired snapshot = %v", got)
		}
		if cmd := wait.Recv(t, commands); cmd.GetAction() != pb.CodexAccountCommand_ACTION_CANCEL_LOGIN {
			t.Fatalf("expiry command = %v", cmd)
		}
	}
	login = start()
	newConn := attach()
	succeeded(conn, login)
	if got := read(login); got.GetState() != pb.CodexLogin_STATE_FAILED {
		t.Fatalf("replaced connection completed the login: %v", got)
	}
	login = start()
	succeeded(newConn, login)
	done = logout()
	_ = wait.Recv(t, commands)
	clk.Advance(2 * time.Minute)
	wantCode(t, wait.Recv(t, done), connect.CodeDeadlineExceeded)

	done = logout()
	_ = wait.Recv(t, commands)
	newConn.Close()
	wantCode(t, wait.Recv(t, done), connect.CodeUnavailable)
}
