package webapi

import (
	"context"
	"errors"
	"fmt"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

func (a *AgentService) team(ctx context.Context, tx store.Ops, caller store.Session, archived bool, now int64, rid uint64, limit int) (*pb.AgentReply, error) {
	ids, total, err := tx.ListTeamSessions(ctx, caller.ProjectID, caller.ID, archived, 100)
	if err != nil {
		return nil, err
	}
	team := &pb.AgentReply_Team{OmittedSessions: uint32(total)}
	reply := &pb.AgentReply{Result: &pb.AgentReply_Team_{Team: team}}
	envelope := &pb.WorkerDownlink{RequestId: rid, Payload: &pb.WorkerDownlink_AgentReply{AgentReply: reply}}
	for _, id := range ids {
		entry, err := a.teamEntry(ctx, tx, id, caller.ID, now)
		if err != nil {
			return nil, err
		}
		team.Sessions = append(team.Sessions, entry)
		team.OmittedSessions--
		if _, err := wire.Charge(envelope, min(512<<10, limit)); err != nil {
			team.Sessions = team.Sessions[:len(team.Sessions)-1]
			team.OmittedSessions++
			break
		}
	}
	if len(team.Sessions) == 0 {
		return nil, agentRejection{pb.AgentReply_Rejected_CODE_LIMIT, "the caller entry exceeds the team reply limit"}
	}
	return reply, nil
}

func (a *AgentService) teamEntry(ctx context.Context, tx store.Ops, id, caller string, now int64) (*pb.AgentReply_Team_Entry, error) {
	s, err := tx.GetSession(ctx, id, now)
	if err != nil {
		return nil, err
	}
	alive, err := tx.SessionCLIAlive(ctx, id, now)
	if err != nil {
		return nil, err
	}
	user, err := tx.GetUser(ctx, s.UserID)
	if err != nil {
		return nil, err
	}
	dir, err := sessions.DefaultStartDirectory(ctx, tx, s)
	if err != nil {
		return nil, err
	}
	busy, err := tx.ListTeamBusyAgents(ctx, id)
	if err != nil {
		return nil, err
	}
	entry := &pb.AgentReply_Team_Entry{SessionId: id, Name: s.Name, UserDisplayName: user.DisplayName,
		State: protoState(s.State), QueueReason: a.queueReason(s.State, id), Archived: s.ArchivedAt != 0,
		CliAlive: alive, StartDirectory: dir, LastActivityAtUnixMs: s.LastActivityAt, IsCaller: id == caller}
	for _, agent := range busy {
		entry.BusyAgents = append(entry.BusyAgents, &pb.AgentReply_Team_BusyAgent{Name: agent.Name,
			State: protoState(agent.State), QueueReason: a.queueReason(agent.State, agent.ID), Preparing: agent.Preparing,
			IssueNumbers: agent.IssueNumbers, MoreIssues: agent.MoreIssues})
	}
	return entry, nil
}

func (a *AgentService) queueReason(state store.SessionState, id string) pb.QueueReason {
	if state == store.SessionQueued {
		return a.cfg.Sessions.QueueReason(id)
	}
	return pb.QueueReason_QUEUE_REASON_UNSPECIFIED
}

var peerUserEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

func (a *AgentService) sendPeer(ctx context.Context, tx store.Ops, caller store.Session, req *pb.AgentRequest_SendPeer, now int64) (*pb.AgentReply, string, bool, error) {
	target, err := tx.GetProjectNamedSession(ctx, caller.ProjectID, req.GetName(), now)
	missing := agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf("no other main session named %s in this project", req.GetName())}
	if errors.Is(err, store.ErrNotFound) {
		return nil, "", false, missing
	}
	if err != nil {
		return nil, "", false, err
	}
	switch {
	case target.ID == caller.ID || target.ParentSessionID != "":
		return nil, "", false, missing
	case target.Deleting:
		return nil, "", false, agentRejection{pb.AgentReply_Rejected_CODE_DELETING, fmt.Sprintf("session %s is being deleted", target.Name)}
	case target.ArchivedAt != 0:
		return nil, "", false, agentRejection{pb.AgentReply_Rejected_CODE_ARCHIVED, fmt.Sprintf("session %s is archived; no message was sent", target.Name)}
	case target.State == store.SessionReadOnly:
		return nil, "", false, agentRejection{pb.AgentReply_Rejected_CODE_SHUT_DOWN, fmt.Sprintf("session %s is read-only because its transcript is full", target.Name)}
	}
	user, err := tx.GetUser(ctx, caller.UserID)
	if err != nil {
		return nil, "", false, err
	}
	text := fmt.Sprintf("<peer-notification>\n<name>%s</name>\n<user>%s</user>\n"+
		"This is from another main session talking with its own user, not yours.\n"+
		"<message>%s</message>\n</peer-notification>", caller.Name, peerUserEscaper.Replace(user.DisplayName), req.GetText())
	in, err := agentInput(target.ID, text, false, now)
	if err != nil {
		return nil, "", false, err
	}
	in.Kind, in.Note = store.InputNote, "peer_message"
	sent := &pb.AgentReply_PeerSent{State: protoState(target.State), QueueReason: a.queueReason(target.State, target.ID)}
	held := target.PeerTurnCount >= store.MaxPeerTurns
	blocked := target.State == store.SessionBroken || target.WorkspaceBlocked
	if !held && !blocked {
		blocked, err = a.cfg.Sessions.StorageFull(ctx, tx, target.UserID, now)
		if err != nil {
			return nil, "", false, err
		}
	}
	earlier, err := tx.PeerInputBacklog(ctx, target.ID, len(in.Text))
	if err != nil {
		return nil, "", false, err
	}
	switch {
	case held:
		sent.HoldReason = pb.AgentReply_PeerSent_HOLD_REASON_PEER_TURN_LIMIT
	case blocked:
		sent.HoldReason = pb.AgentReply_PeerSent_HOLD_REASON_TARGET_STATE
	case earlier:
		sent.HoldReason = pb.AgentReply_PeerSent_HOLD_REASON_EARLIER_INPUTS
	case target.State == store.SessionQueued:
		sent.HoldReason = pb.AgentReply_PeerSent_HOLD_REASON_TARGET_STATE
	case target.State == store.SessionRunning:
		sent.Disposition = pb.AgentReply_PeerSent_DISPOSITION_RUNNING_TURN
	default:
		sent.Disposition = pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN
	}
	if sent.HoldReason != pb.AgentReply_PeerSent_HOLD_REASON_UNSPECIFIED {
		sent.Disposition = pb.AgentReply_PeerSent_DISPOSITION_HELD
	}
	if _, err := tx.SubmitInput(ctx, in); err != nil {
		return nil, "", false, err
	}
	return &pb.AgentReply{Result: &pb.AgentReply_PeerSent_{PeerSent: sent}}, target.ID, !held && target.State != store.SessionBroken, nil
}
