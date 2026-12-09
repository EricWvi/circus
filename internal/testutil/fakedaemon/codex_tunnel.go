// Package fakedaemon supplies protocol peers for tests of the control plane.
package fakedaemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

// CodexEcho echoes small JSON-RPC messages. Retain it across link reconnects
// and call Handle from one receive loop at a time.
type CodexEcho struct {
	DeviceID string
	Echoed   func([]byte)
	streams  map[string]*echoStream
}

type echoStream struct {
	worker, boot          string
	active, credit        bool
	received, sent, acked uint64
	pending               map[uint64]*pb.CodexTunnelData
}

// Handle consumes the tunnel envelopes, returning false for other traffic.
func (p *CodexEcho) Handle(ctx context.Context, m *pb.DaemonDownlink, send func(context.Context, proto.Message) error) (bool, error) {
	if p.streams == nil {
		p.streams = make(map[string]*echoStream)
	}
	if order := m.GetOpenCodexTunnel(); order != nil {
		o := order.GetOpen()
		id := o.GetTunnelId()
		result := &pb.CodexTunnelOpenResult{TunnelId: id}
		t := p.streams[id]
		var code pb.CodexTunnelOpenResult_Rejected_Code
		switch {
		case o.GetDeviceId() != p.DeviceID:
			code = pb.CodexTunnelOpenResult_Rejected_CODE_INVALID
		case o.ReceivedSeq != nil:
			switch {
			case t == nil:
				code = pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST
			case t.worker != order.WorkerId || t.boot != order.WorkerBootId || *o.ReceivedSeq < t.acked || *o.ReceivedSeq > t.sent:
				code = pb.CodexTunnelOpenResult_Rejected_CODE_INVALID
			default:
				t.acked = *o.ReceivedSeq
				maps.DeleteFunc(t.pending, func(seq uint64, _ *pb.CodexTunnelData) bool { return seq <= t.acked })
			}
		case t != nil:
			code = pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT
		default:
			t = &echoStream{worker: order.WorkerId, boot: order.WorkerBootId, pending: make(map[uint64]*pb.CodexTunnelData)}
			p.streams[id] = t
		}
		if code != 0 {
			result.Result = &pb.CodexTunnelOpenResult_Rejected_{Rejected: &pb.CodexTunnelOpenResult_Rejected{Code: code}}
		} else {
			t.active, t.credit, t.sent = true, false, t.acked
			result.Result = &pb.CodexTunnelOpenResult_Opened_{Opened: &pb.CodexTunnelOpenResult_Opened{
				Attached: o.ReceivedSeq != nil, ReceivedSeq: t.received,
			}}
		}
		return true, send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelOpenResult{CodexTunnelOpenResult: result}})
	}
	switch {
	case m.GetCodexTunnelSuspended() != nil:
		if t := p.streams[m.GetCodexTunnelSuspended().GetTunnelId()]; t != nil {
			t.active, t.credit = false, false
		}
	case m.GetCodexTunnelClose() != nil:
		close := m.GetCodexTunnelClose()
		if close.Reason == pb.CodexTunnelClose_REASON_LEASE_ENDED {
			if t := p.streams[close.TunnelId]; t != nil {
				t.active, t.credit = false, false
			}
		} else {
			delete(p.streams, close.TunnelId)
		}
	case m.GetCodexTunnelAck() != nil:
		ack := m.GetCodexTunnelAck()
		if t := p.streams[ack.TunnelId]; t != nil && t.active && ack.ReceivedSeq <= t.sent {
			t.acked = max(t.acked, ack.ReceivedSeq)
			maps.DeleteFunc(t.pending, func(seq uint64, _ *pb.CodexTunnelData) bool { return seq <= t.acked })
		}
	case m.GetCodexTunnelCredit() != nil:
		if t := p.streams[m.GetCodexTunnelCredit().GetTunnelId()]; t != nil && t.active {
			t.credit = true
			return true, t.flush(ctx, send)
		}
	case m.GetCodexTunnelData() != nil:
		d := m.GetCodexTunnelData()
		t := p.streams[d.TunnelId]
		if t == nil || !t.active {
			return true, nil
		}
		if d.Seq > t.received {
			if len(t.pending) == 64 || d.Seq != t.received+1 || !d.EndOfMessage ||
				len(d.Data) == 0 || d.Data[0] != '{' || bytes.ContainsAny(d.Data, "\r\n") || !json.Valid(d.Data) {
				return true, fmt.Errorf("fake daemon: invalid echo input at sequence %d", d.Seq)
			}
			t.received = d.Seq
			t.pending[d.Seq] = d
			if p.Echoed != nil {
				p.Echoed(d.Data)
			}
		}
		ack := &pb.CodexTunnelAck{TunnelId: d.TunnelId, ReceivedSeq: t.received}
		if err := send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelAck{CodexTunnelAck: ack}}); err != nil {
			return true, err
		}
		return true, t.flush(ctx, send)
	default:
		return false, nil
	}
	return true, nil
}

func (t *echoStream) flush(ctx context.Context, send func(context.Context, proto.Message) error) error {
	d := t.pending[t.sent+1]
	if !t.credit || d == nil {
		return nil
	}
	t.credit = false
	t.sent++
	return send(ctx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_CodexTunnelData{CodexTunnelData: d}})
}
