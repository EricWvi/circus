package link

import (
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"google.golang.org/protobuf/proto"
)

const (
	maxNativeMemoryScans    = 2
	nativeMemoryScanTimeout = time.Minute
)

func (c *Client) scanNativeMemory(a *connection, req *pb.ScanNativeMemoryRequest) {
	reply := func(result *pb.ScanNativeMemoryResult) {
		if a.ctx.Err() == nil {
			m := &pb.DaemonUplink{Payload: &pb.DaemonUplink_ScanNativeMemoryResult{ScanNativeMemoryResult: result}}
			if proto.Size(m) > a.maxUplink {
				m.Payload = &pb.DaemonUplink_ScanNativeMemoryResult{ScanNativeMemoryResult: &pb.ScanNativeMemoryResult{
					RequestId: req.GetRequestId(), Outcome: &pb.ScanNativeMemoryResult_Failure{
						Failure: &pb.MemoryImportFailure{Code: pb.MemoryImportFailure_CODE_IO,
							NativeDir: result.GetScan().GetNativeDir(), Message: "The scan exceeds the link's message limit."},
					},
				}}
			}
			c.send(a, m)
		}
	}
	fail := func(code pb.MemoryImportFailure_Code, message string) {
		reply(&pb.ScanNativeMemoryResult{RequestId: req.GetRequestId(), Outcome: &pb.ScanNativeMemoryResult_Failure{
			Failure: &pb.MemoryImportFailure{Code: code, Message: message},
		}})
	}
	select {
	case c.nativeMemorySlots <- struct{}{}:
	default:
		fail(pb.MemoryImportFailure_CODE_BUSY, "The device is busy scanning native memory. Retry this request.")
		return
	}

	ctx, cancel := clock.WithTimeout(a.ctx, c.opts.Clock, nativeMemoryScanTimeout)
	result := make(chan *pb.ScanNativeMemoryResult, 1)
	go func() {
		// Keep the slot until any in-flight filesystem operation returns,
		// even if its link closed or its deadline passed.
		defer func() { <-c.nativeMemorySlots }()
		result <- c.opts.scanNativeMemoryHandler(ctx, req)
	}()
	go func() {
		defer cancel()
		select {
		case scan := <-result:
			if ctx.Err() != nil {
				fail(pb.MemoryImportFailure_CODE_IO, "Native memory scan deadline exceeded.")
			} else {
				reply(scan)
			}
		case <-ctx.Done():
			fail(pb.MemoryImportFailure_CODE_IO, "Native memory scan deadline exceeded.")
		}
	}()
}
