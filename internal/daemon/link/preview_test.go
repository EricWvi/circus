package link

import (
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
)

func TestPreviewWaitsForWrite(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// Each write takes less than five seconds, but the transfer takes twelve.
		a, b := wiretest.Pipe(wiretest.Options{AtoB: wiretest.Faults{FrameDelay: 4 * time.Second}})
		link, err := wire.New(a, wire.DaemonSide, wire.Options{DisableHeartbeat: true})
		if err != nil {
			t.Fatal(err)
		}
		defer link.Close()
		c := Client{opts: Options{Clock: clock.Real{}}}
		conn := &connection{ctx: t.Context(), link: link}
		data := make([]byte, 3*wire.SessionFileChunkBytes)
		done := make(chan struct{})
		go func() {
			defer close(done)
			c.sendPreview(t.Context(), conn, "p", &pb.SessionFilePreview{SizeBytes: int64(len(data)), Data: data})
		}()
		for i := range 3 {
			synctest.Wait()
			if got := link.Stats().QueuedMessages; got != 1 {
				t.Fatalf("chunk %d still writing, %d messages queued", i, got)
			}
			select {
			case <-done:
				t.Fatal("returned before socket write")
			default:
			}
			time.Sleep(4 * time.Second)
			synctest.Wait()
			if a.Writes() != uint64(i+1) {
				t.Fatalf("after chunk %d: %d writes", i, a.Writes())
			}
			frame, err := b.ReadMessage(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			msg, err := wire.Decode(wire.DaemonUplink, frame, wire.DefaultMaxFragmentBytes)
			if err != nil {
				t.Fatal(err)
			}
			chunk := msg.(*pb.DaemonUplink).GetDeviceQueryResult().GetPreviewSessionFile()
			if chunk == nil || chunk.Offset != uint32(i*wire.SessionFileChunkBytes) || chunk.More != (i < 2) {
				t.Fatalf("missing or wrong chunk %d", i)
			}
		}
		select {
		case <-done:
		default:
			t.Fatal("transfer did not finish after final write")
		}
	})
}
