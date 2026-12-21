package store

import (
	"slices"
	"strings"
	"unicode/utf8"
)

const MaxOfferedModels = 32

// OfferedModel is a model a worker can run with a particular provider.
type OfferedModel struct {
	ModelID          string   `json:"model_id"`
	DisplayName      string   `json:"display_name"`
	SupportedEfforts []string `json:"supported_efforts,omitempty"`
	DefaultEffort    string   `json:"default_effort,omitempty"`
	SupportedSpeeds  []string `json:"supported_speeds,omitempty"`
	IsDefault        bool     `json:"is_default,omitempty"`
}

// WorkerModels is a worker's latest model report for a provider configuration.
type WorkerModels struct {
	WorkerID     string
	AgentVersion string
	ReportedAt   int64
	Models       []OfferedModel
}

// SupportsEffort accepts the internal default for models without an effort control.
func (m OfferedModel) SupportsEffort(effort string) bool {
	return effort == "" || slices.Contains(m.SupportedEfforts, effort) ||
		len(m.SupportedEfforts) == 0 && effort == FallbackEffort
}

func (m OfferedModel) SupportsSpeed(speed string) bool {
	return DefaultSpeed(speed) == StandardSpeed || slices.Contains(m.SupportedSpeeds, speed)
}

func (m OfferedModel) StartEffort() string {
	if slices.Contains(m.SupportedEfforts, m.DefaultEffort) {
		return m.DefaultEffort
	}
	if m.SupportsEffort(FallbackEffort) {
		return FallbackEffort
	}
	return m.SupportedEfforts[0]
}

func (p Provider) ModelOn(workerID, model string) (OfferedModel, bool) {
	for _, w := range p.WorkerModels {
		if w.WorkerID != workerID {
			continue
		}
		for _, m := range w.Models {
			if m.ModelID == model {
				return m, true
			}
		}
		break
	}
	return OfferedModel{}, false
}

func (p Provider) OffersOn(workerID, model, effort string) bool {
	return p.OffersSelectionOn(workerID, model, effort, StandardSpeed)
}

// OffersSelectionOn requires both settings on the same worker and account.
func (p Provider) OffersSelectionOn(workerID, model, effort, speed string) bool {
	m, ok := p.ModelOn(workerID, model)
	return ok && m.SupportsEffort(effort) && m.SupportsSpeed(speed)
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
			if m.IsDefault || m.DefaultEffort != "" {
				return invalid("Claude Code models do not report Codex settings")
			}
		}
		if m.IsDefault && hasDefault || m.DefaultEffort != "" && !ValidAgentEffort(AgentCodex, m.DefaultEffort) {
			return invalid("invalid default model or effort")
		}
		hasDefault = hasDefault || m.IsDefault
		efforts := make(map[string]bool, len(codexEfforts))
		for _, effort := range m.SupportedEfforts {
			if !ValidAgentEffort(AgentKind(kind), effort) || efforts[effort] {
				return invalid("invalid or duplicate effort")
			}
			efforts[effort] = true
		}
		tiers := make(map[string]bool)
		for _, tier := range m.SupportedSpeeds {
			if tier == StandardSpeed || !ValidSpeed(AgentKind(kind), tier) || tiers[tier] {
				return invalid("invalid or duplicate speed")
			}
			tiers[tier] = true
		}
	}
	return nil
}
