package link

import (
	"context"
	"errors"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/daemon/fstools"
)

var errSuperseded = errors.New("search superseded")

type activeSearch struct {
	link   *connection
	id     string
	cancel context.CancelCauseFunc
	done   chan struct{}
}

// Register on the reader, in arrival order. Only the worker waits for
// the previous search to reap its process, including across reconnects.
func (c *Client) startSearch(a *connection, q *pb.DeviceQuery) {
	session := q.GetSearchSessionFiles().GetRequest().GetSessionId()
	if q.GetSearchSessionFileContents() != nil {
		session = q.GetSearchSessionFileContents().GetRequest().GetSessionId()
	}
	if session == "" {
		c.replyDeviceQuery(a, q.RequestId, pb.DeviceQueryError_CODE_INVALID, nil)
		return
	}
	c.mu.Lock()
	if c.stopping.Load() {
		c.mu.Unlock()
		c.replyDeviceQuery(a, q.RequestId, pb.DeviceQueryError_CODE_SHUTTING_DOWN, nil)
		return
	}
	parent, stop := context.WithCancelCause(a.ctx)
	job := &activeSearch{a, q.RequestId, stop, make(chan struct{})}
	prev := c.searches[session]
	c.searches[session] = job
	if prev != nil {
		prev.cancel(errSuperseded)
	}
	c.mu.Unlock()

	ctx, cancel := clock.WithTimeout(parent, c.opts.Clock, 30*time.Second)
	go func() {
		defer close(job.done)
		defer stop(nil)
		defer cancel()
		if prev != nil {
			<-prev.done
		}
		var result *pb.DeviceQueryResult
		if parent.Err() == nil {
			result = fstools.SearchSession(ctx, &c.searchEngine, q)
			result.RequestId = q.RequestId
		}
		c.mu.Lock()
		if c.searches[session] == job {
			delete(c.searches, session)
		}
		c.mu.Unlock()
		switch {
		case c.stopping.Load():
			c.replyDeviceQuery(a, job.id, pb.DeviceQueryError_CODE_SHUTTING_DOWN, nil)
		case errors.Is(context.Cause(parent), errSuperseded):
			c.replyDeviceQuery(a, job.id, pb.DeviceQueryError_CODE_FILES_SEARCH_SUPERSEDED, nil)
		case parent.Err() == nil:
			c.replyDeviceQuery(a, job.id, 0, result)
		}
	}()
}

func (c *Client) cancelDeviceQuery(a *connection, id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if cancel := a.gitReads[id]; cancel != nil {
		cancel()
		return
	}
	for _, job := range c.searches {
		if job.link == a && job.id == id {
			job.cancel(nil)
			return
		}
	}
}

func (c *Client) stopSearches() []<-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	var done []<-chan struct{}
	for _, job := range c.searches {
		job.cancel(nil)
		done = append(done, job.done)
	}
	return done
}
