package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *faultyOps) GetProjectNamedSession(ctx context.Context, project, name string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetProjectNamedSession(ctx, project, name, now); return err })
	return
}

func (o *faultyOps) GetAgentSession(ctx context.Context, parent, name string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetAgentSession(ctx, parent, name, now); return err })
	return v, err
}

func (o *faultyOps) SendAgentInput(ctx context.Context, agent store.Session, sender string, in store.Input, first bool) (v store.InputSubmitted, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.SendAgentInput(ctx, agent, sender, in, first); return err })
	return v, err
}

func (o *faultyOps) ShutdownAgent(ctx context.Context, agent store.Session, now int64) (v int64, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ShutdownAgent(ctx, agent, now); return err })
	return v, err
}

func (o *faultyOps) PutAgentPreparation(ctx context.Context, p store.AgentPreparation) error {
	return o.write(ctx, func(x store.Ops) error { return x.PutAgentPreparation(ctx, p) })
}

func (o *faultyOps) GetAgentPreparation(ctx context.Context, id string) (v store.AgentPreparation, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetAgentPreparation(ctx, id); return err })
	return v, err
}

func (o *faultyOps) FinishAgentPreparation(ctx context.Context, agent store.Session, info store.AgentInfo, pin string, local, derived bool, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.FinishAgentPreparation(ctx, agent, info, pin, local, derived, now) })
}

func (o *faultyOps) FailAgentPreparation(ctx context.Context, agent store.Session, note string, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.FailAgentPreparation(ctx, agent, note, now) })
}

func (o *faultyOps) AgentTurnRange(ctx context.Context, sessionID string, turn int64) (start, end int64, outcome store.TurnOutcome, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		start, end, outcome, err = x.AgentTurnRange(ctx, sessionID, turn)
		return err
	})
	return start, end, outcome, err
}

func (o *faultyOps) SessionCLIAlive(ctx context.Context, id string, now int64) (v bool, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.SessionCLIAlive(ctx, id, now); return err })
	return
}

func (o *faultyOps) ListTeamSessions(ctx context.Context, project, caller string, archived bool, limit int) (v []string, total int, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		v, total, err = x.ListTeamSessions(ctx, project, caller, archived, limit)
		return err
	})
	return
}

func (o *faultyOps) ListTeamBusyAgents(ctx context.Context, parent string) (v []store.TeamBusyAgent, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListTeamBusyAgents(ctx, parent); return err })
	return
}
