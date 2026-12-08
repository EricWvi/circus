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
	if p.Kind != store.ProviderKindCodex || r.Catalog == nil && r.Usage == nil && r.Account == nil ||
		p.Credential != store.ProviderCredentialCodexChatGPT && (r.Usage != nil || r.Account != nil) {
		return false, store.ErrInvalid
	}
	var catalog, usage, account any
	if r.Catalog != nil {
		if r.CatalogAt <= 0 {
			return false, invalid("the catalog needs an observation time")
		}
		if err := store.CheckCodexCatalog(*r.Catalog); err != nil {
			return false, err
		}
		data, err := json.Marshal(r.Catalog)
		if err != nil {
			return false, err
		}
		catalog = string(data)
	}
	if r.Usage != nil {
		if err := store.CheckProviderUsage(*r.Usage); err != nil {
			return false, err
		}
		for _, w := range r.Usage.Windows {
			if w.CodexLimitID == "" || len(w.CodexLimitID) > 128 || w.Status != "" {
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
		codex_catalog = CASE WHEN ?1 THEN NULL
            WHEN ?2 IS NOT NULL AND codex_catalog_at <= ?10 THEN ?2 ELSE codex_catalog END,
        codex_catalog_at = CASE WHEN ?1 THEN 0
            WHEN ?2 IS NOT NULL AND codex_catalog_at <= ?10 THEN ?10 ELSE codex_catalog_at END,
		usage = CASE WHEN ?1 THEN NULL
			WHEN ?3 IS NOT NULL AND (usage IS NULL OR json_extract(usage, '$.observed_at') <= ?4) THEN ?3
			ELSE usage END,
		codex_account = COALESCE(?5, codex_account),
		codex_account_conn_id = CASE WHEN ?5 IS NOT NULL THEN ?6 ELSE codex_account_conn_id END
		WHERE id = ?7 AND user_id = ?8 AND kind = 'codex' AND updated_at = ?9 AND credential = ?11`,
		clearObservations, catalog, usage, usageObservedAt(r.Usage), account, r.ConnID, p.ID, p.UserID, p.UpdatedAt, r.CatalogAt, string(p.Credential))
	return n > 0, err
}

func usageObservedAt(u *store.ProviderUsage) int64 {
	if u == nil {
		return 0
	}
	return u.ObservedAt
}
