package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	MaxBusyAgents        = 8
	MaxAgentPreparations = 64
)

var ErrSessionNameTaken = errors.New("store: session name is already taken in this project")

// AgentInfo holds the fixed provider and the lifecycle and workspace of a child session.
type AgentInfo struct {
	ProviderID, Path, Branch, BaseCommit string
	SharedDirectory, Preparing           bool
	ShutdownAt                           int64
}

// AgentPreparation preserves the exact request across device and server reconnects.
type AgentPreparation struct {
	SessionID, Dir, Base, SetupScript, CallID, ResumeJobID string
	LostAttempts                                           int
	NextAttemptAt, RetryDelayMS                            int64
	SlotHeld                                               bool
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
	PutAgentPreparation(context.Context, AgentPreparation) error
	GetAgentPreparation(context.Context, string) (AgentPreparation, error)
	HoldAgentPreparationSlot(context.Context, string) (bool, error)
	FinishAgentPreparation(context.Context, Session, AgentInfo, string, bool, bool, int64) error
	FailAgentPreparation(context.Context, Session, string, int64) error
	RecordAgentSetupFailure(context.Context, Session, string, int64) (bool, error)
}

type TeamBusyAgent struct {
	ID, Name     string
	State        SessionState
	Preparing    bool
	IssueNumbers []uint64
	MoreIssues   uint32
}

// AgentNoteResult bounds result text before it is put in a notification.
func AgentNoteResult(result string) string {
	const resultLimit = 8 << 10
	result = strings.ToValidUTF8(result, "�")
	if len(result) > resultLimit {
		cut := resultLimit
		for !utf8.RuneStart(result[cut]) {
			cut--
		}
		result = fmt.Sprintf("%s\n[truncated: %d more bytes; session_read shows the whole turn]", result[:cut], len(result)-cut)
	}
	return result
}

// AgentNote formats a turn or setup outcome for the main session.
func AgentNote(name, status, result string) string {
	return fmt.Sprintf("<agent-notification>\n<name>%s</name>\n<status>%s</status>\n<result>%s</result>\n</agent-notification>", name, status, result)
}

const WorktreeSessionPrefix = "worktree-"
