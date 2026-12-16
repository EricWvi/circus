package sqlite

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/store"
)

// Providers.

// providerQuery reads providers with their live lease count at ?1.
const providerQuery = `SELECT p.id, p.user_id, p.name, p.kind, p.credential, p.base_url, p.scheme, p.fable_model, p.opus_model,
	p.sonnet_model, p.haiku_model, p.max_sessions, p.secrets, p.key_last4, p.env_names, p.env_last4, p.created_at, p.updated_at,
	p.credential_version, p.usage, p.codex_worker_id, p.codex_account, p.codex_account_conn_id,
	(SELECT json_group_array(json_object('WorkerID', m.worker_id, 'AgentVersion', m.agent_version,
		'ReportedAt', m.reported_at, 'Models', json(m.models_json)) ORDER BY m.worker_id)
		FROM worker_provider_models m WHERE m.provider_id = p.id AND m.provider_updated_at = p.updated_at),
	(SELECT COUNT(*) FROM session_leases l WHERE l.provider_id = p.id AND l.holder_worker_id IS NOT NULL AND l.keepalive_only = 0 AND l.expires_at > ?1)
	FROM providers p WHERE p.user_id = ?2`

func scanProvider(s scanner) (store.Provider, error) {
	var p store.Provider
	var kind, credential, scheme, names, last4, workerModels string
	var usage, account sql.NullString
	err := s.Scan(&p.ID, &p.UserID, &p.Name, &kind, &credential, &p.BaseURL, &scheme, &p.FableModel, &p.OpusModel, &p.SonnetModel,
		&p.HaikuModel, &p.MaxSessions, &p.Secrets, &p.KeyLast4, &names, &last4, &p.CreatedAt, &p.UpdatedAt,
		&p.CredentialVersion, &usage, &p.CodexWorkerID, &account, &p.CodexAccountConnID, &workerModels, &p.LeasedSessions)
	if err != nil {
		return p, mapErr(err)
	}
	p.Kind, p.Credential, p.Scheme = store.ProviderKind(kind), store.ProviderCredential(credential), store.ProviderScheme(scheme)
	if account.Valid {
		if err := json.Unmarshal([]byte(account.String), &p.CodexAccount); err != nil {
			return p, err
		}
	}
	if usage.Valid {
		p.Usage = new(store.ProviderUsage)
		if err := json.Unmarshal([]byte(usage.String), p.Usage); err != nil {
			return p, err
		}
	}
	if workerModels != "[]" {
		if err := json.Unmarshal([]byte(workerModels), &p.WorkerModels); err != nil {
			return p, err
		}
	}
	if err := json.Unmarshal([]byte(names), &p.EnvNames); err != nil {
		return p, err
	}
	if err := json.Unmarshal([]byte(last4), &p.EnvLast4); err != nil {
		return p, err
	}
	if len(p.EnvNames) == 0 {
		p.EnvNames, p.EnvLast4 = nil, nil
	}
	return p, nil
}

// providersSQL reads a user's providers, providerSQL one of them (?3).
var (
	providersSQL = fixedSQL(providerQuery + ` ORDER BY p.name_key, p.id`)
	providerSQL  = fixedSQL(providerQuery + ` AND p.id = ?3 ORDER BY p.name_key, p.id`)
)

// queryProviders reads the user's providers that query (providersSQL or
// providerSQL) selects with the live workers whose agent of the provider's
// kind uses them, in one transaction.
func (o *ops) queryProviders(ctx context.Context, now int64, userID, query string, args ...any) ([]store.Provider, error) {
	var out []store.Provider
	err := o.atomic(ctx, func(tx *ops) error {
		rows, err := tx.q.QueryContext(ctx, query, append([]any{now, userID}, args...)...)
		if err != nil {
			return mapErr(err)
		}
		if out, err = collect(rows, scanProvider); err != nil {
			return err
		}
		if len(out) == 0 {
			return nil
		}
		ids := make([]string, len(out))
		index := make(map[string]int, len(out))
		for i, p := range out {
			ids[i], index[p.ID] = p.ID, i
		}
		rows, err = tx.q.QueryContext(ctx, `SELECT a.provider_id, a.worker_id FROM worker_agents a
			JOIN workers w ON w.id = a.worker_id AND w.deleted_at IS NULL
			JOIN providers p ON p.id = a.provider_id AND p.kind = a.agent
			WHERE a.provider_id IN (`+placeholders(len(ids))+`) ORDER BY a.provider_id, a.worker_id`, anys(ids)...)
		if err != nil {
			return mapErr(err)
		}
		pairs, err := collect(rows, func(s scanner) ([2]string, error) {
			var p [2]string
			return p, mapErr(s.Scan(&p[0], &p[1]))
		})
		if err != nil {
			return err
		}
		for _, p := range pairs {
			i := index[p[0]]
			out[i].WorkerIDs = append(out[i].WorkerIDs, p[1])
		}
		return nil
	})
	return out, err
}

