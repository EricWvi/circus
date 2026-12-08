package sessions

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

const (
	codexCommandTimeout = 2 * time.Minute
	codexLoginLifetime  = 15 * time.Minute
)

var (
	ErrCodexPrecondition = errors.New("Codex account operation failed")
	ErrCodexDisconnected = errors.New("Codex worker connection closed")
	ErrCodexTimeout      = errors.New("Codex logout timed out")
)

// One latest login per provider and one entry per pending logout, under s.mu.
type codexLogin struct {
	conn       *Conn
	deadline   time.Time
	attemptEnd time.Time
	codeEnd    time.Time
	history    []*pb.CodexLogin
	changed    chan struct{}
}

func (l *codexLogin) snapshot() *pb.CodexLogin { return l.history[len(l.history)-1] }

func (l *codexLogin) active() bool {
	return l != nil && l.snapshot().GetState() < pb.CodexLogin_STATE_SUCCEEDED
}

func (l *codexLogin) record(state pb.CodexLogin_State, diagnostic string) {
	l.publish(&pb.CodexLogin{LoginId: l.snapshot().GetLoginId(), State: state, Error: diagnostic})
}

func (l *codexLogin) publish(snapshot *pb.CodexLogin) {
	l.history = append(l.history, snapshot)
	if !l.active() {
		l.conn = nil
	}
	close(l.changed)
	l.changed = make(chan struct{})
}

type codexLogout struct {
	confirmed bool
	id        string
	conn      *Conn
	deadline  time.Time
	done      chan struct{}
	err       error
}

func chatGPTProvider(ctx context.Context, ops store.Ops, user, provider string, now int64) (store.Provider, error) {
	p, err := ops.GetProvider(ctx, user, provider, now)
	if err == nil && p.Credential != store.ProviderCredentialCodexChatGPT {
		err = fmt.Errorf("%w: a Codex ChatGPT provider is required", ErrCodexPrecondition)
	}
	return p, err
}

func (s *Service) CodexLoggingIn(provider string) bool {
	s.mu.Lock()
	defer s.unlock()
	login := s.codexLogins[provider]
	s.expireCodexLogin(provider, login)
	return login.active()
}

func (s *Service) CodexOperationActive(provider string) bool {
	s.mu.Lock()
	defer s.unlock()
	return s.codexLogins[provider].active() || s.codexLogouts[provider] != nil
}

// ForgetCodexLogin drops retained terminal state when its provider is deleted.
func (s *Service) ForgetCodexLogin(provider string) {
	s.mu.Lock()
	defer s.unlock()
	delete(s.codexLogins, provider)
}

func (s *Service) codexCurrent(c *Conn) bool {
	return s.attached(c) && s.codexAttachment[c.workerID] == c.seq
}

func (s *Service) codexWorker(worker string) *Conn {
	for _, c := range s.conns {
		if c.workerID == worker && s.codexCurrent(c) {
			return c
		}
	}
	return nil
}

func (s *Service) codexAccountWorker(p store.Provider) (*Conn, error) {
	c := s.codexWorker(p.CodexWorkerID)
	agent, _ := s.agents[p.CodexWorkerID].agents.Get(store.AgentCodex)
	if c == nil || c.sendCodex == nil || !agent.Status.Runs() {
		return nil, fmt.Errorf("%w: the bound worker must be attached with Codex installed", ErrCodexPrecondition)
	}
	return c, nil
}

func (c *Conn) codexCommand(provider, id string, action pb.CodexAccountCommand_Action) {
	c.codexCommands = append(c.codexCommands, &pb.CodexAccountCommand{ProviderId: provider, OperationId: id, Action: action})
	c.kickSender()
}

