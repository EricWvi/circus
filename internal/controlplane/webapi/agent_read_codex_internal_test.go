package webapi

import (
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestCodexResultMatchesOnlyPreviousItemOnPage(t *testing.T) {
	result := store.SessionEvent{Kind: "RESULT", Payload: []byte(`{"result":"reply"}`)}
	for _, tc := range []struct {
		name string
		prev store.SessionEvent
		want string
	}{
		{"matching item", store.SessionEvent{Kind: store.EventKindCodexItem, Payload: []byte(`{"type":"agentMessage","text":"reply"}`)}, ""},
		{"different text", store.SessionEvent{Kind: store.EventKindCodexItem, Payload: []byte(`{"type":"agentMessage","text":"reply "}`)}, "reply\n"},
		{"different kind", store.SessionEvent{Kind: store.EventKindCodexItem, Payload: []byte(`{"type":"plan","text":"reply"}`)}, "reply\n"},
		{"truncated item", store.SessionEvent{Kind: store.EventKindCodexItem, Truncated: true, Payload: []byte(`{"type":"agentMessage","text":"reply"}`)}, "reply\n"},
		{"first event on page", store.SessionEvent{}, "reply\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, _ := codexResultText(result, tc.prev, nil); got != tc.want {
				t.Fatalf("rendered %q, want %q", got, tc.want)
			}
		})
	}
}