func (o *ops) GetProvider(ctx context.Context, userID, providerID string, now int64) (store.Provider, error) {
	if err := store.CheckID("user id", userID); err != nil {
		return store.Provider{}, err
	}
	if err := store.CheckID("provider id", providerID); err != nil {
		return store.Provider{}, err
	}
	if now == 0 {
		return store.Provider{}, invalid("GetProvider needs a time")
	}
	ps, err := o.queryProviders(ctx, now, userID, providerSQL, providerID)
	if err != nil {
		return store.Provider{}, err
	}
	if len(ps) == 0 {
		return store.Provider{}, store.ErrNotFound
	}
	return ps[0], nil
}

func (o *ops) ListProviders(ctx context.Context, userID string, now int64) ([]store.Provider, error) {
	if err := store.CheckID("user id", userID); err != nil {
		return nil, err
	}
	if now == 0 {
		return nil, invalid("ListProviders needs a time")
	}
	return o.queryProviders(ctx, now, userID, providersSQL)
}

func (o *ops) CountProviderLeases(ctx context.Context, providerID string, now int64) (int, error) {
	if err := store.CheckID("provider id", providerID); err != nil {
		return 0, err
	}
	if now == 0 {
		return 0, invalid("CountProviderLeases needs a time")
	}
	return o.count(ctx, `SELECT COUNT(*) FROM session_leases WHERE provider_id = ? AND holder_worker_id IS NOT NULL AND keepalive_only = 0 AND expires_at > ?`,
		providerID, now)
}

// providerNameTaken reports ErrExists when another provider of the user
// (not exceptID) has a name with this key.
func (o *ops) providerNameTaken(ctx context.Context, userID, key, exceptID string) error {
	n, err := o.count(ctx, `SELECT COUNT(*) FROM providers WHERE user_id = ? AND name_key = ? AND id <> ?`, userID, key, exceptID)
	if err != nil {
		return err
	}
	if n > 0 {
		return store.ErrExists
	}
	return nil
}

func jsonList(v []string) string {
	if len(v) == 0 {
		return "[]"
	}
	b, _ := json.Marshal(v) // strings always encode
	return string(b)
}

