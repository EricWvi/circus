package store

import (
	"errors"
	"testing"
)

func TestClaudeModelReportsRejectAliasesAndCodexFields(t *testing.T) {
	for _, model := range []OfferedModel{
		{ModelID: "opus"},
		{ModelID: "claude-opus-5-5", SupportedEfforts: []string{"ultra"}},
		{ModelID: "claude-opus-5-5", DefaultEffort: "high"},
		{ModelID: "claude-opus-5-5", SupportedSpeeds: []string{"priority"}},
		{ModelID: "claude-opus-5-5", IsDefault: true},
	} {
		if err := CheckOfferedModels(ProviderKindClaudeCode, []OfferedModel{model}); !errors.Is(err, ErrInvalid) {
			t.Errorf("invalid Claude Code model %+v: %v", model, err)
		}
	}
}
