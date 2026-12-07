package sqlite

import (
	"slices"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestInputSelectionRequiresCompanionsInNewBatch(t *testing.T) {
	user := pendingInput{Input: store.Input{InputID: "user", Kind: store.InputUser, Priority: store.InputNormal}, bytes: 10}
	ordinary := pendingInput{Input: store.Input{InputID: "approval", Kind: store.InputApproval}, bytes: 10}
	peer := pendingInput{Input: store.Input{InputID: "peer", Kind: store.InputNote, Note: "peer_message"}, bytes: 10}
	deferred := pendingInput{Input: store.Input{InputID: "ledger", Kind: store.InputNote, Note: "ledger_merged", Deferred: true}, bytes: 10}
	agent := pendingInput{Input: store.Input{InputID: "agent", Kind: store.InputNote, Note: "agent_stopped"}, bytes: 10}
	now := user
	now.InputID, now.Priority = "interrupt", store.InputNow
	bigPeer := peer
	bigPeer.bytes = 20
	laterPeer := peer
	laterPeer.InputID = "later-peer"

	for _, tc := range []struct {
		name    string
		pending []pendingInput
		session store.Session
		taken   inputBatchSize
		want    []string
	}{
		{"held peer with room", []pendingInput{peer, user}, store.Session{PeerTurnCount: 3}, inputBatchSize{count: 30}, []string{"peer", "user"}},
		{"only user fits", []pendingInput{peer, user}, store.Session{PeerTurnCount: 3}, inputBatchSize{count: 31}, []string{"user"}},
		{"user behind a full batch", []pendingInput{peer, ordinary, user}, store.Session{PeerTurnCount: 3}, inputBatchSize{count: 31}, []string{"approval"}},
		{"taken user does not qualify", []pendingInput{peer}, store.Session{ArchivedAt: 1}, inputBatchSize{count: 1}, nil},
		{"no bypass after held peer overflow", []pendingInput{bigPeer, laterPeer, user}, store.Session{PeerTurnCount: 3},
			inputBatchSize{count: 1, bytes: inputReplyTextBytes - 20}, []string{"user"}},
		{"deferred with new starter", []pendingInput{deferred, ordinary}, store.Session{}, inputBatchSize{count: 30}, []string{"ledger", "approval"}},
		{"starter waits for room for deferred note", []pendingInput{deferred, ordinary}, store.Session{}, inputBatchSize{count: 31}, nil},
		{"taken starter does not qualify", []pendingInput{deferred}, store.Session{}, inputBatchSize{count: 1}, nil},
		{"deferred note reserves bytes before NOW", []pendingInput{now, deferred}, store.Session{},
			inputBatchSize{count: 30, bytes: inputReplyTextBytes - 10}, []string{"ledger", "interrupt"}},
		{"NOW still needs a slot", []pendingInput{now}, store.Session{}, inputBatchSize{count: 32}, nil},
		{"archived running agent note needs NOW", []pendingInput{user, agent}, store.Session{ArchivedAt: 1, State: store.SessionRunning},
			inputBatchSize{}, []string{"user"}},
		{"archived running agent note with NOW", []pendingInput{now, agent}, store.Session{ArchivedAt: 1, State: store.SessionRunning},
			inputBatchSize{}, []string{"interrupt", "agent"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			selected := selectPendingInputs(tc.pending, tc.session, tc.taken)
			var got []string
			for _, in := range selected {
				got = append(got, in.InputID)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("selected %v, want %v", got, tc.want)
			}
		})
	}
}
