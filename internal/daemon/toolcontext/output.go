package toolcontext

import (
	"context"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

type outputKey struct{}

// OutputReader snapshots a running command's capture without moving its offset.
type OutputReader func() *pb.CallOutput

// WithOutput connects the dispatcher to the foreground lifetime of a tool.
func WithOutput(ctx context.Context, set func(OutputReader)) context.Context {
	return context.WithValue(ctx, outputKey{}, set)
}

// SetOutput makes a capture available for live reads until called with nil.
func SetOutput(ctx context.Context, read OutputReader) {
	if set, ok := ctx.Value(outputKey{}).(func(OutputReader)); ok {
		set(read)
	}
}