func (s *Service) StartCodexLogin(ctx context.Context, user, provider string) (*pb.CodexLogin, error) {
	var login *codexLogin
	var first *pb.CodexLogin
	locked := false
	defer func() {
		if locked {
			s.unlock()
		}
	}()
	err := s.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.clk.Now()
		p, err := chatGPTProvider(ctx, tx, user, provider, now.UnixMilli())
		if err != nil {
			return err
		}
		s.mu.Lock()
		locked = true
		if s.codexLogins[provider].active() || s.codexLogouts[provider] != nil {
			return fmt.Errorf("%w: an account operation is already in progress", ErrCodexPrecondition)
		}
		c, err := s.codexAccountWorker(p)
		if err != nil {
			return err
		}
		if p.CodexAccount.State == store.CodexLoggedIn {
			return fmt.Errorf("%w: the account is signed in", ErrCodexPrecondition)
		}
		first = &pb.CodexLogin{LoginId: uuid.NewString(), State: pb.CodexLogin_STATE_STARTING}
		login = &codexLogin{conn: c, deadline: now.Add(codexCommandTimeout), attemptEnd: now.Add(codexLoginLifetime),
			history: []*pb.CodexLogin{first}, changed: make(chan struct{})}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.codexLogins[provider] = login
	login.conn.codexCommand(provider, first.GetLoginId(), pb.CodexAccountCommand_ACTION_START_LOGIN)
	go s.watchCodexDeadline(provider, login)
	return first, nil
}

func (s *Service) expireCodexLogin(provider string, l *codexLogin) {
	if l.active() && !s.clk.Now().Before(l.deadline) {
		s.cancelAndFinishCodexLogin(provider, l, pb.CodexLogin_STATE_EXPIRED, "the device-code login expired")
	}
}

// cancelAndFinishCodexLogin queues cancellation before releasing the operation.
func (s *Service) cancelAndFinishCodexLogin(provider string, l *codexLogin, state pb.CodexLogin_State, diagnostic string) {
	if s.codexCurrent(l.conn) {
		l.conn.codexCommand(provider, l.snapshot().GetLoginId(), pb.CodexAccountCommand_ACTION_CANCEL_LOGIN)
	}
	l.record(state, diagnostic)
}

func (s *Service) watchCodexDeadline(provider string, l *codexLogin) {
	for {
		s.mu.Lock()
		s.expireCodexLogin(provider, l)
		active, due, changed := l.active(), l.deadline, l.changed
		s.unlock()
		if !active {
			return
		}
		select {
		case <-changed:
		case <-clock.Until(s.clk, due):
		}
	}
}

func (s *Service) lookupCodexLogin(ctx context.Context, user, provider, id string) (*codexLogin, error) {
	if _, err := chatGPTProvider(ctx, s.cfg.Store, user, provider, s.nowMs()); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.unlock()
	l := s.codexLogins[provider]
	if l == nil || l.snapshot().GetLoginId() != id {
		return nil, store.ErrNotFound
	}
	s.expireCodexLogin(provider, l)
	return l, nil
}

func (s *Service) GetCodexLogin(ctx context.Context, user, provider, id string) (*pb.CodexLogin, error) {
	l, err := s.lookupCodexLogin(ctx, user, provider, id)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.unlock()
	return l.snapshot(), nil
}

func (s *Service) WatchCodexLogin(ctx context.Context, user, provider, id string, send func(*pb.CodexLogin) error) error {
	l, err := s.lookupCodexLogin(ctx, user, provider, id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	next := len(l.history) - 1
	for {
		snapshot, changed := l.history[next], l.changed
		s.unlock()
		if err := send(snapshot); err != nil {
			return err
		}
		if snapshot.GetState() >= pb.CodexLogin_STATE_SUCCEEDED {
			return nil
		}
		next++
		s.mu.Lock()
		for next == len(l.history) {
			s.unlock()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-changed:
			}
			s.mu.Lock()
		}
	}
}

