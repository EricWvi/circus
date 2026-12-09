package fakeworker

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

var errFakeTunnelLost = errors.New("fake Codex tunnel closed")

// fakeTunnel is shared by the fake worker's sessions on the same device.
// It sends one small request at a time and retains that frame across rebind.
type fakeTunnel struct {
	slot                                                chan struct{}
	id                                                  string
	c                                                   *wc.Client
	in                                                  <-chan *pb.WorkerDownlink
	unsubscribe                                         func()
	opened, credit, initialized, attempted, established bool
	sent, received                                      uint64
}

func (s *session) exerciseCodexTunnel() error {
	w := s.w
	device := s.codexDeviceID
	w.mu.Lock()
	t := w.tunnels[device]
	if t == nil {
		t = &fakeTunnel{slot: make(chan struct{}, 1)}
		w.tunnels[device] = t
	}
	w.mu.Unlock()
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
	defer cancel()
	select {
	case t.slot <- struct{}{}:
		defer func() { <-t.slot }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if !t.initialized {
		for _, method := range []string{"initialize", "initialized"} {
			if err := w.echoCodex(ctx, t, device, method); err != nil {
				t.reset(ctx)
				return err
			}
		}
		t.initialized = true
	}
	if err := w.echoCodex(ctx, t, device, "exec/echo"); err != nil {
		t.reset(ctx)
		return err
	}
	return nil
}

func (t *fakeTunnel) reset(ctx context.Context) {
	if t.c != nil {
		_ = t.c.SendRaw(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexTunnelClose{CodexTunnelClose: &pb.CodexTunnelClose{
			TunnelId: t.id, Reason: pb.CodexTunnelClose_REASON_WORKER_RESET,
		}}})
		t.unsubscribe()
	}
	t.id, t.c, t.in, t.unsubscribe = "", nil, nil, nil
	t.opened, t.credit, t.initialized, t.attempted, t.established = false, false, false, false, false
	t.sent, t.received = 0, 0
}

func (w *worker) echoCodex(ctx context.Context, t *fakeTunnel, device, method string) error {
	if t.id == "" {
		t.id = uuid.NewString()
	}
	seq := t.sent + 1
	data := fmt.Appendf(nil, `{"jsonrpc":"2.0","id":%d,"method":%q}`, seq, method)
	frame := &pb.CodexTunnelData{TunnelId: t.id, Seq: seq, Data: data, EndOfMessage: true}
	sent := false
	for ctx.Err() == nil {
		link, err := w.connection(ctx)
		if err != nil {
			return err
		}
		reattach := t.attempted
		if t.c != link.c {
			if t.unsubscribe != nil {
				t.unsubscribe()
			}
			t.opened, t.credit = false, false
			t.c = link.c
			t.in, t.unsubscribe = link.c.TunnelInbox(t.id)
		}
		if !t.opened {
			o := &pb.CodexTunnelOpen{TunnelId: t.id, DeviceId: device, Version: "0.172.0",
				Artifacts: []*pb.CodexTunnelOpen_Artifact{{
					Platform: "linux-x64", NpmPackage: "@openai/codex-linux-x64",
					TarballPath: "/@openai/codex-linux-x64/-/codex-linux-x64.tgz",
					Integrity:   "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64)), BinaryPath: "vendor/bin/codex",
				}}}
			if reattach {
				o.ReceivedSeq = new(t.received)
			}
			op, err := t.c.Open(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexTunnelOpen{CodexTunnelOpen: o}})
			if err != nil {
				return err
			}
			t.attempted = true
			reply, err := op.Next(ctx)
			op.Abandon()
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				continue
			}
			result := reply.GetCodexTunnelOpenResult()
			if opened := result.GetOpened(); opened != nil {
				t.opened, t.established = true, true
				sent = opened.ReceivedSeq >= seq
			} else if result.GetRejected().GetCode() == pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE {
				if !w.sleep(ctx, 50*time.Millisecond) {
					return ctx.Err()
				}
				continue
			} else if result.GetRejected().GetCode() == pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST && !t.established {
				t.reset(ctx)
				t.id = uuid.NewString()
				frame.TunnelId = t.id
				continue
			} else {
				return fmt.Errorf("%w: %s", errFakeTunnelLost, result.GetRejected().GetCode())
			}
		}
		if !sent && t.credit {
			t.credit = false
			t.sent = seq
			if err := t.c.SendRaw(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexTunnelData{CodexTunnelData: frame}}); err != nil {
				t.opened = false
				continue
			}
			sent = true
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.c.Done():
			t.opened, t.credit = false, false
		case msg := <-t.in:
			switch {
			case msg.GetCodexTunnelCredit() != nil:
				t.credit = true
			case msg.GetCodexTunnelSuspended() != nil:
				t.opened, t.credit = false, false
			case msg.GetCodexTunnelClose().GetReason() == pb.CodexTunnelClose_REASON_LEASE_ENDED:
				t.opened, t.credit = false, false
			case msg.GetCodexTunnelClose() != nil:
				return fmt.Errorf("%w: %s", errFakeTunnelLost, msg.GetCodexTunnelClose().GetReason())
			case msg.GetCodexTunnelData() != nil:
				echo := msg.GetCodexTunnelData()
				if !echo.EndOfMessage || echo.Seq > seq || echo.Seq == seq && !bytes.Equal(echo.Data, data) {
					return errors.New("unexpected fake Codex echo")
				}
				t.received = max(t.received, echo.Seq)
				ack := &pb.CodexTunnelAck{TunnelId: t.id, ReceivedSeq: t.received}
				_ = t.c.SendRaw(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexTunnelAck{CodexTunnelAck: ack}})
				if echo.Seq == seq {
					return nil
				}
			}
		}
	}
	return ctx.Err()
}
