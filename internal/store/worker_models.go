package store

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

const MaxOfferedModels = 32

// OfferedModel is a model a worker can run with a particular provider.
type OfferedModel struct {
	ModelID          string   `json:"model_id"`
	DisplayName      string   `json:"display_name"`
	SupportedEfforts []string `json:"supported_efforts,omitempty"`
	DefaultEffort    string   `json:"default_effort,omitempty"`
	ServiceTiers     []string `json:"service_tiers,omitempty"`
	IsDefault        bool     `json:"is_default,omitempty"`
}

// WorkerModels is a worker's latest model report for a provider configuration.
type WorkerModels struct {
	WorkerID     string
	AgentVersion string
	ReportedAt   int64
	Models       []OfferedModel
}

// OffersOn reports whether the worker offers the model, including support
// for an explicit Codex effort.
func (p Provider) OffersOn(workerID, model, effort string) bool {
	for _, w := range p.WorkerModels {
		if w.WorkerID != workerID {
			continue
		}
		for _, m := range w.Models {
			if m.ModelID == model {
				return p.Kind != ProviderKindCodex || effort == "" || slices.Contains(m.SupportedEfforts, effort)
			}
		}
		return false
	}
	return false
}

// OffersAny reports whether any of the specified workers offers the model.
func (p Provider) OffersAny(model string, workers []string) bool {
	for _, w := range p.WorkerModels {
		if slices.Contains(workers, w.WorkerID) && slices.ContainsFunc(w.Models, func(m OfferedModel) bool { return m.ModelID == model }) {
			return true
		}
	}
	return false
}

// CheckOfferedModels validates a report for the provider's agent kind.
func CheckOfferedModels(kind ProviderKind, models []OfferedModel) error {
	if len(models) > MaxOfferedModels {
		return invalid("at most %d offered models", MaxOfferedModels)
	}
	ids := make(map[string]bool, len(models))
	hasDefault := false
	for _, m := range models {
		if !ValidModel(m.ModelID) || !utf8.ValidString(m.ModelID) || ids[m.ModelID] {
			return invalid("invalid or duplicate model id")
		}
		if len(m.DisplayName) > 128 || !utf8.ValidString(m.DisplayName) || strings.ContainsFunc(m.DisplayName, IsForbiddenDisplayRune) {
			return invalid("invalid model display name")
		}
		ids[m.ModelID] = true
		if kind == ProviderKindClaudeCode {
			switch m.ModelID {
			case "default", "fable", "opus", "sonnet", "haiku":
				return invalid("model id is a Claude Code alias")
			}
			if m.IsDefault || m.DefaultEffort != "" || len(m.SupportedEfforts) != 0 || len(m.ServiceTiers) != 0 {
				return invalid("Claude Code models do not report Codex settings")
			}
			continue
		}
		if m.IsDefault && hasDefault || m.DefaultEffort != "" && !ValidAgentEffort(AgentCodex, m.DefaultEffort) {
			return invalid("invalid default model or effort")
		}
		hasDefault = hasDefault || m.IsDefault
		efforts := make(map[string]bool, len(codexEfforts))
		for _, effort := range m.SupportedEfforts {
			if !ValidAgentEffort(AgentCodex, effort) || efforts[effort] {
				return invalid("invalid or duplicate Codex effort")
			}
			efforts[effort] = true
		}
		if len(m.ServiceTiers) > 8 {
			return invalid("at most eight Codex service tiers")
		}
		tiers := make(map[string]bool, len(m.ServiceTiers))
		for _, tier := range m.ServiceTiers {
			if len(tier) == 0 || len(tier) > 32 || tiers[tier] || !utf8.ValidString(tier) ||
				strings.ContainsFunc(tier, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
				return invalid("invalid or duplicate Codex service tier")
			}
			tiers[tier] = true
		}
	}
	return nil
}
