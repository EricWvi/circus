package calls

import (
	"testing"

	"github.com/EricWvi/circus/internal/testutil/wait"
)

func TestWatchWithoutDeliverySkipsRouterLock(t *testing.T) {
	r := &router{
		watchers: map[string]int{"remote": 2},
		outputs:  map[string]outputRoute{"fg": {session: "remote"}},
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		stop := r.WatchOutput("local")
		stop()
		r.changeWatchers("remote", -1)
	}()
	wait.Recv(t, done)
	if r.watching("local") || !r.watching("remote") {
		t.Fatal("incorrect watcher counts")
	}
}