func (s *Service) CancelCodexLogin(ctx context.Context, user, provider, id string) (*pb.CodexLogin, error) {
	l, err := s.lookupCodexLogin(ctx, user, provider, id)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.unlock()
	s.expireCodexLogin(provider, l)
	if l.active() && l.snapshot().GetState() != pb.CodexLogin_STATE_CANCELING {
		l.deadline = minTime(l.attemptEnd, s.clk.Now().Add(codexCommandTimeout))
		if !l.codeEnd.IsZero() {
			l.deadline = minTime(l.deadline, l.codeEnd)
		}
		l.conn.codexCommand(provider, id, pb.CodexAccountCommand_ACTION_CANCEL_LOGIN)
		l.record(pb.CodexLogin_STATE_CANCELING, "")
	}
	return l.snapshot(), nil
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func (s *Service) LogoutCodex(ctx context.Context, user, provider string) error {
	var op *codexLogout
	locked := false
	defer func() {
		if locked {
			s.unlock()
		}
	}()
	err := s.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.clk.Now()
		p, err := chatGPTProvider(ctx, tx, user, provider, now.UnixMilli())
		if err != nil {
			return err
		}
		held, err := tx.ProviderHasLease(ctx, provider, now.UnixMilli())
		if err != nil {
			return err
		}
		s.mu.Lock()
		locked = true
		if held || s.codexLogins[provider].active() || s.codexLogouts[provider] != nil {
			return fmt.Errorf("%w: a lease or an account operation uses the provider", ErrCodexPrecondition)
		}
		if p.CodexAccount.State == "" || p.CodexAccount.State == store.CodexNotLoggedIn {
			return nil
		}
		c, err := s.codexAccountWorker(p)
		if err != nil {
			return err
		}
		// Invalidate the last confirmation. If the command's outcome is
		// unknown, only a new account report can make this provider usable.
		if _, err := tx.SetCodexProviderReport(ctx, p, store.CodexProviderReport{Account: &p.CodexAccount}); err != nil {
			return err
		}
		op = &codexLogout{confirmed: p.CodexAccountConnID == c.id, id: uuid.NewString(), conn: c, deadline: now.Add(codexCommandTimeout), done: make(chan struct{})}
		return nil
	})
	if err != nil || op == nil {
		return err
	}
	s.codexLogouts[provider] = op
	op.conn.codexCommand(provider, op.id, pb.CodexAccountCommand_ACTION_LOGOUT)
	s.provEpoch++
	s.scanUsers(user)
	s.unlock()
	locked = false
	go func() {
		select {
		case <-op.done:
		case <-clock.Until(s.clk, op.deadline):
			s.mu.Lock()
			if s.codexLogouts[provider] == op {
				s.finishCodexLogout(provider, op, ErrCodexTimeout)
			}
			s.unlock()
			s.codexProviderChanged(user)
		}
	}()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-op.done:
		return op.err
	}
}

func (s *Service) finishCodexLogout(provider string, op *codexLogout, err error) {
	delete(s.codexLogouts, provider)
	op.err = err
	close(op.done)
}

func (s *Service) disconnectCodex(c *Conn) {
	for _, l := range s.codexLogins {
		if l.conn == c && l.active() {
			l.record(pb.CodexLogin_STATE_FAILED, "the bound worker disconnected")
		}
	}
	for id, op := range s.codexLogouts {
		if op.conn == c {
			s.finishCodexLogout(id, op, ErrCodexDisconnected)
		}
	}
}

// CodexAccountUpdate is called inline with reports to preserve receive order.
func (c *Conn) CodexAccountUpdate(ctx context.Context, u *pb.CodexAccountUpdate) {
	provider := u.GetProviderId()
	if store.CheckID("provider id", provider) != nil || store.CheckID("operation id", u.GetOperationId()) != nil {
		return
	}
	s := c.s
	s.mu.Lock()
	l, op := s.codexLogins[provider], s.codexLogouts[provider]
	if !s.codexCurrent(c) {
		s.unlock()
		return
	}
	if l.active() && l.conn == c && l.snapshot().GetLoginId() == u.GetOperationId() {
		s.expireCodexLogin(provider, l)
		if !l.active() {
			s.unlock()
			return
		}
		if code := u.GetDeviceCode(); code != nil {
			if !validCodexChallenge(code) {
				s.cancelAndFinishCodexLogin(provider, l, pb.CodexLogin_STATE_FAILED, "invalid worker update")
			} else if l.snapshot().GetState() == pb.CodexLogin_STATE_STARTING {
				l.codeEnd = s.clk.Now().Add(time.Duration(code.GetValidForMs()) * time.Millisecond)
				l.deadline = minTime(l.attemptEnd, l.codeEnd)
				s.expireCodexLogin(provider, l)
				if l.active() {
					l.publish(&pb.CodexLogin{LoginId: u.GetOperationId(), State: pb.CodexLogin_STATE_AWAITING_USER,
						VerificationUrl: code.GetVerificationUrl(), UserCode: code.GetUserCode(), ExpiresAtUnixMs: l.deadline.UnixMilli()})
				}
			}
			s.unlock()
			return
		}
		result := u.GetLoginResult()
		state, message := result.GetState(), result.GetError()
		switch {
		case state == pb.CodexLogin_STATE_FAILED && result.GetAccount() == nil && len(message) <= 1024:
			l.record(state, message)
		case state == pb.CodexLogin_STATE_CANCELED && result.GetAccount() == nil && message == "":
			l.record(state, "")
		default:
			account := providers.StoreCodexAccount(result.GetAccount())
			if state == pb.CodexLogin_STATE_SUCCEEDED && account.State == store.CodexLoggedIn && account.Validate() == nil && message == "" {
				s.unlock()
				c.completeCodexCommand(ctx, provider, l, nil, account, nil)
				return
			}
			s.cancelAndFinishCodexLogin(provider, l, pb.CodexLogin_STATE_FAILED, "invalid worker update")
		}
	} else if op != nil && op.conn == c && op.id == u.GetOperationId() {
		if result := u.GetLogoutResult(); result != nil && len(result.GetError()) <= 1024 {
			if !s.clk.Now().Before(op.deadline) {
				s.finishCodexLogout(provider, op, ErrCodexTimeout)
			} else {
				s.unlock()
				if message := result.GetError(); message != "" {
					c.completeCodexCommand(ctx, provider, nil, op, nil, fmt.Errorf("%w: %s", ErrCodexPrecondition, message))
				} else {
					c.completeCodexCommand(ctx, provider, nil, op, &store.CodexAccount{State: store.CodexNotLoggedIn}, nil)
				}
				return
			}
		}
	}
	s.unlock()
}

