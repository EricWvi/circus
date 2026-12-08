package providers

import (
	"fmt"
	"math"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// What a CLI reports about its provider (worker_link ProviderReport)
// and what Provider shows of it, between their protobuf and store forms.

var usageStatuses = map[circusv1.ProviderUsage_Window_Status]store.UsageStatus{
	circusv1.ProviderUsage_Window_STATUS_UNSPECIFIED:     "",
	circusv1.ProviderUsage_Window_STATUS_ALLOWED:         store.UsageAllowed,
	circusv1.ProviderUsage_Window_STATUS_ALLOWED_WARNING: store.UsageAllowedWarning,
	circusv1.ProviderUsage_Window_STATUS_REJECTED:        store.UsageRejected,
}

// StoreUsage returns a reported usage as the store keeps it: a finite
// utilization above 1 becomes 1. An error (store.ErrInvalid) names the
// first limit of ProviderUsage it passes: an unknown status, a
// utilization that is not a finite number of at least 0, or what
// store.CheckProviderUsage refuses.
func StoreUsage(u *circusv1.ProviderUsage) (store.ProviderUsage, error) {
	out := store.ProviderUsage{ObservedAt: u.GetObservedAtUnixMs()}
	if len(u.GetWindows()) > store.MaxUsageWindows {
		return out, fmt.Errorf("%w: at most %d usage windows", store.ErrInvalid, store.MaxUsageWindows)
	}
	for _, w := range u.GetWindows() {
		status, ok := usageStatuses[w.GetStatus()]
		if !ok {
			return out, fmt.Errorf("%w: unknown usage window status %d", store.ErrInvalid, w.GetStatus())
		}
		utilization := w.GetUtilization()
		if math.IsNaN(utilization) || math.IsInf(utilization, 0) || utilization < 0 {
			return out, fmt.Errorf("%w: usage window utilization must be a finite number of at least 0", store.ErrInvalid)
		}
		if utilization > 1 {
			utilization = 1
		}
		out.Windows = append(out.Windows, store.UsageWindow{
			Name: w.GetName(), Utilization: utilization, ResetsAt: w.GetResetsAtUnixMs(), Status: status,
			CodexLimitID: w.GetCodexLimitId(), DurationMinutes: w.GetDurationMinutes(),
		})
	}
	return out, store.CheckProviderUsage(out)
}

// StoreResolved returns reported resolved models as the store takes them;
// an error (store.ErrInvalid) when they pass the limits of ResolvedModel.
func StoreResolved(ms []*circusv1.ResolvedModel) ([]store.ResolvedModel, error) {
	if len(ms) > store.MaxResolvedModels {
		return nil, fmt.Errorf("%w: at most %d resolved models", store.ErrInvalid, store.MaxResolvedModels)
	}
	out := make([]store.ResolvedModel, 0, len(ms))
	for _, m := range ms {
		out = append(out, store.ResolvedModel{Value: m.GetValue(), ModelID: m.GetModelId(), DisplayName: m.GetDisplayName()})
	}
	return out, store.CheckResolvedModels(out)
}

// ProtoUsage is a stored usage as Provider.usage shows it; nil for none.
func ProtoUsage(u *store.ProviderUsage) *circusv1.ProviderUsage {
	if u == nil {
		return nil
	}
	out := &circusv1.ProviderUsage{ObservedAtUnixMs: u.ObservedAt}
	for _, w := range u.Windows {
		var status circusv1.ProviderUsage_Window_Status
		for k, v := range usageStatuses {
			if v == w.Status {
				status = k
			}
		}
		out.Windows = append(out.Windows, &circusv1.ProviderUsage_Window{
			Name: w.Name, Utilization: w.Utilization, ResetsAtUnixMs: w.ResetsAt, Status: status,
			CodexLimitId: w.CodexLimitID, DurationMinutes: w.DurationMinutes,
		})
	}
	return out
}

// ProtoResolved is the resolved models p shows (store.Provider.Resolved).
func ProtoResolved(p store.Provider) []*circusv1.ResolvedModel {
	var out []*circusv1.ResolvedModel
	for _, m := range p.Resolved() {
		out = append(out, &circusv1.ResolvedModel{Value: m.Value, ModelId: m.ModelID, DisplayName: m.DisplayName})
	}
	return out
}
