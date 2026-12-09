package sessions

import (
	"context"
	"errors"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func readySnapshotPath(ctx context.Context, tx store.Ops, sess store.Session, kind store.RepositoryKind) (string, error) {
	id := sess.ID
	if sess.ParentSessionID != "" {
		id = sess.ParentSessionID
	}
	l, err := tx.GetSessionLedger(ctx, id, kind)
	if errors.Is(err, store.ErrNotFound) {
		return "", nil
	}
	if err == nil && l.DeviceID == sess.DefaultDeviceID && l.State == store.SessionLedgerReady {
		return l.Path, nil
	}
	return "", err
}

func effectiveMemoryPath(ctx context.Context, tx store.Ops, sess store.Session) (string, error) {
	if sess.Agent != store.AgentClaudeCode && sess.Agent != store.AgentCodex {
		return "", nil
	}
	path, err := readySnapshotPath(ctx, tx, sess, store.MemoryKind)
	if err != nil || path == "" {
		return "", err
	}
	p, err := tx.GetProject(ctx, sess.UserID, sess.ProjectID)
	if err != nil || !p.AutoMemoryEnabled() {
		return "", err
	}
	return path, nil
}

// AllowSnapshotRead validates scoped reads against a fenced lease before
// they are forwarded. The daemon enforces real-path containment.
func AllowSnapshotRead(ctx context.Context, tx store.Ops, f store.Fence, device string, call *pb.DeviceCall) (bool, error) {
	memoryDir := call.GetProjectContext().GetMemoryDir()
	root := call.GetRead().GetAllowedRoot()
	if memoryDir == "" && root == "" {
		return true, nil
	}
	sess, err := tx.GetSession(ctx, f.SessionID, f.Now)
	if err != nil {
		return false, err
	}
	// The daemon checks containment for ordinary start-directory reads.
	// Project locations can change while a main session is still running.
	if memoryDir == "" && (sess.ParentSessionID == "" || root == sess.AgentInfo.Path) {
		return true, nil
	}
	l, err := tx.CheckFence(ctx, f)
	if err != nil {
		return false, err
	}
	defaultDevice, err := newDevices(tx, sess.UserID).name(ctx, sess.DefaultDeviceID)
	if err != nil {
		return false, err
	}
	if memoryDir != "" {
		return device == defaultDevice && memoryDir == l.MemoryPath, nil
	}
	return !sess.Local && device == defaultDevice && (root == l.LedgerPath || root == l.MemoryPath), nil
}
