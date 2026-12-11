package store

import (
	"math"
	"testing"
)

func TestQuotaOf(t *testing.T) {
	const (
		minute = int64(60_000)
		hour   = 60 * minute
		now    = 400 * hour
	)
	for _, tc := range []struct {
		name    string
		model   string
		windows []UsageWindow
		want    QuotaFacts
	}{
		{name: "provider without windows"},
		{name: "latest excluding reset for one provider",
			windows: []UsageWindow{
				{Name: "five_hour", Utilization: 1, ResetsAt: now + hour},
				{Name: "seven_day", Utilization: 0.2, Status: UsageRejected, ResetsAt: now + 5*hour},
			},
			want: QuotaFacts{Excluded: true, ResetsAt: now + 5*hour, HasWindow: true, Scored: true, Tightest: 1, TightestForLocalPlacement: 1}},
		{name: "exact reset clears status and utilization",
			windows: []UsageWindow{{Name: "five_hour", Utilization: 1, Status: UsageRejected, ResetsAt: now}},
			want:    QuotaFacts{HasWindow: true, Scored: true, Score: 1.0 / 5}},
		{name: "repeated resets inferred from name",
			windows: []UsageWindow{{Name: "seven_day_opus", Utilization: 1, ResetsAt: now - 170*hour}},
			want:    QuotaFacts{HasWindow: true, Scored: true, Score: 1.0 / 166}},
		{name: "explicit duration overrides name",
			windows: []UsageWindow{{Name: "seven_day", ResetsAt: now - 9*hour, DurationMinutes: 120}},
			want:    QuotaFacts{HasWindow: true, Scored: true, Score: 1}},
		{name: "reset with unknown duration",
			windows: []UsageWindow{{Name: "custom", Utilization: 1, ResetsAt: now - hour}},
			want:    QuotaFacts{HasWindow: true}},
		{name: "unknown reset",
			windows: []UsageWindow{{Name: "five_hour", Utilization: 1, Status: UsageRejected}},
			want:    QuotaFacts{HasWindow: true, Tightest: 1, TightestForLocalPlacement: 1}},
		{name: "model scope matches lowercased model", model: "CLAUDE-Fable",
			windows: []UsageWindow{{Name: "model_fable", ModelScoped: true, ModelMatch: "fable", Utilization: 1, ResetsAt: now + hour}},
			want:    QuotaFacts{Excluded: true, ResetsAt: now + hour, HasWindow: true, Scored: true, Tightest: 1, TightestForLocalPlacement: 1}},
		{name: "different model", model: "claude-opus",
			windows: []UsageWindow{{Name: "model_fable", ModelScoped: true, ModelMatch: "fable", Utilization: 1, ResetsAt: now + hour}}},
		{name: "empty scope applies to none", model: "claude-fable",
			windows: []UsageWindow{{Name: "model_", ModelScoped: true, Utilization: 1, ResetsAt: now + hour}}},
		{name: "score takes the minimum while tightest uses maximum utilization",
			windows: []UsageWindow{
				{Name: "five_hour", Utilization: 0.9, ResetsAt: now + hour},
				{Name: "seven_day", Utilization: 0.5, ResetsAt: now + 10*hour},
			},
			want: QuotaFacts{HasWindow: true, Scored: true, Score: 0.05, Tightest: 0.9, TightestForLocalPlacement: 0.9}},
		{name: "tiny denominator is bounded",
			windows: []UsageWindow{{Name: "five_hour", Utilization: 0.91, ResetsAt: now + 1}},
			want:    QuotaFacts{HasWindow: true, Scored: true, Score: 5.4, Tightest: 0.91}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var u *ProviderUsage
			if tc.windows != nil {
				u = &ProviderUsage{Windows: tc.windows}
			}
			got := QuotaOf(u, tc.model, now)
			want := tc.want
			if math.Abs(got.Score-want.Score) <= 1e-12 {
				got.Score = want.Score
			}
			if got != want {
				t.Fatalf("QuotaOf = %+v, want %+v", got, want)
			}
		})
	}
}

func TestQuotaHealthForLocalPlacement(t *testing.T) {
	const now = int64(3_600_000)
	for _, tc := range []struct {
		name        string
		resetInMS   int64
		utilization float64
		healthy     bool
	}{
		{"at utilization limit", localPlacementMinResetMS, 0.8, true},
		{"reset exactly thirty minutes away", localPlacementMinResetMS, 0.85, false},
		{"reset just under thirty minutes away", localPlacementMinResetMS - 1, 0.85, true},
		{"hard excluded before imminent reset", 1, 1, false},
		{"reset already passed", -1, 1, true},
		{"reset unknown", -now, 0.85, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u := ProviderUsage{Windows: []UsageWindow{{Name: "five_hour", Utilization: tc.utilization, ResetsAt: now + tc.resetInMS}}}
			got := QuotaOf(&u, "", now)
			if got.HealthyForLocalPlacement() != tc.healthy {
				t.Fatalf("health from %+v = %t, want %t", got, got.HealthyForLocalPlacement(), tc.healthy)
			}
		})
	}
}

func TestQuotaSchedulingChanged(t *testing.T) {
	const now, future = 1000, 2000
	window := UsageWindow{Name: "five_hour", ResetsAt: future, Utilization: 0.5}
	for _, tc := range []struct {
		name string
		edit func(*UsageWindow)
		wake bool
	}{
		{"score only", func(w *UsageWindow) { w.Utilization = 0.8 }, false},
		{"at affinity threshold", func(w *UsageWindow) { w.Utilization = 0.9 }, false},
		{"over affinity threshold", func(w *UsageWindow) { w.Utilization = 0.91 }, true},
		{"rejected", func(w *UsageWindow) { w.Status = UsageRejected }, true},
		{"expired rejected", func(w *UsageWindow) { w.Status, w.ResetsAt = UsageRejected, now }, false},
		{"unknown rejected", func(w *UsageWindow) { w.Status, w.ResetsAt = UsageRejected, 0 }, false},
		{"empty scope", func(w *UsageWindow) { w.ModelScoped, w.Utilization = true, 1 }, false},
		{"specific scope", func(w *UsageWindow) { w.ModelScoped, w.ModelMatch, w.Utilization = true, "claude-fable", 1 }, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			next := window
			tc.edit(&next)
			before, after := []UsageWindow{window}, []UsageWindow{next}
			if got := QuotaSchedulingChanged(before, after, now); got != tc.wake {
				t.Fatalf("wake = %t, want %t", got, tc.wake)
			}
			if got := QuotaSchedulingChanged(after, before, now); got != tc.wake {
				t.Fatalf("reverse wake = %t, want %t", got, tc.wake)
			}
		})
	}
}
