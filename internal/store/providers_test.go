package store

import (
	"slices"
	"testing"
)

// A provider offers, per alias in the order fable, opus, sonnet, haiku, the
// configured model id or else the alias, each once.
func TestProviderModels(t *testing.T) {
	for _, tc := range []struct {
		name string
		p    Provider
		want []string
	}{
		{"none configured", Provider{}, []string{"fable", "opus", "sonnet", "haiku"}},
		{"some configured", Provider{OpusModel: "claude-opus-x", HaikuModel: "claude-haiku-x"},
			[]string{"fable", "claude-opus-x", "sonnet", "claude-haiku-x"}},
		{"shared ids", Provider{FableModel: "big", OpusModel: "big", SonnetModel: "small", HaikuModel: "small"}, []string{"big", "small"}},
		{"an id equal to another alias", Provider{FableModel: "opus"}, []string{"opus", "sonnet", "haiku"}},
	} {
		if got := tc.p.Models(); !slices.Equal(got, tc.want) {
			t.Errorf("%s: Models() = %v, want %v", tc.name, got, tc.want)
		}
	}
	p := Provider{OpusModel: "claude-opus-x"}
	for model, want := range map[string]bool{"claude-opus-x": true, "opus": false, "sonnet": true, "": false} {
		if got := p.Offers(model); got != want {
			t.Errorf("Offers(%q) = %v, want %v", model, got, want)
		}
	}
}
