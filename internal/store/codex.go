package store

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

type CodexCatalog struct {
	Models []CodexModel `json:"models"`
}

type CodexModel struct {
	ID               string   `json:"id"`
	DisplayName      string   `json:"display_name"`
	Default          bool     `json:"default"`
	SupportedEfforts []string `json:"supported_efforts"`
	DefaultEffort    string   `json:"default_effort"`
	ServiceTiers     []string `json:"service_tiers"`
}

func (c CodexCatalog) ModelIDs() []string {
	ids := make([]string, 0, len(c.Models))
	for _, m := range c.Models {
		ids = append(ids, m.ID)
	}
	return ids
}

var codexEfforts = [...]string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}

func ValidAgentEffort(kind AgentKind, effort string) bool {
	if kind == AgentCodex {
		return effort == "" || slices.Contains(codexEfforts[:], effort)
	}
	return ValidEffort(effort)
}

func (p Provider) OffersEffort(model, effort string) bool {
	if p.Kind != ProviderKindCodex || effort == "" {
		return ValidAgentEffort(AgentKind(p.Kind), effort)
	}
	if p.CodexCatalog != nil {
		for _, entry := range p.CodexCatalog.Models {
			if entry.ID == model {
				return slices.Contains(entry.SupportedEfforts, effort)
			}
		}
	}
	return false
}

func CheckCodexCatalog(c CodexCatalog) error {
	if len(c.Models) > 32 {
		return invalid("at most 32 Codex models")
	}
	models := make(map[string]bool, len(c.Models))
	hasDefault := false
	for _, m := range c.Models {
		if !ValidModel(m.ID) || models[m.ID] || len(m.DisplayName) > 128 || !utf8.ValidString(m.DisplayName) ||
			m.Default && hasDefault || !ValidAgentEffort(AgentCodex, m.DefaultEffort) {
			return invalid("invalid or duplicate Codex model")
		}
		models[m.ID] = true
		hasDefault = hasDefault || m.Default
		efforts := make(map[string]bool, len(codexEfforts))
		for _, e := range m.SupportedEfforts {
			if e == "" || !ValidAgentEffort(AgentCodex, e) || efforts[e] {
				return invalid("invalid or duplicate Codex effort")
			}
			efforts[e] = true
		}
		if len(m.ServiceTiers) > 8 {
			return invalid("at most eight Codex service tiers")
		}
		tiers := make(map[string]bool, len(m.ServiceTiers))
		for _, t := range m.ServiceTiers {
			if len(t) == 0 || len(t) > 32 || tiers[t] || !utf8.ValidString(t) ||
				strings.ContainsFunc(t, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
				return invalid("invalid or duplicate Codex service tier")
			}
			tiers[t] = true
		}
	}
	return nil
}

type CodexAccountState string

const (
	CodexNotLoggedIn CodexAccountState = "not_logged_in"
	CodexLoggedIn    CodexAccountState = "logged_in"
	CodexNeedsLogin  CodexAccountState = "needs_login"
)

type CodexAccount struct {
	State CodexAccountState `json:"state"`
	Email string            `json:"email,omitempty"`
	Plan  string            `json:"plan,omitempty"`
}

func (a CodexAccount) Validate() error {
	switch a.State {
	case CodexLoggedIn:
		if len(a.Email) <= 320 && len(a.Plan) <= 64 && utf8.ValidString(a.Email) && utf8.ValidString(a.Plan) {
			return nil
		}
	case CodexNotLoggedIn, CodexNeedsLogin:
		if a.Email == "" && a.Plan == "" {
			return nil
		}
	}
	return invalid("invalid Codex account")
}

type CodexProviderReport struct {
	Catalog   *CodexCatalog
	CatalogAt int64
	Usage     *ProviderUsage
	Account   *CodexAccount
	ConnID    string
}
