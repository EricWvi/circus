package codextunnel_test

import (
	"log/slog"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/codextunnel"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
)

func TestCodexRelayStopsForwardingAfterAgentShutdown(t *testing.T) {
	codextunnel.AssertAgentShutdownFencesData(t, func(db store.Store, clk *clock.Fake, relay *codextunnel.Relay, user string, fence store.Fence) {
		ctx := t.Context()
		bus := sessions.NewBus(sessions.DefaultBusOptions())
		logger := slog.New(slog.DiscardHandler)
		svc, err := sessions.New(sessions.Config{Store: db, Bus: bus, Clock: clk, InstanceID: "test", Logger: logger,
			CodexLeaseChanged: relay.LeaseChanged})
		if err != nil {
			t.Fatal(err)
		}
		agents := webapi.NewAgentService(webapi.AgentConfig{Store: db, Bus: bus, Clock: clk, Sessions: svc, Logger: logger})
		shutdown := &pb.AgentRequest{Op: &pb.AgentRequest_Shutdown_{Shutdown: &pb.AgentRequest_Shutdown{Name: "child"}}}
		if reply := agents.LinkAgent(ctx, ctx, user, fence, shutdown, nil, 1, 1<<20); reply.GetOk() == nil {
			t.Fatalf("shutdown reply = %v", reply)
		}
	})
}
