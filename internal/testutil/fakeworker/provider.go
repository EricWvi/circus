package fakeworker

import (
	"math"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

// What the scripted CLI tells the control plane about its provider, as the
// real worker does (ProviderReport): what the model aliases resolve
// to after each CLI start, and the subscription's usage windows with each
// reply.

// resolvedAliases are the scripted CLI's supportedModels() rows.
var resolvedAliases = []struct{ alias, env, model, name string }{
	{"fable", "ANTHROPIC_DEFAULT_FABLE_MODEL", "claude-fable-5-2", "Fable 5.2"},
	{"opus", "ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-opus-5-5", "Opus 5.5"},
	{"sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-sonnet-5-5", "Sonnet 5.5"},
	{"haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-haiku-5-5", "Haiku 5.5"},
}

// reportModels reports the aliases among the provider's models: those
// values (each alias's ANTHROPIC_DEFAULT_*_MODEL in the launch
// environment env, else the alias itself) that name an alias, as the
// real worker filters the SDK's list.
func (s *session) reportModels(env *pb.SessionReply_LaunchEnv) {
	vars := make(map[string]string, len(env.GetEnv()))
	for _, v := range env.GetEnv() {
		vars[v.GetName()] = v.GetValue()
	}
	offered := make(map[string]bool, len(resolvedAliases))
	for _, a := range resolvedAliases {
		if v := vars[a.env]; v != "" {
			offered[v] = true
		} else {
			offered[a.alias] = true
		}
	}
	r := &pb.ProviderReport{}
	for _, a := range resolvedAliases {
		if offered[a.alias] {
			r.Models = append(r.Models, &pb.ResolvedModel{Value: a.alias, ModelId: a.model, DisplayName: a.name})
		}
	}
	if len(r.Models) > 0 {
		s.reportProvider(r)
	}
}

// reportUsage reports the five_hour and seven_day windows after a reply.
func (s *session) reportUsage() {
	now := s.w.opts.Clock.Now()
	s.reportProvider(&pb.ProviderReport{Usage: usageAfter(s.w.replies.Add(1), now)})
}

// usageAfter is the usage after this worker's n-th reply at now: each
// window's utilization grows a little with every reply and wraps around;
// it resets at the end of its window, counted from the Unix epoch.
func usageAfter(n int64, now time.Time) *pb.ProviderUsage {
	window := func(name string, base, step float64, length time.Duration) *pb.ProviderUsage_Window {
		u := math.Mod(base+step*float64(n), 1)
		status := pb.ProviderUsage_Window_STATUS_ALLOWED
		if u >= 0.8 {
			status = pb.ProviderUsage_Window_STATUS_ALLOWED_WARNING
		}
		resets := now.Truncate(length).Add(length)
		return &pb.ProviderUsage_Window{Name: name, Utilization: u, ResetsAtUnixMs: resets.UnixMilli(), Status: status}
	}
	return &pb.ProviderUsage{
		ObservedAtUnixMs: now.UnixMilli(),
		Windows: []*pb.ProviderUsage_Window{
			window("five_hour", 0.05, 0.03, 5*time.Hour),
			window("seven_day", 0.2, 0.01, 7*24*time.Hour),
		},
	}
}

// reportProvider sends r as a one-way ProviderReport on the current
// connection, as the real worker does: dropped when the worker is not
// connected or the link cannot take it now; never queued, retried or
// waited for.
func (s *session) reportProvider(r *pb.ProviderReport) {
	s.w.mu.Lock()
	l := s.w.link
	s.w.mu.Unlock()
	if l == nil {
		return
	}
	select {
	case <-l.c.Done():
		return
	default:
	}
	r.SessionId, r.Epoch, r.ObservedAtUnixMs = s.id, s.epoch, s.w.opts.Clock.Now().UnixMilli()
	if err := l.c.SendRaw(s.ctx, wc.ProviderReport(r)); err != nil && s.ctx.Err() == nil {
		s.w.log.Debug("provider report dropped", "session_id", s.id, "error", err)
	}
}
