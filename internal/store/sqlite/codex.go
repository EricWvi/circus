package sqlite

import (
	"context"
	"encoding/json"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) WorkerUsesProvider(ctx context.Context, workerID, providerID string, now int64) (bool, error) {
	var used bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_leases
		WHERE holder_worker_id = ? AND provider_id = ? AND expires_at > ?)`, workerID, providerID, now).Scan(&used)
	return used, mapErr(err)
}

func (o *ops) ProviderHasLease(ctx context.Context, providerID string, now int64) (bool, error) {
	var used bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_leases
		WHERE holder_worker_id IS NOT NULL AND provider_id = ? AND expires_at > ?)`, providerID, now).Scan(&used)
	return used, mapErr(err)
}

func (o *ops) SetCodexProviderReport(ctx context.Context, p store.Provider, r store.CodexProviderReport) (bool, error) {
	if p.Kind != store.ProviderKindCodex || r.Usage == nil && r.Account == nil ||
		p.Credential != store.ProviderCredentialCodexChatGPT && (r.Usage != nil || r.Account != nil) {
		return false, store.ErrInvalid
	}
	var usage, account any
	if r.Usage != nil {
		if err := store.CheckProviderUsage(*r.Usage); err != nil {
			return false, err
		}
		for _, w := range r.Usage.Windows {
			if w.CodexLimitID == "" || len(w.CodexLimitID) > 128 || w.Status != "" || w.ModelScoped {
				return false, store.ErrInvalid
			}
		}
		data, err := json.Marshal(r.Usage)
		if err != nil {
			return false, err
		}
		usage = string(data)
	}
	clearObservations := false
	if r.Account != nil {
		if err := r.Account.Validate(); err != nil {
			return false, err
		}
		data, err := json.Marshal(r.Account)
		if err != nil {
			return false, err
		}
		account = string(data)
		clearObservations = r.Account.State != store.CodexLoggedIn
	}
	n, err := o.exec(ctx, `UPDATE providers SET
		usage = CASE WHEN ?1 THEN NULL
			WHEN ?2 IS NOT NULL AND (usage IS NULL OR json_extract(usage, '$.observed_at') <= ?3) THEN ?2
			ELSE usage END,
		codex_account = COALESCE(?4, codex_account),
		codex_account_conn_id = CASE WHEN ?4 IS NOT NULL THEN ?5 ELSE codex_account_conn_id END
		WHERE id = ?6 AND user_id = ?7 AND kind = 'codex' AND updated_at = ?8 AND credential = ?9`,
		clearObservations, usage, usageObservedAt(r.Usage), account, r.ConnID, p.ID, p.UserID, p.UpdatedAt, string(p.Credential))
	return n > 0, err
}

func usageObservedAt(u *store.ProviderUsage) int64 {
	if u == nil {
		return 0
	}
	return u.ObservedAt
}

func (o *ops) CodexTunnelAuthority(ctx context.Context, user, device, worker, boot, conn, credential string, now int64) (store.CodexTunnelAuthority, error) {
	out, err := o.CodexTunnelAuthorities(ctx, []store.CodexTunnelScope{{
		User: user, Device: device, Worker: worker, Boot: boot, Conn: conn, Credential: credential,
	}}, now)
	if err != nil {
		return store.CodexTunnelAuthority{}, err
	}
	return out[0], nil
}

func (o *ops) CodexTunnelAuthorities(ctx context.Context, scopes []store.CodexTunnelScope, now int64) ([]store.CodexTunnelAuthority, error) {
	data, err := json.Marshal(scopes)
	if err != nil {
		return nil, err
	}
	rows, err := o.q.QueryContext(ctx, `WITH scopes AS (
		SELECT key, value->>'User' AS user, value->>'Device' AS device, value->>'Worker' AS worker,
			value->>'Boot' AS boot, value->>'Conn' AS conn, value->>'Credential' AS credential
		FROM json_each(?1)
	)
	SELECT
		EXISTS (SELECT 1 FROM devices WHERE id = a.device AND user_id = a.user AND deleted_at IS NULL)
		AND (a.credential = '' OR EXISTS (SELECT 1 FROM credentials WHERE id = a.credential AND revoked_at IS NULL)),
		EXISTS (SELECT 1 FROM workers WHERE id = a.worker AND user_id = a.user AND current_boot_id = a.boot AND deleted_at IS NULL),
		COALESCE((SELECT MAX(l.expires_at) FROM session_leases l JOIN sessions s USING (session_id)
			WHERE l.holder_worker_id = a.worker AND l.holder_boot_id = a.boot AND (a.conn = '' OR l.holder_conn_id = a.conn)
			AND l.expires_at > ?2 AND s.user_id = a.user AND s.default_device_id = a.device
			AND s.agent = 'codex' AND NOT s.local AND s.state <> 'read_only'), 0)
	FROM scopes a ORDER BY a.key`, string(data), now)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(row scanner) (a store.CodexTunnelAuthority, err error) {
		err = mapErr(row.Scan(&a.DeviceValid, &a.BootCurrent, &a.ExpiresAt))
		a.LiveLease = a.ExpiresAt > now
		return
	})
}

func (o *ops) MarkCodexEnvironmentLost(ctx context.Context, device, worker, boot string) error {
	_, err := o.exec(ctx, `UPDATE session_turns SET codex_environment_lost = 1 WHERE ended_at IS NULL
		AND (session_id, epoch) IN (
			SELECT s.session_id, l.epoch FROM session_leases l JOIN sessions s USING (session_id)
			WHERE l.holder_worker_id = ?1 AND l.holder_boot_id = ?2 AND s.default_device_id = ?3
			AND s.agent = 'codex' AND NOT s.local)`, worker, boot, device)
	return err
}