func (o *ops) CreateProvider(ctx context.Context, p store.Provider) (store.Provider, error) {
	if err := store.CheckProvider(p); err != nil {
		return store.Provider{}, err
	}
	var out store.Provider
	err := o.unit(ctx, func(tx *ops) error {
		var exists int
		if err := tx.q.QueryRow(ctx, `SELECT 1 FROM users WHERE id = ?`, p.UserID).Scan(&exists); err != nil {
			return mapErr(err)
		}
		n, err := tx.count(ctx, `SELECT COUNT(*) FROM providers WHERE user_id = ?`, p.UserID)
		if err != nil {
			return err
		}
		if n >= store.MaxProvidersPerUser {
			return store.ErrLimit
		}
		if p.CodexWorkerID != "" {
			worker, err := tx.GetIdentity(ctx, store.KindWorker, p.CodexWorkerID)
			if err != nil {
				return err
			}
			if worker.UserID != p.UserID || worker.DeletedAt != 0 {
				return store.ErrNotFound
			}
			agents, err := tx.ListWorkerAgents(ctx, worker.ID)
			if err != nil {
				return err
			}
			if a, ok := agents.Get(store.AgentCodex); !ok || a.Status.State == "" {
				return store.ErrInvalid
			}
			p.Secrets = []byte{}
		}
		key := store.ProjectNameKey(p.Name)
		if err := tx.providerNameTaken(ctx, p.UserID, key, p.ID); err != nil {
			return err
		}
		if _, err := tx.exec(ctx, `INSERT INTO providers (id, user_id, name, name_key, kind, credential, base_url, scheme, fable_model,
			opus_model, sonnet_model, haiku_model, max_sessions, secrets, key_last4, env_names, env_last4, created_at,
			updated_at, credential_version, codex_worker_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			p.ID, p.UserID, p.Name, key, string(p.Kind), string(p.Credential), p.BaseURL, string(p.Scheme), p.FableModel, p.OpusModel,
			p.SonnetModel, p.HaikuModel, p.MaxSessions, p.Secrets, p.KeyLast4, jsonList(p.EnvNames), jsonList(p.EnvLast4), p.CreatedAt, p.UpdatedAt, p.UpdatedAt, p.CodexWorkerID); err != nil {
			return err
		}
		out, err = tx.GetProvider(ctx, p.UserID, p.ID, p.CreatedAt)
		return err
	})
	if err != nil {
		return store.Provider{}, err
	}
	return out, nil
}

// sameProvider reports whether a and b store the same fields (UpdatedAt,
// CreatedAt, the reported usage and models, and the read-only workers and
// counts aside).
func sameProvider(a, b store.Provider) bool {
	return sameProviderAccount(a, b) && a.Name == b.Name && a.Kind == b.Kind &&
		a.FableModel == b.FableModel && a.OpusModel == b.OpusModel && a.SonnetModel == b.SonnetModel && a.HaikuModel == b.HaikuModel &&
		a.MaxSessions == b.MaxSessions && a.KeyLast4 == b.KeyLast4 && slices.Equal(a.EnvLast4, b.EnvLast4)
}

func sameProviderAccount(a, b store.Provider) bool {
	return a.Credential == b.Credential && a.BaseURL == b.BaseURL && a.Scheme == b.Scheme &&
		bytes.Equal(a.Secrets, b.Secrets) && slices.Equal(a.EnvNames, b.EnvNames)
}

func (o *ops) UpdateProvider(ctx context.Context, userID string, p store.Provider, expectedUpdatedAt *int64) (store.Provider, error) {
	if err := store.CheckID("user id", userID); err != nil {
		return store.Provider{}, err
	}
	if p.UserID == "" {
		p.UserID = userID
	}
	if p.UserID != userID {
		return store.Provider{}, invalid("provider of another user")
	}
	if p.CreatedAt == 0 {
		p.CreatedAt = 1 // checked against the stored row below
	}
	if err := store.CheckProvider(p); err != nil {
		return store.Provider{}, err
	}
	var out store.Provider
	err := o.unit(ctx, func(tx *ops) error {
		cur, err := tx.GetProvider(ctx, userID, p.ID, p.UpdatedAt)
		if err != nil {
			return err
		}
		if expectedUpdatedAt != nil && *expectedUpdatedAt != cur.UpdatedAt {
			return store.ErrProviderStale
		}
		if cur.Kind != p.Kind || cur.CodexWorkerID != p.CodexWorkerID ||
			cur.Kind == store.ProviderKindCodex && cur.Credential != p.Credential {
			return invalid("provider kind, Codex credential variant and worker binding are fixed")
		}
		if p.Credential == store.ProviderCredentialCodexChatGPT {
			p.Secrets = []byte{}
		}
		key := store.ProjectNameKey(p.Name)
		if err := tx.providerNameTaken(ctx, userID, key, p.ID); err != nil {
			return err
		}
		updatedAt := cur.UpdatedAt
		if !sameProvider(cur, p) {
			updatedAt = max(p.UpdatedAt, cur.UpdatedAt+1)
		}
		accountChanged := !sameProviderAccount(cur, p)
		credentialVersion := cur.CredentialVersion
		if accountChanged {
			credentialVersion = updatedAt
		}
		if _, err := tx.exec(ctx, `UPDATE providers SET name = ?, name_key = ?, credential = ?, base_url = ?, scheme = ?, fable_model = ?,
			opus_model = ?, sonnet_model = ?, haiku_model = ?, max_sessions = ?, secrets = ?, key_last4 = ?, env_names = ?, env_last4 = ?,
			updated_at = ?, credential_version = ?, usage = CASE WHEN ? THEN NULL ELSE usage END WHERE id = ?`,
			p.Name, key, string(p.Credential), p.BaseURL, string(p.Scheme), p.FableModel, p.OpusModel, p.SonnetModel, p.HaikuModel, p.MaxSessions,
			p.Secrets,
			p.KeyLast4, jsonList(p.EnvNames), jsonList(p.EnvLast4), updatedAt, credentialVersion, accountChanged, p.ID); err != nil {
			return err
		}
		out, err = tx.GetProvider(ctx, userID, p.ID, p.UpdatedAt)
		return err
	})
	if err != nil {
		return store.Provider{}, err
	}
	return out, nil
}

func (o *ops) DeleteProvider(ctx context.Context, userID, providerID string, now int64) error {
	if err := store.CheckID("user id", userID); err != nil {
		return err
	}
	if err := store.CheckID("provider id", providerID); err != nil {
		return err
	}
	if now == 0 {
		return invalid("DeleteProvider needs a time")
	}
	return o.unit(ctx, func(tx *ops) error {
		n, err := tx.count(ctx, `SELECT COUNT(*) FROM providers WHERE id = ? AND user_id = ?`, providerID, userID)
		if err != nil {
			return err
		}
		if n == 0 {
			return store.ErrNotFound
		}
		var inUse bool
		if err := tx.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_leases
			WHERE provider_id = ?1 AND holder_worker_id IS NOT NULL AND expires_at > ?2)
			OR EXISTS (SELECT 1 FROM worker_agents a JOIN workers w ON w.id = a.worker_id AND w.deleted_at IS NULL
			WHERE a.provider_id = ?1)`, providerID, now).Scan(&inUse); err != nil {
			return mapErr(err)
		}
		if inUse {
			return store.ErrProviderInUse
		}
		_, err = tx.exec(ctx, `DELETE FROM providers WHERE id = ?`, providerID)
		return err
	})
}

