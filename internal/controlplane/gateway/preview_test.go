package gateway

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
)

func TestPreviewTotalCap(t *testing.T) {
	const limit = 20 << 20
	data := make([]byte, 192<<10)
	// The entire file is larger than the preview limit. Its declared size
	// must not authorize a final chunk that crosses the limit.
	for _, extra := range []int{0, 1} {
		var q pendingQuery
		p := &pb.SessionFilePreview{SizeBytes: limit + 1, Data: data, More: true}
		off := 0
		for off+len(data) < limit {
			p.Offset = uint32(off)
			if !q.accept(p) {
				t.Fatalf("valid chunk at %d rejected", off)
			}
			off += len(data)
		}
		p.More = false
		p.Offset = uint32(off)
		p.Data = data[:limit+extra-off]
		if q.accept(p) != (extra == 0) {
			t.Fatalf("wrong acceptance for %d bytes", limit+extra)
		}
	}
}

func TestPreviewShortIntermediateChunk(t *testing.T) {
	var q pendingQuery
	if q.accept(&pb.SessionFilePreview{SizeBytes: 1 << 20, Data: make([]byte, (192<<10)-1), More: true}) {
		t.Fatal("accepted a short nonfinal preview chunk")
	}
}

func TestPreviewProgress(t *testing.T) {
	for _, mode := range []string{"complete", "idle", "total"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				registry, err := NewRegistry(1)
				if err != nil {
					t.Fatal(err)
				}
				target := Target{InstanceID: "s", ConnectionID: "c", DeviceID: "d", BootID: "b"}
				if _, err := registry.Register(t.Context(), Connection{Target: target, UserID: "u", DeviceName: "desk"}); err != nil {
					t.Fatal(err)
				}
				a, b := wiretest.Pipe(wiretest.Options{})
				l, err := wire.New(a, wire.DaemonControlSide, wire.Options{DisableHeartbeat: true})
				if err != nil {
					t.Fatal(err)
				}
				defer l.Close()
				peerLink := &peer{link: l, features: map[string]struct{}{wire.FeaturePreviewSessionFile: {}}, queries: make(map[string]pendingQuery)}
				h := handler{config: Config{Registry: registry, Clock: clock.Real{}}, peers: map[string]*peer{"c": peerLink}}
				done := make(chan queryReply, 1)
				go func() {
					r, err := h.Query(t.Context(), "d", &pb.DeviceQuery{Query: &pb.DeviceQuery_PreviewSessionFile{PreviewSessionFile: &pb.SessionFileQuery{Root: "/work", Path: "image"}}})
					done <- queryReply{result: r, err: err}
				}()
				raw, err := b.ReadMessage(t.Context())
				if err != nil {
					t.Fatal(err)
				}
				m, err := wire.Decode(wire.DaemonDownlink, raw, wire.DefaultMaxMessageBytes)
				if err != nil {
					t.Fatal(err)
				}
				id := m.(*pb.DaemonDownlink).GetDeviceQuery().RequestId
				data := make([]byte, wire.SessionFileChunkBytes)
				send := func(i int, more bool) {
					chunk := &pb.SessionFilePreview{SizeBytes: 40 * wire.SessionFileChunkBytes, Offset: uint32(i * len(data)), Data: data, More: more}
					h.resolveQuery(peerLink, &pb.DeviceQueryResult{RequestId: id, Outcome: &pb.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: chunk}})
				}
				pending := func() {
					t.Helper()
					synctest.Wait()
					select {
					case r := <-done:
						t.Fatalf("early result: %v", r.err)
					default:
					}
				}
				chunks := 2
				if mode == "total" {
					chunks = 33
				}
				for i := range chunks {
					time.Sleep(9 * time.Second)
					pending()
					send(i, true)
				}
				switch mode {
				case "complete":
					time.Sleep(9 * time.Second)
					pending()
					send(chunks, false)
					got := <-done
					if got.err != nil || len(got.result.GetPreviewSessionFile().GetData()) != 3*len(data) {
						t.Fatalf("slow transfer: %v", got.err)
					}
					return
				case "idle":
					time.Sleep(9 * time.Second)
				case "total":
					time.Sleep(2 * time.Second) // 33 * 9 + 2 = 299 seconds.
				}
				pending()
				time.Sleep(time.Second)
				synctest.Wait()
				select {
				case got := <-done:
					if !errors.Is(got.err, context.DeadlineExceeded) || got.result != nil {
						t.Fatalf("expiry: %v", got.err)
					}
				default:
					t.Fatal("deadline did not expire")
				}
			})
		})
	}
}
