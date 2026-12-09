package codextunnel

import (
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

func (e *Endpoint) send(m proto.Message, request uint64, reservation *wire.TunnelReservation) (<-chan struct{}, error) {
	return e.Link.SendTunnel(e.envelope(m, request), reservation)
}

func (e *Endpoint) envelope(m proto.Message, request uint64) proto.Message {
	if e.Worker {
		out := &pb.WorkerDownlink{RequestId: request}
		switch v := m.(type) {
		case *pb.CodexTunnelOpenResult:
			out.Payload = &pb.WorkerDownlink_CodexTunnelOpenResult{CodexTunnelOpenResult: v}
		case *pb.CodexTunnelData:
			out.Payload = &pb.WorkerDownlink_CodexTunnelData{CodexTunnelData: v}
		case *pb.CodexTunnelAck:
			out.Payload = &pb.WorkerDownlink_CodexTunnelAck{CodexTunnelAck: v}
		case *pb.CodexTunnelCredit:
			out.Payload = &pb.WorkerDownlink_CodexTunnelCredit{CodexTunnelCredit: v}
		case *pb.CodexTunnelSuspended:
			out.Payload = &pb.WorkerDownlink_CodexTunnelSuspended{CodexTunnelSuspended: v}
		case *pb.CodexTunnelClose:
			out.Payload = &pb.WorkerDownlink_CodexTunnelClose{CodexTunnelClose: v}
		}
		return out
	}
	out := &pb.DaemonDownlink{}
	switch v := m.(type) {
	case *pb.OpenCodexTunnel:
		out.Payload = &pb.DaemonDownlink_OpenCodexTunnel{OpenCodexTunnel: v}
	case *pb.CodexTunnelData:
		out.Payload = &pb.DaemonDownlink_CodexTunnelData{CodexTunnelData: v}
	case *pb.CodexTunnelAck:
		out.Payload = &pb.DaemonDownlink_CodexTunnelAck{CodexTunnelAck: v}
	case *pb.CodexTunnelCredit:
		out.Payload = &pb.DaemonDownlink_CodexTunnelCredit{CodexTunnelCredit: v}
	case *pb.CodexTunnelSuspended:
		out.Payload = &pb.DaemonDownlink_CodexTunnelSuspended{CodexTunnelSuspended: v}
	case *pb.CodexTunnelClose:
		out.Payload = &pb.DaemonDownlink_CodexTunnelClose{CodexTunnelClose: v}
	}
	return out
}
