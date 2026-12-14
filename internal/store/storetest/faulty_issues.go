package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *faultyOps) CreateIssue(ctx context.Context, i store.Issue) (v uint64, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.CreateIssue(ctx, i); return err })
	return
}

func (o *faultyOps) UpdateIssue(ctx context.Context, project string, number uint64, p store.IssuePatch, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.UpdateIssue(ctx, project, number, p, now) })
}

func (o *faultyOps) SetIssueClosed(ctx context.Context, project string, number uint64, closed bool, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.SetIssueClosed(ctx, project, number, closed, now) })
}

func (o *faultyOps) AddIssueComment(ctx context.Context, project string, number uint64, author store.Session, body string, now int64) (v string, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.AddIssueComment(ctx, project, number, author, body, now)
		return err
	})
	return
}

func (o *faultyOps) RegisterIssueParticipant(ctx context.Context, project string, number uint64, agentID string, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.RegisterIssueParticipant(ctx, project, number, agentID, now) })
}

func (o *faultyOps) GetIssue(ctx context.Context, project string, number uint64, previews bool) (v store.IssueDetails, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetIssue(ctx, project, number, previews); return err })
	return
}

func (o *faultyOps) GetIssueComments(ctx context.Context, project string, number uint64, ids []string) (v []store.IssueComment, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetIssueComments(ctx, project, number, ids); return err })
	return
}

func (o *faultyOps) ListIssues(ctx context.Context, f store.IssueFilter) (v []store.Issue, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListIssues(ctx, f); return err })
	return
}

func (o *faultyOps) ListIssueComments(ctx context.Context, project string, number uint64, after int64, limit int) (v []store.IssueComment, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListIssueComments(ctx, project, number, after, limit); return err })
	return
}

func (o *faultyOps) VisitIssueUpdates(ctx context.Context, project, agentID string, number, after uint64, visit func(store.IssueUpdate) bool) error {
	return o.read(ctx, func(x store.Ops) error { return x.VisitIssueUpdates(ctx, project, agentID, number, after, visit) })
}

func (o *faultyOps) VisitIssueBrief(ctx context.Context, project, ownerID string, visit func(store.IssueBriefEntry, int) (bool, error)) error {
	return o.write(ctx, func(x store.Ops) error { return x.VisitIssueBrief(ctx, project, ownerID, visit) })
}

func (o *faultyOps) SearchIssues(ctx context.Context, project string, queries []string, includeClosed bool) (v []store.IssueSearchHit, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.SearchIssues(ctx, project, queries, includeClosed); return err })
	return
}

func (o *faultyOps) ChangeIssueOwner(ctx context.Context, project string, number uint64, actor, owner store.Session, beforeRelease *store.IssuePatch, now int64) (v uint32, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.ChangeIssueOwner(ctx, project, number, actor, owner, beforeRelease, now)
		return err
	})
	return
}

func (o *faultyOps) ListIssueBriefUnowned(ctx context.Context, project, owner string) (v []store.IssueRef, total, owned int, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		v, total, owned, err = x.ListIssueBriefUnowned(ctx, project, owner)
		return err
	})
	return
}
