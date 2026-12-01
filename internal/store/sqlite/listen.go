package sqlite

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) ListListening(ctx context.Context, kind store.PrincipalKind) ([]store.Identity, error) {
	table, err := identityTable(kind)
	if err != nil {
		return nil, err
	}
	rows, err := o.q.QueryContext(ctx, `SELECT `+selectIdentityCols(kind)+` FROM `+table+` WHERE deleted_at IS NULL AND dial_address <> ''`)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(s scanner) (store.Identity, error) { return scanIdentity(s, kind) })
}

func (o *ops) SetDialAddress(ctx context.Context, kind store.PrincipalKind, id, address string) error {
	table, err := identityTable(kind)
	if err != nil {
		return err
	}
	n, err := o.exec(ctx, `UPDATE `+table+` SET dial_address = ?, dial_problem = 0, dial_detail = ''
  WHERE id = ? AND deleted_at IS NULL AND dial_address <> ''`, address, id)
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

func (o *ops) SetDialProblem(ctx context.Context, kind store.PrincipalKind, id, address string, problem int32, detail string) error {
	table, err := identityTable(kind)
	if err != nil {
		return err
	}
	_, err = o.exec(ctx, `UPDATE `+table+` SET dial_problem = ?, dial_detail = ?
  WHERE id = ? AND deleted_at IS NULL AND dial_address = ? AND (dial_problem <> ? OR dial_detail <> ?)`, problem, detail, id, address, problem, detail)
	return err
}
