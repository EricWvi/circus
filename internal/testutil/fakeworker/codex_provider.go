package fakeworker

import (
	"context"
	"errors"
	"net/http"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/loopback"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
)

const (
	// CodexModel supports the priority service tier in the fake catalog.
	CodexModel = "fake-codex"
	// CodexMiniModel only supports the standard service tier.
	CodexMiniModel = "fake-codex-mini"
)

var codexModels = []*pb.OfferedModel{
	{ModelId: CodexModel, DisplayName: "Fake Codex", IsDefault: true,
		SupportedEfforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", SupportedSpeeds: []string{"fast", "ultrafast"}},
	{ModelId: CodexMiniModel, DisplayName: "Fake Codex Mini",
		SupportedEfforts: []string{"low", "medium"}, DefaultEffort: "low"},
}

// codexLink exposes unsolicited account commands, which have no request ID
// for workerclient to route. It leaves every frame intact for wire handling.
type codexLink struct {
	wire.Conn
	commands chan *pb.CodexAccountCommand
}

func (l *codexLink) ReadMessage(ctx context.Context) ([]byte, error) {
	frame, err := l.Conn.ReadMessage(ctx)
	// An account command carries only two IDs of at most 128 bytes and an action.
	if err != nil || len(frame) > 512 {
		return frame, err
	}
	msg, err := wire.Decode(wire.WorkerDownlink, frame, 512)
	if err != nil {
		return frame, nil // The wire reader handles malformed frames.
	}
	down := msg.(*pb.WorkerDownlink)
	if cmd := down.GetCodexAccountCommand(); down.GetRequestId() == 0 && cmd != nil {
		select {
		case l.commands <- cmd:
		default:
			return nil, wc.ErrOverflow
		}
	}
	return frame, nil
}

func (w *worker) dialCodex(opts wc.Options) (*connection, wc.Events, error) {
	u, httpClient, err := loopback.Link(opts.URL, opts.CAFile, "/v1/link/worker")
	if err != nil {
		return nil, wc.Events{}, err
	}
	defer httpClient.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(w.ctx, wire.HelloTimeout)
	raw, resp, err := wire.DialWebSocket(ctx, u, &websocket.DialOptions{
		HTTPClient: httpClient, HTTPHeader: http.Header{"Authorization": []string{"Bearer " + opts.Token}},
	})
	cancel()
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, wc.Events{}, err
	}
	return w.accept(w.ctx, raw, opts)
}

func (w *worker) accept(ctx context.Context, raw wire.Conn, opts wc.Options) (*connection, wc.Events, error) {
	var codex *codexLink
	if w.opts.EnableCodex {
		codex = &codexLink{Conn: raw, commands: make(chan *pb.CodexAccountCommand, wc.MaxQueued)}
		raw = codex
	}
	c, err := wc.Accept(ctx, raw, opts)
	if err != nil {
		return nil, wc.Events{}, err
	}
	return w.attach(ctx, c, codex)
}

func (w *worker) runProviders(ctx context.Context, l *connection, wants <-chan []*pb.WorkerEvent_ProvidersWanted_Want) {
	var commands <-chan *pb.CodexAccountCommand
	if l.codex != nil {
		commands = l.codex.commands
	}
	pending := make(map[string]string) // Provider ID to login ID, for this attachment.
	success := w.opts.CodexLoginSuccess
	reported := make(map[string]int64)
	for {
		var err error
		select {
		case <-ctx.Done():
			return
		case providers := <-wants:
			active := make(map[string]bool, len(providers))
			for _, want := range providers {
				id := want.GetProviderId()
				active[id] = true
				switch want.GetKind() {
				case pb.Provider_KIND_CLAUDE_CODE:
					err = w.discoverClaude(ctx, l.c, want)
				case pb.Provider_KIND_CODEX:
					if pending[id] == "" && reported[id] != want.GetProviderUpdatedAtUnixMs() {
						reported[id], err = w.discoverCodex(ctx, l.c, id)
					}
				}
				if err != nil && ctx.Err() == nil {
					w.log.Warn("provider discovery failed", "provider_id", id, "error", err)
				}
			}
			for id := range reported {
				if !active[id] {
					delete(reported, id)
				}
			}
			continue
		case cmd := <-commands:
			err = w.codexAccountCommand(ctx, l.c, cmd, pending)
		case op, ok := <-success:
			if !ok {
				success = nil
				continue
			}
			for id, login := range pending {
				if login != op {
					continue
				}
				delete(pending, id)
				w.codexAccounts[id] = true
				err = sendCodexLogin(ctx, l.c, id, op, pb.CodexLogin_STATE_SUCCEEDED, fakeCodexAccount(true), "")
				if err == nil {
					reported[id], err = w.discoverCodex(ctx, l.c, id)
				}
				break
			}
		}
		if err != nil && ctx.Err() == nil {
			w.log.Warn("Codex provider operation failed", "error", err)
		}
	}
}

