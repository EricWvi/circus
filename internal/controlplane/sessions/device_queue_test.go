package sessions_test

import (
	"sync/atomic"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestRemoteDeviceOfflineQueuesUntilAttachment(t *testing.T) {
	var online atomic.Bool
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.DeviceAttached = func(string) bool { return online.Load() }
	})
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.session("remote", -1)
	f.localSession("local", near)
	c := f.dial(near, "worker-boot")
	ev := f.attach(c, 2)
	f.input("remote", "pending", store.InputNormal)
	f.waitReason("remote", pb.QueueReason_QUEUE_REASON_DEVICE_OFFLINE)
	noEvent(t, ev)

	// Local work can use the same worker while the remote device is offline.
	f.input("local", "ready", store.InputNormal)
	offerTo(t, ev, "local")
	acquire(t, c, "local")

	online.Store(true)
	f.svc.DeviceLinksChanged(f.user.ID)
	offerTo(t, ev, "remote")
	// A previously delivered Offer cannot admit an offline remote session.
	online.Store(false)
	r := call(t, c, wc.Acquire("remote", true))
	if r.GetRejected().GetCode() != pb.SessionReply_Rejected_CODE_NOT_OFFERED {
		t.Fatalf("acquiring offline remote session from a stale offer: %v", r)
	}
	f.waitReason("remote", pb.QueueReason_QUEUE_REASON_DEVICE_OFFLINE)
	online.Store(true)
	f.svc.DeviceLinksChanged(f.user.ID)
	offerTo(t, ev, "remote")
	acquire(t, c, "remote")
}
