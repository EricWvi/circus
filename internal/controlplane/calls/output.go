package calls

import (
	"encoding/json"
	"errors"
	"strings"
	"sync"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

type outputRoute struct {
	target                 gateway.Target
	user, session, toolUse string
	retry                  bool
}

// Each new stream requests a fresh snapshot. Only the last departure
// withdraws interest. Sessions without device calls never wait on the store.
func (r *router) WatchOutput(sessionID string) func() {
	r.changeWatchers(sessionID, 1)
	return sync.OnceFunc(func() { r.changeWatchers(sessionID, -1) })
}

func (r *router) watching(sessionID string) bool {
	r.watchMu.Lock()
	defer r.watchMu.Unlock()
	return r.watchers[sessionID] > 0
}

func (r *router) changeWatchers(sessionID string, delta int) {
	r.watchMu.Lock()
	r.watchers[sessionID] += delta
	wanted := r.watchers[sessionID] > 0
	if !wanted {
		delete(r.watchers, sessionID)
	}
	send := false
	if delta > 0 || !wanted {
		for _, route := range r.outputs {
			if route.session == sessionID {
				send = true
				break
			}
		}
	}
	r.watchMu.Unlock()
	if !send {
		return
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	// Another stream may have come or gone while we waited for admission.
	if r.watching(sessionID) != wanted {
		return
	}
	for id, route := range r.outputs {
		if route.session == sessionID {
			r.sendOutputWanted(route, id, wanted)
		}
	}
}

func (r *router) forgetOutput(id string) {
	if _, ok := r.outputs[id]; ok {
		r.watchMu.Lock()
		delete(r.outputs, id)
		r.watchMu.Unlock()
	}
}

// Called after DispatchCall and when a same-boot query finds the command
// still running. The daemon forgets interest when its connection ends.
func (r *router) trackOutput(c store.Call, conn gateway.Connection) {
	if r.config.Ephemeral == nil || c.Tool != "bash" || c.ToolUseID == "" || store.IsOutputSample(c.Tool, c.ToolUseID) {
		return
	}
	if old, ok := r.outputs[c.CallID]; ok && old.target == conn.Target {
		return
	}
	route := outputRoute{target: conn.Target, user: strings.Clone(c.UserID),
		session: strings.Clone(c.SessionID), toolUse: strings.Clone(c.ToolUseID)}
	r.watchMu.Lock()
	r.outputs[strings.Clone(c.CallID)] = route
	wanted := r.watchers[c.SessionID] > 0
	r.watchMu.Unlock()
	if wanted {
		r.sendOutputWanted(route, c.CallID, true)
	}
}

func (r *router) sendOutputWanted(route outputRoute, id string, wanted bool) {
	err := r.config.Sender.Deliver(r.ctx, route.target, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_CallOutputWanted{
		CallOutputWanted: &pb.CallOutputWanted{CallId: id, Wanted: wanted},
	}})
	// The sweep retries only the latest state. Other failures (including a
	// disconnect) are recovered by the next connection's running status.
	route.retry = errors.Is(err, wire.ErrBusy)
	r.watchMu.Lock()
	r.outputs[id] = route
	r.watchMu.Unlock()
}

// OnCallOutput uses only dispatch metadata. A late frame, or one from a
// different device, boot or connection, cannot reach a session.
func (r *router) OnCallOutput(conn gateway.Connection, out *pb.CallOutput) {
	if out.GetTotalBytes() == 0 || len(out.Output) > 8<<10 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	route, ok := r.outputs[out.CallId]
	if !ok || route.target != conn.Target || route.user != conn.UserID || !r.watching(route.session) {
		return
	}
	payload, _ := json.Marshal(struct {
		ToolUseID  string `json:"tool_use_id"`
		Output     string `json:"output"`
		TotalBytes uint64 `json:"total_bytes,string"`
		Truncated  bool   `json:"truncated"`
	}{route.toolUse, out.Output, out.TotalBytes, out.Truncated})
	r.config.Ephemeral(route.session, &pb.SessionEvent{TsUnixMs: r.config.Clock.Now().UnixMilli(),
		Kind: pb.SessionEvent_KIND_TOOL_OUTPUT, Ephemeral: true, PayloadJson: string(payload)})
}