func workerLaunchEnv(ctx context.Context, c *wc.Client, id string) (*pb.SessionReply_LaunchEnv, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	op, err := c.Open(ctx, &pb.WorkerUplink{
		Payload: &pb.WorkerUplink_GetLaunchEnv{GetLaunchEnv: &pb.GetLaunchEnv{ProviderId: id}},
	})
	if err != nil {
		return nil, err
	}
	reply, err := (wc.Reply{Stream: op}).Wait(ctx)
	if err != nil {
		return nil, err
	}
	return reply.GetLaunchEnv(), nil
}

func fakeCodexAccount(loggedIn bool) *pb.CodexAccount {
	if !loggedIn {
		return &pb.CodexAccount{State: pb.CodexAccount_STATE_NOT_LOGGED_IN}
	}
	return &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN, Email: "codex@example.test", Plan: "plus"}
}

func (w *worker) discoverCodex(ctx context.Context, c *wc.Client, id string) (int64, error) {
	env, err := workerLaunchEnv(ctx, c, id)
	if err != nil || env == nil {
		return 0, err
	}
	report := &pb.CodexProviderReport{ProviderId: id, ProviderUpdatedAtUnixMs: env.GetProviderUpdatedAtUnixMs()}
	if env.CodexApiKey == nil {
		report.Account = fakeCodexAccount(w.codexAccounts[id])
		if w.codexAccounts[id] {
			now := w.opts.Clock.Now()
			report.Usage = &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{
				{Name: "five_hour", CodexLimitId: "codex", DurationMinutes: 300, Utilization: 0.25, ResetsAtUnixMs: now.Add(5 * time.Hour).UnixMilli()},
				{Name: "seven_day", CodexLimitId: "codex", DurationMinutes: 10080, Utilization: 0.10, ResetsAtUnixMs: now.Add(7 * 24 * time.Hour).UnixMilli()},
			}}
		}
	}
	if report.Account != nil {
		if err := sendCodex(ctx, c, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexProviderReport{CodexProviderReport: report}}); err != nil {
			return 0, err
		}
	}
	var models []*pb.OfferedModel
	if env.CodexApiKey != nil || w.codexAccounts[id] {
		models = codexModels
	}
	return env.GetProviderUpdatedAtUnixMs(), sendModels(ctx, c, env, AgentVersion, models)
}

func (w *worker) codexAccountCommand(ctx context.Context, c *wc.Client, cmd *pb.CodexAccountCommand, pending map[string]string) error {
	id, op := cmd.GetProviderId(), cmd.GetOperationId()
	if cmd.GetAction() == pb.CodexAccountCommand_ACTION_CANCEL_LOGIN {
		if pending[id] != op {
			return nil
		}
		delete(pending, id)
		return sendCodexLogin(ctx, c, id, op, pb.CodexLogin_STATE_CANCELED, nil, "")
	}
	env, err := workerLaunchEnv(ctx, c, id)
	if err != nil {
		return err
	}
	const unavailable = "ChatGPT provider unavailable"
	update := &pb.CodexAccountUpdate{ProviderId: id, OperationId: op}
	switch cmd.GetAction() {
	case pb.CodexAccountCommand_ACTION_START_LOGIN:
		if env == nil || env.CodexApiKey != nil {
			return sendCodexLogin(ctx, c, id, op, pb.CodexLogin_STATE_FAILED, nil, unavailable)
		}
		update.Update = &pb.CodexAccountUpdate_DeviceCode_{DeviceCode: &pb.CodexAccountUpdate_DeviceCode{
			VerificationUrl: "https://example.test/codex/device", UserCode: "FAKE-CODE", ValidForMs: 900000,
		}}
		pending[id] = op
	case pb.CodexAccountCommand_ACTION_LOGOUT:
		result := &pb.CodexAccountUpdate_LogoutResult{}
		if env == nil || env.CodexApiKey != nil {
			result.Error = unavailable
		} else {
			delete(w.codexAccounts, id)
		}
		update.Update = &pb.CodexAccountUpdate_LogoutResult_{LogoutResult: result}
	default:
		return nil
	}
	if err := sendCodexAccount(ctx, c, update); err != nil {
		return err
	}
	if result := update.GetLogoutResult(); result != nil && result.GetError() == "" {
		return sendModels(ctx, c, env, AgentVersion, nil)
	}
	return nil
}

func sendCodexLogin(ctx context.Context, c *wc.Client, id, op string, state pb.CodexLogin_State, account *pb.CodexAccount, diagnostic string) error {
	return sendCodexAccount(ctx, c, &pb.CodexAccountUpdate{
		ProviderId: id, OperationId: op,
		Update: &pb.CodexAccountUpdate_LoginResult_{LoginResult: &pb.CodexAccountUpdate_LoginResult{
			State: state, Account: account, Error: diagnostic,
		}},
	})
}

func sendCodexAccount(ctx context.Context, c *wc.Client, update *pb.CodexAccountUpdate) error {
	return sendCodex(ctx, c, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexAccountUpdate{CodexAccountUpdate: update}})
}

func sendCodex(ctx context.Context, c *wc.Client, msg *pb.WorkerUplink) error {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	for {
		err := c.SendRaw(ctx, msg)
		if !errors.Is(err, wire.ErrBusy) {
			return err
		}
		select {
		case <-time.After(retryDelay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
