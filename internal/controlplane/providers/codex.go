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
