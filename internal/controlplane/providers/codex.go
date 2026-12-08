package providers

import (
	"github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func ProtoKind(kind store.ProviderKind) circusv1.Provider_Kind {
	switch kind {
	case store.ProviderKindClaudeCode:
		return circusv1.Provider_KIND_CLAUDE_CODE
	case store.ProviderKindCodex:
		return circusv1.Provider_KIND_CODEX
	}
	return circusv1.Provider_KIND_UNSPECIFIED
}

func ProtoCodexCatalog(c *store.CodexCatalog) *circusv1.CodexModelCatalog {
	if c == nil {
		return nil
	}
	out := &circusv1.CodexModelCatalog{}
	for _, m := range c.Models {
		out.Models = append(out.Models, &circusv1.CodexModelCatalog_Model{
			ModelId: m.ID, DisplayName: m.DisplayName, IsDefault: m.Default,
			SupportedEfforts: m.SupportedEfforts, DefaultEffort: m.DefaultEffort, ServiceTiers: m.ServiceTiers,
		})
	}
	return out
}

func StoreCodexCatalog(c *circusv1.CodexModelCatalog) *store.CodexCatalog {
	out := &store.CodexCatalog{}
	for _, m := range c.GetModels() {
		out.Models = append(out.Models, store.CodexModel{
			ID: m.GetModelId(), DisplayName: m.GetDisplayName(), Default: m.GetIsDefault(),
			SupportedEfforts: m.GetSupportedEfforts(), DefaultEffort: m.GetDefaultEffort(), ServiceTiers: m.GetServiceTiers(),
		})
	}
	return out
}

var accountStates = map[circusv1.CodexAccount_State]store.CodexAccountState{
	circusv1.CodexAccount_STATE_NOT_LOGGED_IN: store.CodexNotLoggedIn,
	circusv1.CodexAccount_STATE_LOGGED_IN:     store.CodexLoggedIn,
	circusv1.CodexAccount_STATE_NEEDS_LOGIN:   store.CodexNeedsLogin,
}

func ProtoCodexAccount(a store.CodexAccount) *circusv1.CodexAccount {
	for state, value := range accountStates {
		if a.State == value {
			return &circusv1.CodexAccount{State: state, Email: a.Email, Plan: a.Plan}
		}
	}
	return &circusv1.CodexAccount{State: circusv1.CodexAccount_STATE_NOT_LOGGED_IN}
}

func StoreCodexAccount(a *circusv1.CodexAccount) *store.CodexAccount {
	return &store.CodexAccount{State: accountStates[a.GetState()], Email: a.GetEmail(), Plan: a.GetPlan()}
}
