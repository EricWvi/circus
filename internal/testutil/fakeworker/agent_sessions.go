package fakeworker

import (
	"context"
	"errors"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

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
