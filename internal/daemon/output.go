package daemon

import (
	"context"
	"sync"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/daemon/toolcontext"
)

// The capture and interest can arrive in either order. A reader only runs
// while both exist. Neither disk reads nor timers hold up completion.
type callOutput struct {
	mu      sync.Mutex
	clock   Clock
	read    toolcontext.OutputReader
	link    context.Context
	send    func(*pb.CallOutput) bool
	changed chan struct{} // non-nil while the single poller is running
	next    time.Time
}

func (o *callOutput) setReader(read toolcontext.OutputReader) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.read = read
	if read == nil {
		o.send, o.link = nil, nil
	}
	o.update()
}

// WatchOutput sets connection-scoped interest. A nil send withdraws it.
// send must only try to enqueue the snapshot and never wait for delivery.
func (d *Dispatcher) WatchOutput(link context.Context, id string, send func(*pb.CallOutput) bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	r := d.calls[id]
	if r == nil || r.output == nil {
		return
	}
	o := r.output
	o.mu.Lock()
	defer o.mu.Unlock()
	o.link, o.send = link, send
	o.update()
}

// Called under mu. Wake a sleeping poller, or let an in-flight read finish
// and use the latest subscription. A repeated request also needs a snapshot.
func (o *callOutput) update() {
	if o.changed != nil {
		close(o.changed)
		o.changed = make(chan struct{})
	} else if o.read != nil && o.send != nil {
		o.changed = make(chan struct{})
		go o.poll()
	}
}

func (o *callOutput) poll() {
	o.mu.Lock()
	defer o.mu.Unlock()
	defer func() {
		o.changed, o.link, o.send = nil, nil, nil
	}()
	var last *pb.CallOutput
	next := o.next
	for o.read != nil && o.send != nil && o.link.Err() == nil {
		changed := o.changed
		if next.After(o.clock.Now()) {
			done := o.link.Done()
			o.mu.Unlock()
			select {
			case <-done:
			case <-changed:
			case <-clock.Until(o.clock, next):
			}
			o.mu.Lock()
			if changed != o.changed {
				last = nil
				next = o.next // Only a successful report limits a new subscription.
			}
			continue
		}
		read := o.read
		o.mu.Unlock()
		snapshot := read()
		o.mu.Lock()
		if o.read == nil || o.send == nil || o.link.Err() != nil {
			return
		}
		if changed != o.changed {
			last = nil
		}
		next = o.clock.Now().Add(500 * time.Millisecond)
		if snapshot != nil && (snapshot.TotalBytes != last.GetTotalBytes() || snapshot.Output != last.GetOutput()) && o.send(snapshot) {
			last = snapshot
			o.next = next
		}
	}
}
