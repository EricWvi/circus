package link

import (
	"context"
	"errors"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/daemon/dirlist"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/wire"
)

const (
	maxDeviceQueries  = 4
	deviceQueryBudget = 5 * time.Second
	markerBudget      = min(2*time.Second, deviceQueryBudget-time.Second)
)

func (c *Client) tryOutsideRead() bool {
	select {
	case c.outsideSlots <- struct{}{}:
		return true
	default:
		return false
	}
}

func (c *Client) deviceQuery(a *connection, q *circusv1.DeviceQuery) {
	id := q.GetRequestId()
	feature := wire.DeviceQueryFeature(q)
	switch {
	case !identifier.Valid(id, false):
		c.replyDeviceQuery(a, "", circusv1.DeviceQueryError_CODE_INVALID, nil)
	case c.stopping.Load():
		c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_SHUTTING_DOWN, nil)
	case feature == "":
		c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_UNSUPPORTED, nil)
	case feature == wire.FeatureSearchSessionFiles || feature == wire.FeatureSearchSessionFileContents:
		c.startSearch(a, q)
	default:
		// Previews always need outside capacity. Listings only find out
		// while walking the path on the worker goroutine.
		if feature == wire.FeaturePreviewSessionFile && !c.tryOutsideRead() {
			c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_BUSY, nil)
			return
		}
		select {
		case c.querySlots <- struct{}{}:
			started := c.opts.Clock.Now()
			alarm := c.opts.Clock.After(deviceQueryBudget)
			go c.runDeviceQuery(a, q, feature, started, alarm)
		default:
			if feature == wire.FeaturePreviewSessionFile {
				<-c.outsideSlots
			}
			c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_BUSY, nil)
		}
	}
}

func (c *Client) runDeviceQuery(a *connection, q *circusv1.DeviceQuery, feature string, started time.Time, alarm <-chan time.Time) {
	defer func() { <-c.querySlots }()
	// Every exit after starting the worker waits for done, even on timeout.
	outside := feature == wire.FeaturePreviewSessionFile
	defer func() {
		if outside {
			<-c.outsideSlots
		}
	}()
	id := q.GetRequestId()
	if a.ctx.Err() != nil {
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	defer cancel()
	stop := context.AfterFunc(c.queryCtx, cancel)
	defer stop()
	done := make(chan *circusv1.DeviceQueryResult, 1)
	go func() {
		result := &circusv1.DeviceQueryResult{}
		switch feature {
		case wire.FeatureGitRemote:
			result.Outcome = &circusv1.DeviceQueryResult_GitRemote{GitRemote: c.readGitRemote(ctx, q.GetGitRemote().GetPath())}
		case wire.FeatureListDirectory:
			dir := q.GetListDirectory()
			result.Outcome = &circusv1.DeviceQueryResult_ListDirectory{ListDirectory: c.directories.Read(ctx, dir.Path, dir.IncludeHidden)}
		case wire.FeatureListSessionFiles:
			result = c.opts.sessionFileHandler(ctx, q.GetListSessionFiles(), true, func() bool {
				outside = c.tryOutsideRead()
				return outside
			})
		case wire.FeaturePreviewSessionFile:
			result = c.opts.sessionFileHandler(ctx, q.GetPreviewSessionFile(), false, nil)
		}
		result.RequestId = id
		done <- result
	}()

	reply := func(result *circusv1.DeviceQueryResult) {
		if c.stopping.Load() {
			c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_SHUTTING_DOWN, nil)
			return
		}
		if file := result.GetPreviewSessionFile(); file != nil {
			c.sendPreview(ctx, a, id, file)
		} else if result != nil {
			c.replyDeviceQuery(a, id, 0, result)
		}
	}
	timedOut := func() {
		result := &circusv1.DeviceQueryResult{RequestId: id}
		switch feature {
		case wire.FeatureListSessionFiles, wire.FeaturePreviewSessionFile:
			result.Outcome = &circusv1.DeviceQueryResult_Error{Error: &circusv1.DeviceQueryError{Code: circusv1.DeviceQueryError_CODE_FILES_TIMEOUT}}
		case wire.FeatureGitRemote:
			result.Outcome = &circusv1.DeviceQueryResult_GitRemote{GitRemote: &circusv1.GitRemoteResult{
				Error: circusv1.GitRemoteError_GIT_REMOTE_ERROR_TIMEOUT,
			}}
		default:
			listing := dirlist.Resolve(q.GetListDirectory().GetPath())
			listing.Error = circusv1.DirectoryError_DIRECTORY_ERROR_TIMEOUT
			result.Outcome = &circusv1.DeviceQueryResult_ListDirectory{ListDirectory: listing}
		}
		reply(result)
	}
	select {
	case result := <-done:
		if !c.opts.Clock.Now().Before(started.Add(deviceQueryBudget)) {
			timedOut()
		} else {
			if listing := result.GetListDirectory(); listing != nil {
				c.directories.Mark(ctx, c.opts.Clock, started.Add(markerBudget), listing)
			}
			reply(result)
		}
		return
	case <-alarm:
		cancel()
		timedOut()
	case <-ctx.Done():
		reply(nil)
	}

	// A filesystem call can outlive the reply. Keep the slot until the worker
	// returns and any child processes have been reaped, even across reconnects.
	<-done
}

