package fakeworker

import (
	"context"
	"math"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

// Claude model IDs used by the scripted CLI when no provider override is set.
const (
	FableModel  = "claude-fable-5-2"
	OpusModel   = "claude-opus-5-5"
	SonnetModel = "claude-sonnet-5-5"
	HaikuModel  = "claude-haiku-5-5"
)

var claudeModelsByEnv = []struct{ env, model, name string }{
	{"ANTHROPIC_DEFAULT_FABLE_MODEL", FableModel, "Fable 5.2"},
	{"ANTHROPIC_DEFAULT_OPUS_MODEL", OpusModel, "Opus 5.5"},
	{"ANTHROPIC_DEFAULT_SONNET_MODEL", SonnetModel, "Sonnet 5.5"},
	{"ANTHROPIC_DEFAULT_HAIKU_MODEL", HaikuModel, "Haiku 5.5"},
}

func claudeModels(env *pb.SessionReply_LaunchEnv) []*pb.OfferedModel {
	vars := make(map[string]string, len(env.GetEnv()))
	for _, v := range env.GetEnv() {
		vars[v.GetName()] = v.GetValue()
	}
	seen := make(map[string]bool, len(claudeModelsByEnv))
	var models []*pb.OfferedModel
	for _, a := range claudeModelsByEnv {
		id, name := a.model, a.name
		if value := vars[a.env]; value != "" {
			id = value
			if id != a.model {
				name = ""
			}
		}
		if id != "" && !seen[id] {
			models = append(models, &pb.OfferedModel{ModelId: id, DisplayName: name, SupportedSpeeds: []string{"fast"}, SupportedEfforts: []string{"low", "medium", "high", "xhigh", "max"}})
			seen[id] = true
		}
	}
	return models
}

func sendModels(ctx context.Context, c *wc.Client, env *pb.SessionReply_LaunchEnv, version string, models []*pb.OfferedModel) error {
	return c.SendRaw(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_ModelsReport{ModelsReport: &pb.ModelsReport{
		ProviderId: env.GetProviderId(), ProviderUpdatedAtUnixMs: env.GetProviderUpdatedAtUnixMs(), AgentVersion: version, Models: models,
	}}})
}

func (w *worker) discoverClaude(ctx context.Context, c *wc.Client, want *pb.WorkerEvent_ProvidersWanted_Want) error {
	w.mu.Lock()
	version := w.agent.status.GetInstalledVersion()
	w.mu.Unlock()
	if version == "" || want.GetReportedAgentVersion() == version {
		return nil
	}
	env, err := workerLaunchEnv(ctx, c, want.GetProviderId())
	if err != nil || env == nil {
		return err
	}
	return sendModels(ctx, c, env, version, claudeModels(env))
}

// reportUsage reports the five_hour and seven_day windows after a reply.
func (s *session) reportUsage() {
	now := s.w.opts.Clock.Now()
	usage := usageAfter(s.w.replies.Add(1), now)
	if s.w.opts.ProviderUsage != nil {
		if u := s.w.opts.ProviderUsage(s.providerID); u != nil {
			usage = u
		}
	}
	s.reportProvider(&pb.ProviderReport{Usage: usage})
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
	r.SessionId, r.Epoch = s.id, s.epoch
	if err := l.c.SendRaw(s.ctx, wc.ProviderReport(r)); err != nil && s.ctx.Err() == nil {
		s.w.log.Debug("provider report dropped", "session_id", s.id, "error", err)
	}
}
