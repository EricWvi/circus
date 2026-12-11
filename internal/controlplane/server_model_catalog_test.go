package controlplane_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

// attachModelCatalog publishes an already recorded model through a live
// attachment without running any sessions.
func (h *harness) attachModelCatalog(t *testing.T, ctx context.Context, workerID, token string) func() {
	t.Helper()
	c, err := wc.Dial(ctx, wc.Options{URL: h.base, PrincipalID: workerID, Token: token, BootID: uuid.Must(uuid.NewV7()).String()})
	checkAgentTest(t, err)
	closeLink := func() { _ = c.Close() }
	t.Cleanup(closeLink)
	events, err := c.Attach(ctx, &pb.Attach{MaxSessions: 1, Agents: wc.ClaudeInstalled()})
	checkAgentTest(t, err)
	hint, err := events.NextEvent(ctx)
	checkAgentTest(t, err)
	if hint.GetAgentsWanted() == nil {
		t.Fatalf("catalog worker attachment = %v", hint)
	}
	return closeLink
}

func (h *harness) addModelCatalog(t *testing.T, ctx context.Context, browser *http.Client, owner string) {
	t.Helper()
	now := time.Now()
	token, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, now)
	checkAgentTest(t, err)
	worker, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: "catalog", MachineID: "catalog"}, now)
	checkAgentTest(t, err)
	provider := providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(browser, h.base),
		circusv1connect.NewMachineServiceClient(browser, h.base), "Catalog", worker.Identity.ID)
	providertest.Report(ctx, t, h.st, owner, worker.Identity.ID, provider, providertest.Model)
	h.attachModelCatalog(t, ctx, worker.Identity.ID, worker.Token)
}
