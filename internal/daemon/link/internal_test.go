package link

import (
	"context"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func (c *Client) DeviceQuerySlotsInUseForTest() int { return len(c.querySlots) }

func SetRawFileHandlerForTest(o *Options, handler func(context.Context, *pb.RawFileRequest) *pb.RawFileResult) {
	o.rawFileHandler = handler
}

func TestFinishedWorkerWinsExpiredBudget(t *testing.T) {
	done := make(chan struct{})
	close(done)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for range 100 {
		if err := waitDone(ctx, done); err != nil {
			t.Fatal(err)
		}
	}
}

func SetNativeMemoryHandlerForTest(o *Options, handler func(context.Context, *pb.ScanNativeMemoryRequest) *pb.ScanNativeMemoryResult) {
	o.scanNativeMemoryHandler = handler
}
