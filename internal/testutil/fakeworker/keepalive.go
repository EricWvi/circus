package fakeworker

import (
	"context"
	"errors"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func (s *session) reportCache(t *turn) error {
	ttl := s.w.opts.CacheTTL
	if ttl == pb.CacheTtl_CACHE_TTL_UNSPECIFIED {
		ttl = pb.CacheTtl_CACHE_TTL_5M
	}
	_, err := s.request(wc.Op(s.id, s.epoch, &pb.ReportCache{
		RequestStartedMsAgo: s.w.opts.Clock.Now().Sub(t.started).Milliseconds(),
		Ttl:                 ttl, ContextTokens: uint64(max(0, s.usedTokens)), PrefixStable: t.no >= 2, ProviderId: s.providerID, Model: s.model,
	}))
	return err
}

// A hold refresh belongs to the live binding. A fresh read is queued
// after reconnect, so an idle session can keep timing out while offline.
func (s *session) refreshKeepaliveHold(link *connection) error {
	if link == nil {
		return nil
	}
	r, err := s.requestOn(s.ctx, wc.State(s.id, s.epoch, pb.GetSessionState_SECTION_NONE), link)
	if errors.Is(err, errLink) {
		return nil
	}
	if err != nil {
		return err
	}
	state := r.GetState().GetState()
	s.interrupt = max(s.interrupt, state.GetInterruptTurnNo())
	return releaseForState(state)
}

// serveKeepaliveOnly waits for a fork or real work without launching a CLI.
func (s *session) serveKeepaliveOnly() (bool, error) {
	for {
		s.w.mu.Lock()
		h, link := s.pending, s.w.link
		s.pending = hints{}
		s.w.mu.Unlock()
		if h.keepalive != nil {
			if err := s.answerKeepalive(h.keepalive, h.cancelKeepalive(h.keepalive) || h.inputs || h.jobs || h.releaseRequired); err != nil {
				return false, err
			}
		}
		if h.releaseRequired {
			return false, errReleaseRequired
		}
		if h.keepaliveChanged {
			if err := s.refreshKeepaliveHold(link); err != nil {
				return false, err
			}
		}
		promoted, hasSlot, err := s.takeKeepaliveInputs()
		if rejected(err, pb.SessionReply_Rejected_CODE_PROVIDER_FULL) || rejected(err, pb.SessionReply_Rejected_CODE_PROVIDER_EXHAUSTED) {
			return false, nil
		}
		if err != nil || promoted {
			return promoted, err
		}
		if h.keepalive != nil || h.release || h.jobs || (h.inputs && !hasSlot) {
			return false, nil
		}
		select {
		case <-s.ctx.Done():
			return false, context.Cause(s.ctx)
		case <-s.wake:
		}
	}
}

// Reserve a local slot until the control plane has admitted TakeInputs.
func (s *session) takeKeepaliveInputs() (promoted, hasSlot bool, err error) {
	s.w.mu.Lock()
	hasSlot = s.w.hasSessionSlot()
	s.promoting = hasSlot
	s.w.mu.Unlock()
	if !hasSlot {
		return false, false, nil
	}
	err = s.takeInputs()
	promoted = err == nil && len(s.inputs) != 0
	s.w.mu.Lock()
	s.promoting = false
	s.keepaliveOnly = !promoted
	s.w.mu.Unlock()
	return promoted, true, err
}

func (h hints) cancelKeepalive(a *pb.WorkerEvent_Keepalive) bool {
	return h.keepaliveCancel.GetAttemptId() == a.GetAttemptId() && h.keepaliveCancel.GetEpoch() == a.GetEpoch()
}

func (s *session) answerKeepalive(a *pb.WorkerEvent_Keepalive, canceled bool) error {
	if a.GetEpoch() != s.epoch {
		return nil
	}
	s.w.mu.Lock()
	link := s.w.link
	s.w.mu.Unlock()
	if link == nil {
		return nil
	}
	opts := s.w.opts
	now := opts.Clock.Now
	start := now()
	outcome := opts.KeepaliveOutcome
	if outcome == pb.ReportKeepalive_OUTCOME_UNSPECIFIED {
		outcome = pb.ReportKeepalive_OUTCOME_OK
	}
	if !canceled {
		r, err := s.request(wc.LaunchEnv(s.id, s.epoch))
		if err != nil {
			if !rejected(err, pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE) {
				return err
			}
			outcome = pb.ReportKeepalive_OUTCOME_FAILED
		} else if r.GetLaunchEnv() == nil {
			outcome = pb.ReportKeepalive_OUTCOME_FAILED
		}
		if opts.KeepaliveStarted != nil {
			opts.KeepaliveStarted(a)
		}
		if opts.KeepaliveDelay > 0 {
			delay := min(opts.KeepaliveDelay, time.Duration(a.GetTimeoutMs())*time.Millisecond)
			if delay < opts.KeepaliveDelay {
				outcome = pb.ReportKeepalive_OUTCOME_FAILED
			}
			alarm := opts.Clock.After(delay)
		wait:
			for !canceled {
				s.w.mu.Lock()
				h := s.pending
				s.w.mu.Unlock()
				canceled = h.cancelKeepalive(a) || h.inputs || h.jobs || h.releaseRequired
				if canceled {
					break
				}
				select {
				case <-alarm:
					break wait
				case <-s.wake:
				case <-link.c.Done():
					return nil
				case <-s.ctx.Done():
					return context.Cause(s.ctx)
				}
			}
		}
	}
	if canceled {
		outcome = pb.ReportKeepalive_OUTCOME_CANCELED
	}
	finished := now()
	report := &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: outcome,
		StartedMsAgo: finished.Sub(start).Milliseconds(), DurationMs: finished.Sub(start).Milliseconds()}
	switch outcome {
	case pb.ReportKeepalive_OUTCOME_OK:
		report.InputTokens, report.CacheReadTokens = 1, a.GetContextTokens()
	case pb.ReportKeepalive_OUTCOME_PREFIX_CHANGED:
		report.InputTokens, report.CacheCreationTokens = 1, a.GetContextTokens()
	}
	_, err := s.request(wc.Op(s.id, s.epoch, report))
	return err
}