func (c *Conn) completeCodexCommand(ctx context.Context, provider string, l *codexLogin, op *codexLogout, account *store.CodexAccount, logoutErr error) {
	s := c.s
	locked, applied := false, false
	defer func() {
		if locked {
			s.unlock()
		}
	}()
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		p, err := chatGPTProvider(ctx, tx, c.userID, provider, s.nowMs())
		if err != nil {
			return err
		}
		s.mu.Lock()
		locked = true
		if !s.codexCurrent(c) || p.CodexWorkerID != c.workerID {
			return nil
		}
		if l != nil {
			s.expireCodexLogin(provider, l)
			if s.codexLogins[provider] != l || !l.active() {
				return nil
			}
		} else if s.codexLogouts[provider] != op || !s.clk.Now().Before(op.deadline) {
			return nil
		}
		if logoutErr != nil {
			// Restore only the confirmation that this operation invalidated.
			if !op.confirmed || p.CodexAccount.State != store.CodexLoggedIn {
				applied = true
				return nil
			}
			account = &p.CodexAccount
		}
		applied, err = tx.SetCodexProviderReport(ctx, p, store.CodexProviderReport{Account: account, ConnID: c.id})
		return err
	})
	if err == nil && applied {
		if l != nil {
			l.record(pb.CodexLogin_STATE_SUCCEEDED, "")
		} else {
			s.finishCodexLogout(provider, op, logoutErr)
		}
	}
	if locked {
		s.unlock()
		locked = false
	}
	if applied && err == nil {
		s.codexProviderChanged(c.userID)
	}
}

func validCodexChallenge(c *pb.CodexAccountUpdate_DeviceCode) bool {
	if len(c.GetVerificationUrl()) > 2048 || len(c.GetUserCode()) == 0 || len(c.GetUserCode()) > 256 ||
		c.GetValidForMs() > uint32(codexLoginLifetime.Milliseconds()) {
		return false
	}
	u, err := url.Parse(c.GetVerificationUrl())
	return err == nil && strings.EqualFold(u.Scheme, "https") && u.Hostname() != "" && u.User == nil
}

// Wake queued sessions for observations and account operations without
// asking workers to rediscover the same configuration.
func (s *Service) codexProviderChanged(user string) {
	s.mu.Lock()
	defer s.unlock()
	s.provEpoch++
	s.scanUsers(user)
}

func (s *Service) replaceCodexAttachment(c *Conn) {
	if c.seq < s.codexAttachment[c.workerID] {
		return
	}
	s.codexAttachment[c.workerID] = c.seq
	for _, old := range s.conns {
		if old != c && old.workerID == c.workerID {
			s.disconnectCodex(old)
		}
	}
}
