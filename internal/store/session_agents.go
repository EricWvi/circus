package store

import (
	"context"
	"errors"
)

const MaxBusyAgents = 8

var ErrSessionNameTaken = errors.New("store: session name is already taken in this project")

// AgentInfo holds the lifecycle and workspace of a child session.
type AgentInfo struct {
	Path            string
	ShutdownAt      int64
	Fast            *FastState
	CodexThreadLost bool
}

// FastMode is the mode reported by the CLI. Values match the wire enum.
type FastMode int32

const (
	FastUnspecified FastMode = iota
	FastOn
	FastOff
	FastCooldown
)

const MaxFastReasonBytes = 64

// FastState is the CLI's reported mode and opaque disabled reason.
type FastState struct {
	State  FastMode
	Reason string
}

type SessionAgentOps interface {
	AgentTurnRange(context.Context, string, int64) (int64, int64, TurnOutcome, error)
	// GetProjectNamedSession includes sessions marked deleting so callers can
	// apply their operation's deletion policy.
	GetProjectNamedSession(context.Context, string, string, int64) (Session, error)
	SessionCLIAlive(ctx context.Context, id string, now int64) (bool, error)
	ListTeamSessions(ctx context.Context, project, caller string, includeArchived bool, limit int) ([]string, int, error)
	ListTeamBusyAgents(ctx context.Context, parent string) ([]TeamBusyAgent, error)
	GetAgentSession(context.Context, string, string, int64) (Session, error)
	SendAgentInput(context.Context, Session, string, Input, bool) (InputSubmitted, error)
	ShutdownAgent(context.Context, Session, int64) (int64, error)
	RecordAgentStartFailure(context.Context, Session, int64, int64) (bool, error)
}

type TeamBusyAgent struct {
	ID, Name string
	State    SessionState

	IssueNumbers []uint64
	MoreIssues   uint32
}
