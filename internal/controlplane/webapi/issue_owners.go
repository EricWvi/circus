package webapi

import (
	"context"
	"errors"
	"fmt"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/tooltext"
	"github.com/EricWvi/circus/internal/store"
)

func requireIssueTools(owner store.Session) error {
	if owner.Issues {
		return nil
	}
	return issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, fmt.Sprintf(tooltext.NoIssues, owner.Name)}
}

func checkIssueOwner(issue store.Issue, caller store.Session) error {
	if issue.OwnerID == caller.ID {
		return nil
	}
	if issue.OwnerID == "" {
		return issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, fmt.Sprintf(tooltext.Unowned, issue.Number)}
	}
	return issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, fmt.Sprintf(
		tooltext.Owned, issue.OwnerName, issue.Number)}
}

func issueUpdateOwner(ctx context.Context, tx store.Ops, caller store.Session, req *pb.IssueRequest_Update, now int64) (store.Session, error) {
	if req.Owner != nil && (req.TakeOver || req.Release) || req.TakeOver && req.Release {
		return store.Session{}, invalidIssue(tooltext.OwnerConflict)
	}
	details, err := tx.GetIssue(ctx, caller.ProjectID, req.Number, false)
	if err != nil {
		return store.Session{}, err
	}
	issue := details.Issue
	current := store.Session{ID: issue.OwnerID, Name: issue.OwnerName}
	if req.TakeOver {
		if err := requireIssueTools(caller); err != nil {
			return store.Session{}, err
		}
		if current.ID != "" && current.ID != caller.ID {
			alive, err := tx.SessionCLIAlive(ctx, current.ID, now)
			if err != nil {
				return store.Session{}, err
			}
			if alive {
				return store.Session{}, issueRejection{pb.IssueReply_Rejected_CODE_OWNER_ALIVE,
					fmt.Sprintf(tooltext.OwnerAlive, current.Name, issue.Number)}
			}
		}
		return caller, nil
	}
	if req.Release && current.ID == "" && req.Title == nil && req.Body == nil && req.BodyPath == nil &&
		req.Type == nil && req.Priority == nil && req.ParentNumber == nil && len(req.AddDependsOn) == 0 && len(req.RemoveDependsOn) == 0 {
		return current, nil
	}
	if err := checkIssueOwner(issue, caller); err != nil || req.Release {
		return store.Session{}, err
	}
	if req.Owner == nil {
		return current, nil
	}
	name := *req.Owner
	if err := store.CheckSessionName(name); err != nil {
		return store.Session{}, invalidIssue(tooltext.InvalidName(name))
	}
	target, err := tx.GetProjectNamedSession(ctx, caller.ProjectID, name, now)
	if errors.Is(err, store.ErrNotFound) || (err == nil && target.ParentSessionID != "") {
		return store.Session{}, issueRejection{pb.IssueReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf(tooltext.MainMissing, name)}
	}
	if err != nil {
		return store.Session{}, err
	}
	switch {
	case !target.Issues:
		return store.Session{}, requireIssueTools(target)
	case target.Deleting:
		return store.Session{}, issueRejection{pb.IssueReply_Rejected_CODE_DELETING, fmt.Sprintf(tooltext.Deleting, name)}
	case target.ArchivedAt != 0:
		return store.Session{}, issueRejection{pb.IssueReply_Rejected_CODE_TARGET_ARCHIVED,
			fmt.Sprintf(tooltext.TargetArchived, name)}
	}
	return target, nil
}

func updateOwnedIssue(ctx context.Context, tx store.Ops, caller store.Session, req *pb.IssueRequest_Update, file *string, now int64) (*pb.IssueReply, error) {
	owner, err := issueUpdateOwner(ctx, tx, caller, req, now)
	if err != nil {
		return nil, err
	}
	patch := store.IssuePatch{Title: req.Title, Body: firstBody(file, req.Body), Type: issueEnum[pb.Issue_Type, store.IssueType](req.Type),
		Priority: issueEnum[pb.Issue_Priority, store.IssuePriority](req.Priority), Parent: req.ParentNumber,
		AddDependencies: req.AddDependsOn, RemoveDependencies: req.RemoveDependsOn}
	project, number := caller.ProjectID, req.Number
	var count uint32
	if req.Owner != nil || req.TakeOver {
		count, err = tx.ChangeIssueOwner(ctx, project, number, caller, owner, nil, now)
		if err != nil {
			return nil, err
		}
	}
	if req.Release {
		count, err = tx.ChangeIssueOwner(ctx, project, number, caller, owner, &patch, now)
	} else {
		err = tx.UpdateIssue(ctx, project, number, patch, now)
	}
	if err != nil {
		return nil, err
	}
	return issueOK(count), nil
}

func setOwnedIssueClosed(ctx context.Context, tx store.Ops, caller store.Session, number uint64, closed bool, now int64) error {
	issue, err := tx.GetIssue(ctx, caller.ProjectID, number, false)
	if err != nil {
		return err
	}
	if err := checkIssueOwner(issue.Issue, caller); err != nil {
		return err
	}
	return tx.SetIssueClosed(ctx, caller.ProjectID, number, closed, now)
}
