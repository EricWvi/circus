package store

import "context"

type viewBudgetKey struct{}

// WithViewBudget supplies the view budget for events written by a lease transition.
func WithViewBudget(ctx context.Context, bytes int64) context.Context {
	return context.WithValue(ctx, viewBudgetKey{}, bytes)
}

func ViewBudget(ctx context.Context) int64 {
	if bytes, _ := ctx.Value(viewBudgetKey{}).(int64); bytes > 0 {
		return bytes
	}
	return DefaultMaxViewBytes
}