func (c *Client) replyDeviceQuery(a *connection, id string, code circusv1.DeviceQueryError_Code, reply *circusv1.DeviceQueryResult) {
	if reply == nil {
		reply = &circusv1.DeviceQueryResult{RequestId: id, Outcome: &circusv1.DeviceQueryResult_Error{
			Error: &circusv1.DeviceQueryError{Code: code},
		}}
	}
	envelope := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_DeviceQueryResult{DeviceQueryResult: reply}}
	err := a.link.Send(a.ctx, envelope)
	if errors.Is(err, wire.ErrTooLarge) {
		// The link can reject a bounded result before enqueueing it.
		switch {
		case reply.GetListSessionFiles() != nil || reply.GetSearchSessionFiles() != nil || reply.GetSearchSessionFileContents() != nil:
			reply.Outcome = &circusv1.DeviceQueryResult_Error{Error: &circusv1.DeviceQueryError{Code: circusv1.DeviceQueryError_CODE_FILES_IO}}
			err = a.link.Send(a.ctx, envelope)
		case reply.GetListDirectory() != nil:
			result := reply.GetListDirectory()
			c.opts.Logger.Warn("directory listing exceeds link limit", "error", err)
			reply.Outcome = &circusv1.DeviceQueryResult_ListDirectory{ListDirectory: &circusv1.ListDirectoryResult{
				Path: result.Path, Parent: result.Parent, Home: result.Home, Error: circusv1.DirectoryError_DIRECTORY_ERROR_IO,
			}}
			err = a.link.Send(a.ctx, envelope)
		case reply.GetGitRemote().GetUrl() != "":
			c.opts.Logger.Warn("git remote result exceeds link limit", "error", err)
			reply.Outcome = &circusv1.DeviceQueryResult_GitRemote{GitRemote: &circusv1.GitRemoteResult{
				Error: circusv1.GitRemoteError_GIT_REMOTE_ERROR_FAILED,
			}}
			err = a.link.Send(a.ctx, envelope)
		}
	}
	if err != nil {
		c.opts.Logger.Debug("device query reply could not be sent", "error", err)
	}
}

// The query slot covers the transfer as well as the read. Wait for each
// write before queueing the next chunk, including across a slow link.
func (c *Client) sendPreview(ctx context.Context, a *connection, id string, file *circusv1.SessionFilePreview) {
	for off := 0; ; {
		end := min(off+wire.SessionFileChunkBytes, len(file.Data))
		chunk := &circusv1.SessionFilePreview{SizeBytes: file.SizeBytes, Offset: uint32(off), Data: file.Data[off:end], More: end < len(file.Data)}
		result := &circusv1.DeviceQueryResult{RequestId: id, Outcome: &circusv1.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: chunk}}
		sendCtx, cancel := clock.WithTimeout(ctx, c.opts.Clock, deviceQueryBudget)
		err := a.link.SendPreviewChunk(sendCtx, result)
		cancel()
		if err != nil {
			if errors.Is(err, wire.ErrTooLarge) {
				c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_FILES_IO, nil)
			} else if errors.Is(err, context.Canceled) && ctx.Err() == nil {
				c.replyDeviceQuery(a, id, circusv1.DeviceQueryError_CODE_FILES_TIMEOUT, nil)
			}
			return
		}
		if !chunk.More {
			return
		}
		off = end
	}
}