func (o *ops) SetProviderUsage(ctx context.Context, providerID string, u store.ProviderUsage) (bool, error) {
	if err := store.CheckID("provider id", providerID); err != nil {
		return false, err
	}
	if err := store.CheckClaudeUsage(u); err != nil {
		return false, err
	}
	stored := false
	err := o.unit(ctx, func(tx *ops) error {
		var kind store.ProviderKind
		var data sql.NullString
		if err := tx.q.QueryRow(ctx, `SELECT kind, usage FROM providers WHERE id = ?`, providerID).Scan(&kind, &data); err != nil {
			return mapErr(err)
		}
		if kind != store.ProviderKindClaudeCode {
			return store.ErrInvalid
		}
		var previous store.ProviderUsage
		if data.Valid {
			if err := json.Unmarshal([]byte(data.String), &previous); err != nil {
				return err
			}
			if previous.ObservedAt > u.ObservedAt {
				return nil
			}
		}
		merged := store.MergeClaudeUsage(previous.Windows, u.Windows)
		blob, err := json.Marshal(store.ProviderUsage{ObservedAt: u.ObservedAt, Windows: merged})
		if err != nil {
			return err
		}
		_, err = tx.exec(ctx, `UPDATE providers SET usage = ? WHERE id = ?`, string(blob), providerID)
		stored = err == nil
		return err
	})
	return stored, err
}

func (o *ops) SetWorkerProviderModels(ctx context.Context, workerID, providerID string, providerUpdatedAt int64, version string, models []store.OfferedModel, at int64) (bool, error) {
	if err := store.CheckID("worker id", workerID); err != nil {
		return false, err
	}
	if err := store.CheckID("provider id", providerID); err != nil {
		return false, err
	}
	if at <= 0 || len(version) > store.MaxAgentVersionBytes || !utf8.ValidString(version) {
		return false, invalid("invalid model report time or agent version")
	}
	var stored bool
	err := o.unit(ctx, func(tx *ops) error {
		var kind store.ProviderKind
		var current int64
		err := tx.q.QueryRow(ctx, `SELECT p.kind, p.updated_at FROM providers p JOIN workers w
			ON w.user_id = p.user_id WHERE p.id = ? AND w.id = ? AND w.deleted_at IS NULL`, providerID, workerID).Scan(&kind, &current)
		if err != nil {
			return mapErr(err)
		}
		if current != providerUpdatedAt {
			return nil
		}
		if err := store.CheckOfferedModels(kind, models); err != nil {
			return err
		}
		if models == nil {
			models = []store.OfferedModel{}
		}
		data, err := json.Marshal(models)
		if err != nil {
			return err
		}
		n, err := tx.exec(ctx, `INSERT INTO worker_provider_models
			(worker_id, provider_id, provider_updated_at, agent_version, models_json, reported_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (worker_id, provider_id) DO UPDATE SET provider_updated_at = excluded.provider_updated_at,
				agent_version = excluded.agent_version, models_json = excluded.models_json, reported_at = excluded.reported_at
			WHERE worker_provider_models.provider_updated_at < excluded.provider_updated_at
				OR (worker_provider_models.provider_updated_at = excluded.provider_updated_at
					AND worker_provider_models.reported_at <= excluded.reported_at)`, workerID, providerID, providerUpdatedAt, version, string(data), at)
		stored = n > 0
		return err
	})
	return stored, err
}
