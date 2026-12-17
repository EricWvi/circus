package sessions

import (
	"context"
	"encoding/json"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func PublishSettings(bus Events, id string, now int64) {
	bus.Ephemeral(id, &pb.SessionEvent{Kind: pb.SessionEvent_KIND_SETTINGS, Ephemeral: true, TsUnixMs: now, PayloadJson: "{}"})
}

type settingNotice struct {
	Setting   string `json:"setting"`
	Chosen    any    `json:"chosen"`
	Effective any    `json:"effective"`
	Reason    string `json:"reason,omitempty"`
}

func (c *Conn) reportSettings(ctx context.Context, f store.Fence, r *pb.ReportSettings) *pb.SessionReply {
	if len(r.GetReason()) > 512 || r.GetPermissionMode() == nil && r.GetFast() == nil {
		return invalidReply("invalid settings report")
	}
	var seq int64
	var changed bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.CheckFence(ctx, f); err != nil {
			return err
		}
		s, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if s.ParentSessionID != "" {
			return store.ErrInvalid
		}
		var notice settingNotice
		if m := r.GetPermissionMode(); m != nil {
			valid := store.ValidClaudePermissionMode
			canonical := func(mode string) string {
				if mode == "" {
					return "auto"
				}
				return mode
			}
			if s.Agent == store.AgentCodex {
				valid = store.ValidCodexPermissionMode
				canonical = store.CanonicalCodexPermissionMode
			}
			if !valid(m.Applied) || !valid(m.Effective) {
				return store.ErrInvalid
			}
			applied, effective := canonical(m.Applied), canonical(m.Effective)
			if applied != canonical(s.PermissionMode) {
				return nil
			}
			if applied != effective {
				notice = settingNotice{"permission_mode", applied, effective, r.Reason}
				s.PermissionMode = effective
			} else if s.EffectivePermissionMode != nil && canonical(*s.EffectivePermissionMode) == effective {
				return nil
			}
			mode := s.PermissionMode
			s.EffectivePermissionMode = &mode
		} else {
			fast := r.GetFast()
			if fast.Applied != s.Fast {
				return nil
			}
			if fast.Applied != fast.Effective {
				notice = settingNotice{"fast", fast.Applied, fast.Effective, r.Reason}
				s.Fast = fast.Effective
			} else if s.EffectiveFast != nil && *s.EffectiveFast == fast.Effective {
				return nil
			}
			s.EffectiveFast = &fast.Effective
		}
		if err := tx.SaveSettings(ctx, s); err != nil {
			return err
		}
		changed = true
		if notice.Setting == "" {
			return nil
		}
		data, err := json.Marshal(notice)
		if err != nil {
			return err
		}
		res, err := tx.AppendEvents(ctx, s.ID, nil, []store.EventInput{{Kind: store.EventKindSettingChanged, At: f.Now, Payload: data, Boundary: true}}, c.s.cfg.MaxViewBytes)
		if err == nil {
			seq = res.Seqs[0]
		}
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "report settings", err)
	}
	if seq != 0 {
		c.s.cfg.Bus.Durable(f.SessionID, uint64(seq))
	}
	if changed {
		PublishSettings(c.s.cfg.Bus, f.SessionID, f.Now)
	}
	return ok(false)
}
