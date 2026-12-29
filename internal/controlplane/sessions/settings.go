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
	Chosen    string `json:"chosen"`
	Effective string `json:"effective"`
	Reason    string `json:"reason,omitempty"`
}

func (c *Conn) recordModelFallback(ctx context.Context, tx store.Ops, before, after store.Session, now int64) (int64, error) {
	var events []store.EventInput
	for _, n := range []settingNotice{
		{"speed", before.Speed, after.Speed, "model_unsupported"},
		{"effort", before.Effort, after.Effort, "model_unsupported"},
	} {
		if n.Chosen == n.Effective {
			continue
		}
		data, err := json.Marshal(n)
		if err != nil {
			return 0, err
		}
		events = append(events, store.EventInput{Kind: store.EventKindSettingChanged, At: now, Payload: data, Boundary: true})
	}
	if len(events) == 0 {
		return 0, nil
	}
	res, err := tx.AppendEvents(ctx, before.ID, nil, events, c.s.cfg.MaxViewBytes)
	if err != nil {
		return 0, err
	}
	return res.Seqs[len(res.Seqs)-1], nil
}

func (c *Conn) reportSettings(ctx context.Context, f store.Fence, r *pb.ReportSettings) *pb.SessionReply {
	if len(r.GetReason()) > 512 {
		return invalidReply("invalid settings report")
	}
	var seq int64
	var changed bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var notice settingNotice
		var before store.Session
		if m := r.GetModel(); m != nil {
			var err error
			before, err = tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
			if err != nil {
				return err
			}
			notice = settingNotice{"model", m.Applied, m.Effective, r.Reason}
		} else if e := r.GetEffort(); e != nil {
			notice = settingNotice{"effort", e.Applied, e.Effective, r.Reason}
		}
		if notice.Setting != "" {
			replaced, err := tx.ApplySelectionReport(ctx, f, notice.Setting, notice.Chosen, notice.Effective)
			if err != nil || !replaced {
				return err
			}
		} else {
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
			} else if fast := r.GetSpeed(); fast != nil {
				if !store.ValidSpeed(s.Agent, fast.Applied) || !store.ValidSpeed(s.Agent, fast.Effective) {
					return store.ErrInvalid
				}
				if fast.Applied != s.Speed {
					return nil
				}
				if fast.Applied != fast.Effective {
					notice = settingNotice{"speed", fast.Applied, fast.Effective, r.Reason}
					s.Speed = fast.Effective
				} else if s.EffectiveSpeed != nil && *s.EffectiveSpeed == fast.Effective {
					return nil
				}
				s.EffectiveSpeed = &fast.Effective
			} else {
				return store.ErrInvalid
			}
			if err := tx.SaveSettings(ctx, s); err != nil {
				return err
			}
		}
		changed = true
		if notice.Setting == "" {
			return nil
		}
		data, err := json.Marshal(notice)
		if err != nil {
			return err
		}
		res, err := tx.AppendEvents(ctx, f.SessionID, nil, []store.EventInput{{Kind: store.EventKindSettingChanged, At: f.Now, Payload: data, Boundary: true}}, c.s.cfg.MaxViewBytes)
		if err != nil {
			return err
		}
		seq = res.Seqs[0]
		if notice.Setting == "model" {
			after, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
			if err != nil {
				return err
			}
			last, err := c.recordModelFallback(ctx, tx, before, after, f.Now)
			if err != nil {
				return err
			}
			seq = max(seq, last)
		}
		return nil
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
