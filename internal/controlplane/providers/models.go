package providers

import (
	"slices"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func StoreModels(models []*pb.OfferedModel) []store.OfferedModel {
	out := make([]store.OfferedModel, 0, len(models))
	for _, m := range models {
		out = append(out, store.OfferedModel{
			ModelID: m.GetModelId(), DisplayName: m.GetDisplayName(), SupportedEfforts: m.GetSupportedEfforts(),
			DefaultEffort: m.GetDefaultEffort(), ServiceTiers: m.GetServiceTiers(), IsDefault: m.GetIsDefault(),
		})
	}
	return out
}

func protoModel(m store.OfferedModel) *pb.OfferedModel {
	return &pb.OfferedModel{
		ModelId: m.ModelID, DisplayName: m.DisplayName, SupportedEfforts: m.SupportedEfforts,
		DefaultEffort: m.DefaultEffort, ServiceTiers: m.ServiceTiers, IsDefault: m.IsDefault,
	}
}

// ProtoWorkerModels shows current reports from workers using the provider.
func ProtoWorkerModels(p store.Provider, online map[string]bool) []*pb.WorkerModels {
	var out []*pb.WorkerModels
	for _, w := range p.WorkerModels {
		if !online[w.WorkerID] || !slices.Contains(p.WorkerIDs, w.WorkerID) {
			continue
		}
		row := &pb.WorkerModels{WorkerId: w.WorkerID, AgentVersion: w.AgentVersion, ReportedAtUnixMs: w.ReportedAt}
		for _, m := range w.Models {
			row.Models = append(row.Models, protoModel(m))
		}
		out = append(out, row)
	}
	return out
}

// ProtoModelUnion retains the first instance of each model in worker ID order.
func ProtoModelUnion(p store.Provider, online map[string]bool) []*pb.OfferedModel {
	var out []*pb.OfferedModel
	seen := make(map[string]bool)
	for _, w := range p.WorkerModels {
		if !online[w.WorkerID] || !slices.Contains(p.WorkerIDs, w.WorkerID) {
			continue
		}
		for _, m := range w.Models {
			if !seen[m.ModelID] {
				out = append(out, protoModel(m))
				seen[m.ModelID] = true
			}
		}
	}
	return out
}
