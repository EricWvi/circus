package fakeworker

import (
	"context"
	"errors"
	"fmt"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// /fake agent takes an AgentRequest as JSON and records the AgentReply as
// the turn result.
func (s *session) scriptAgent(t *turn, arg string) error {
	text, err := s.agentScriptReply(arg)
	if err != nil {
		return err
	}
	return s.stream(t, text, s.w.opts.StreamDelay, plainText)
}

func (s *session) agentScriptReply(arg string) (string, error) {
	request := &pb.AgentRequest{}
	if err := protojson.Unmarshal([]byte(arg), request); err != nil {
		return "", fmt.Errorf("decode agent request: %w", err)
	}
	if s.isAgent {
		return "Agent and collaboration tools are unavailable in this session.", nil
	}
	switch request.GetOp().(type) {
	case *pb.AgentRequest_Create_, *pb.AgentRequest_Send_, *pb.AgentRequest_Stop_,
		*pb.AgentRequest_Shutdown_, *pb.AgentRequest_List_, *pb.AgentRequest_Usage_:
		if !s.orchestrator {
			return "This session does not run agents.", nil
		}
	}
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
	defer cancel()
	reply, err := s.agentRequest(ctx, request)
	if err != nil {
		return "", err
	}
	result, err := protojson.Marshal(reply)
	return string(result), err
}

// AgentRequester sends any AgentRequest using the fake worker's live lease.
type AgentRequester func(context.Context, *pb.AgentRequest) (*pb.AgentReply, error)

func (s *session) agentRequest(ctx context.Context, request *pb.AgentRequest) (*pb.AgentReply, error) {
	s.w.mu.Lock()
	link, epoch := s.w.link, s.epoch
	s.w.mu.Unlock()
	if link == nil || epoch == 0 {
		return nil, errors.New("fakeworker: agent operation needs a connected lease")
	}
	copy := proto.CloneOf(request)
	copy.SessionId, copy.Epoch = s.id, epoch
	return link.c.Agent(ctx, copy)
}
