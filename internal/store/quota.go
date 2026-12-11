package store

import (
	"maps"
	"strings"
)

const (
	localPlacementMaxUtilization = 0.8
	localPlacementMinResetMS     = 30 * 60_000
)

// QuotaFacts describes the windows that apply to a session's model.
type QuotaFacts struct {
	Excluded  bool
	ResetsAt  int64 // Latest reset among the excluding windows.
	HasWindow bool
	Scored    bool
	Score     float64
	Tightest  float64
	// TightestForLocalPlacement ignores windows about to reset.
	TightestForLocalPlacement float64
}

// HealthyForLocalPlacement reports whether quota favors creating a local session.
func (q QuotaFacts) HealthyForLocalPlacement() bool {
	return !q.Excluded && q.TightestForLocalPlacement <= localPlacementMaxUtilization
}

// AppliesTo reports whether the window limits model.
func (w UsageWindow) AppliesTo(model string) bool {
	return !w.ModelScoped || w.ModelMatch != "" && strings.Contains(strings.ToLower(model), w.ModelMatch)
}

// QuotaOf judges a provider's usage as of now, in Unix milliseconds.
func QuotaOf(u *ProviderUsage, model string, now int64) QuotaFacts {
	var facts QuotaFacts
	if u == nil {
		return facts
	}
	const minute = int64(60_000)
	for _, w := range u.Windows {
		if !w.AppliesTo(model) {
			continue
		}
		facts.HasWindow = true
		utilization := w.Utilization
		var remaining int64
		switch {
		case w.ResetsAt == 0:
		case w.ResetsAt > now:
			remaining = w.ResetsAt - now
			if w.Status == UsageRejected || utilization >= 1 {
				facts.Excluded = true
				facts.ResetsAt = max(facts.ResetsAt, w.ResetsAt)
			}
		default:
			utilization = 0
			if duration := int64(w.durationMinutes()) * minute; duration != 0 {
				remaining = duration - (now-w.ResetsAt)%duration
			}
		}
		facts.Tightest = max(facts.Tightest, utilization)
		if w.ResetsAt == 0 || w.ResetsAt <= now || remaining >= localPlacementMinResetMS {
			facts.TightestForLocalPlacement = max(facts.TightestForLocalPlacement, utilization)
		}
		if remaining > 0 {
			score := (1 - utilization) / (float64(max(minute, remaining)) / (60 * float64(minute)))
			if !facts.Scored || score < facts.Score {
				facts.Scored, facts.Score = true, score
			}
		}
	}
	return facts
}

func (w UsageWindow) durationMinutes() uint32 {
	switch {
	case w.DurationMinutes != 0:
		return w.DurationMinutes
	case w.Name == "five_hour":
		return 300
	case w.Name == "seven_day" || strings.HasPrefix(w.Name, "seven_day_"):
		return 10080
	default:
		return 0
	}
}

// QuotaSchedulingChanged reports whether stored windows can change a
// model's exclusion, reset time or cache affinity. Scores are read on
// the next offer, so a score-only change does not wake the queue.
func QuotaSchedulingChanged(previous, next []UsageWindow, now int64) bool {
	type restrictions struct {
		exclusionEnds int64
		highUseEnds   int64
		unknownEnd    bool
	}
	byScope := func(ws []UsageWindow) map[string]restrictions {
		out := make(map[string]restrictions)
		for _, w := range ws {
			if w.ModelScoped && w.ModelMatch == "" || w.ResetsAt != 0 && w.ResetsAt <= now {
				continue
			}
			scope := w.ModelMatch // Empty identifies account windows.
			r := out[scope]
			if w.ResetsAt > now && w.ResetsAt != 0 && (w.Status == UsageRejected || w.Utilization >= 1) {
				r.exclusionEnds = max(r.exclusionEnds, w.ResetsAt)
			}
			if w.Utilization > 0.9 {
				r.highUseEnds = max(r.highUseEnds, w.ResetsAt)
				r.unknownEnd = r.unknownEnd || w.ResetsAt == 0
			}
			if r != (restrictions{}) {
				out[scope] = r
			}
		}
		return out
	}
	return !maps.Equal(byScope(previous), byScope(next))
}
