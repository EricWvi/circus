// Package toolcontext shares the execution timer signal between the dispatcher
// and tools without introducing a dependency on the default tool registry.
package toolcontext

import "context"

type timeoutKey struct{}
type completionKey struct{}

// WithTimeoutStarter installs the dispatcher's idempotent execution timer signal.
func WithTimeoutStarter(ctx context.Context, start func()) context.Context {
	return context.WithValue(ctx, timeoutKey{}, start)
}

// StartTimeout starts a prepared tool's execution budget. It is a no-op for
// direct callers without a dispatcher, and works through derived contexts.
func StartTimeout(ctx context.Context) {
	if start, ok := ctx.Value(timeoutKey{}).(func()); ok {
		start()
	}
}

// WithCompletionGuard installs the dispatcher's guard against abandoning a call.
func WithCompletionGuard(ctx context.Context, guard func() bool) context.Context {
	return context.WithValue(ctx, completionKey{}, guard)
}

// RequireCompletion asks the dispatcher to wait for the tool's result even
// after cancellation, so a tool can finish rolling back before it replies.
// It returns false if the dispatcher has already abandoned the call.
func RequireCompletion(ctx context.Context) bool {
	if guard, ok := ctx.Value(completionKey{}).(func() bool); ok {
		return guard()
	}
	return true
}
