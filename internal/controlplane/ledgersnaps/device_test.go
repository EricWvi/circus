package ledgersnaps

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"github.com/EricWvi/circus/internal/store"
)

func testSnapshotPath(loc *pb.SnapshotLocator) string {
	return filepath.Join(loc.GetWorkRoot(), ".circus", loc.GetSessionName(), store.RepositoryKind(loc.GetKind()).String())
}

func (d *device) pathForSession(id string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, req := range d.requests {
		if loc := req.GetPrepareLedger().GetLocator(); loc.GetSessionId() == id {
			return testSnapshotPath(loc)
		}
	}
	return ""
}

func (d *device) runSnapshot(ctx context.Context, call *pb.DeviceCall) (*pb.DeviceResult, error) {
	res := &pb.DeviceResult{}
	switch t := call.GetTool().(type) {
	case *pb.DeviceCall_PrepareLedger:
		res.Detail = &pb.DeviceResult_PrepareLedger{PrepareLedger: d.prepareSnapshot(t.PrepareLedger)}
	case *pb.DeviceCall_CollectLedger:
		res.Detail = &pb.DeviceResult_CollectLedger{CollectLedger: d.collectSnapshot(ctx, t.CollectLedger)}
	case *pb.DeviceCall_RebaseLedger:
		res.Detail = &pb.DeviceResult_RebaseLedger{RebaseLedger: d.rebaseSnapshot(ctx, t.RebaseLedger)}
	case *pb.DeviceCall_RemoveLedger:
		loc := t.RemoveLedger.GetLocator()
		if err := os.RemoveAll(testSnapshotPath(loc)); err != nil {
			return nil, err
		}
		if err := os.Remove(d.manifestPath(loc)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		res.Detail = &pb.DeviceResult_RemoveLedger{RemoveLedger: &pb.RemoveLedgerResult{Outcome: pb.RemoveLedgerResult_OUTCOME_REMOVED}}
	default:
		return nil, errors.New("unsupported snapshot call")
	}
	return res, nil
}

func (d *device) manifestPath(loc *pb.SnapshotLocator) string {
	name := loc.GetSessionId()
	if loc.GetKind() == pb.RepositoryKind_REPOSITORY_KIND_MEMORY {
		name += "-memory"
	}
	return filepath.Join(d.root, ".manifests", name+".json")
}

func (d *device) prepareSnapshot(req *pb.PrepareLedgerRequest) *pb.PrepareLedgerResult {
	loc := req.GetLocator()
	path, manifest := testSnapshotPath(loc), d.manifestPath(loc)
	fail := func(err error) *pb.PrepareLedgerResult {
		return &pb.PrepareLedgerResult{Outcome: pb.PrepareLedgerResult_OUTCOME_FAILED,
			Error: pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_PATH_CONFLICT, ErrorDetail: err.Error()}
	}
	if m, err := snapshot.ReadManifestFile(manifest); err == nil && m.BaseCommit == req.GetBaseCommit() && !req.GetReset_() {
		return &pb.PrepareLedgerResult{Outcome: pb.PrepareLedgerResult_OUTCOME_READY, Path: path}
	}
	d.mu.Lock()
	if req.GetChunkIndex() == 0 {
		delete(d.chunks, path)
	}
	for _, f := range req.GetFiles() {
		d.chunks[path] = append(d.chunks[path], snapshot.File{Path: f.GetPath(), Content: f.GetContent()})
	}
	files := d.chunks[path]
	if req.GetLast() {
		delete(d.chunks, path)
	}
	d.mu.Unlock()
	if !req.GetLast() {
		return &pb.PrepareLedgerResult{Outcome: pb.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED}
	}
	stage := filepath.Join(loc.GetWorkRoot(), ".circus", ".snapshot-staging")
	if err := os.MkdirAll(stage, 0o755); err != nil {
		return fail(err)
	}
	if err := os.MkdirAll(filepath.Dir(manifest), 0o755); err != nil {
		return fail(err)
	}
	if req.GetReset_() {
		if err := os.RemoveAll(path); err != nil {
			return fail(err)
		}
	}
	if err := os.MkdirAll(path, 0o755); err != nil {
		return fail(err)
	}
	dir, err := os.Open(path)
	if err != nil {
		return fail(err)
	}
	defer dir.Close()
	clock, err := os.Open(stage)
	if err != nil {
		return fail(err)
	}
	defer clock.Close()
	m, err := snapshot.Write(dir, []snapshot.Clock{{Dir: clock}}, req.GetBaseCommit(), files)
	if err != nil {
		return fail(err)
	}
	if err := snapshot.WriteManifestFile(manifest, m); err != nil {
		return fail(err)
	}
	return &pb.PrepareLedgerResult{Outcome: pb.PrepareLedgerResult_OUTCOME_READY, Path: path}
}

func testSnapshotError(err error) pb.LedgerSnapshotError {
	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, snapshot.ErrNoManifest):
		return pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_ABSENT
	case errors.Is(err, os.ErrPermission):
		return pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_PERMISSION_DENIED
	default:
		return pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_IO
	}
}

func (d *device) compareSnapshot(ctx context.Context, loc *pb.SnapshotLocator) (*snapshot.Result, string, error) {
	m, err := snapshot.ReadManifestFile(d.manifestPath(loc))
	if err != nil {
		return nil, "", err
	}
	dir, err := os.Open(testSnapshotPath(loc))
	if err != nil {
		return nil, m.BaseCommit, err
	}
	defer dir.Close()
	diff, err := snapshot.Compare(ctx, dir, m, snapshot.Limits{})
	return diff, m.BaseCommit, err
}

func (d *device) collectSnapshot(ctx context.Context, req *pb.CollectLedgerRequest) *pb.CollectLedgerResult {
	diff, base, err := d.compareSnapshot(ctx, req.GetLocator())
	out := &pb.CollectLedgerResult{Outcome: pb.CollectLedgerResult_OUTCOME_COLLECTED, CurrentBaseCommit: base}
	if err != nil {
		out.Outcome, out.Error, out.ErrorDetail = pb.CollectLedgerResult_OUTCOME_FAILED, testSnapshotError(err), err.Error()
		return out
	}
	known := make(map[string]*pb.CollectLedgerRequest_KnownChange)
	for _, k := range req.GetKnown() {
		known[k.GetPath()] = k
	}
	for _, c := range diff.Changes {
		k := known[c.Path]
		change := &pb.CollectLedgerResult_Change{Path: c.Path, Sha256: c.SHA256, Size: uint64(c.Size)}
		switch {
		case c.Deleted && k.GetDeleted():
			change.Change = &pb.CollectLedgerResult_Change_Known{Known: true}
		case c.Deleted:
			change.Change = &pb.CollectLedgerResult_Change_Deleted{Deleted: true}
		case c.SHA256 == k.GetSha256() || diff.TooLarge:
			change.Change = &pb.CollectLedgerResult_Change_Known{Known: true}
		default:
			change.Change = &pb.CollectLedgerResult_Change_Content{Content: c.Content}
		}
		delete(known, c.Path)
		out.Changes = append(out.Changes, change)
	}
	for p := range known {
		if !diff.Unknown(p) {
			out.Reverted = append(out.Reverted, p)
		}
	}
	slices.Sort(out.Reverted)
	for _, p := range diff.Problems {
		out.Problems = append(out.Problems, &pb.CollectLedgerResult_Problem{Path: p.Path, Message: p.Message})
	}
	out.TooLarge = diff.TooLarge
	return out
}

func (d *device) rebaseSnapshot(ctx context.Context, req *pb.RebaseLedgerRequest) *pb.RebaseLedgerResult {
	loc := req.GetLocator()
	diff, base, err := d.compareSnapshot(ctx, loc)
	fail := func(err error) *pb.RebaseLedgerResult {
		return &pb.RebaseLedgerResult{Outcome: pb.RebaseLedgerResult_OUTCOME_FAILED,
			Error: testSnapshotError(err), ErrorDetail: err.Error(), CurrentBaseCommit: base}
	}
	if err != nil {
		return fail(err)
	}
	stale := &pb.RebaseLedgerResult{Outcome: pb.RebaseLedgerResult_OUTCOME_FAILED, Error: pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_STALE, CurrentBaseCommit: base}
	if base == req.GetBaseCommit() {
		manifest, err := snapshot.ReadManifestFile(d.manifestPath(loc))
		if err != nil {
			return fail(err)
		}
		if len(diff.Changes) != 0 || len(diff.Problems) != 0 || diff.TooLarge {
			stale.ErrorDetail = manifest.RebaseReceipt
			return stale
		}
		return &pb.RebaseLedgerResult{Outcome: pb.RebaseLedgerResult_OUTCOME_REBASED,
			CurrentBaseCommit: base, ErrorDetail: manifest.RebaseReceipt}
	}
	if len(diff.Problems) != 0 || diff.TooLarge {
		return stale
	}
	known := make(map[string]*pb.CollectLedgerRequest_KnownChange)
	for _, k := range req.GetKnown() {
		known[k.GetPath()] = k
	}
	edits := make(map[string]*pb.RebaseLedgerRequest_Edit)
	for _, e := range req.GetEdits() {
		edits[e.GetPath()] = e
	}
	for _, c := range diff.Changes {
		if k, ok := known[c.Path]; ok && k.GetDeleted() == c.Deleted && k.GetSha256() == c.SHA256 {
			delete(known, c.Path)
			continue
		}
		e := edits[c.Path]
		if e == nil || e.GetDeleted() != c.Deleted || !c.Deleted && snapshot.Hash(e.GetContent()) != c.SHA256 {
			return stale
		}
		delete(known, c.Path)
		delete(edits, c.Path)
	}
	if len(known) != 0 {
		return stale
	}
	dir, err := os.Open(testSnapshotPath(loc))
	if err != nil {
		return fail(err)
	}
	defer dir.Close()
	stage, err := os.Open(filepath.Join(loc.GetWorkRoot(), ".circus", ".snapshot-staging"))
	if err != nil {
		return fail(err)
	}
	defer stage.Close()
	key := strings.ReplaceAll(loc.GetSessionId()+"-"+store.RepositoryKind(loc.GetKind()).String(), "/", "-")
	a := snapshot.NewApplier(dir, stage, key+".tmp", key+".aside")
	var applied []int
	for i, e := range req.GetEdits() {
		if edits[e.GetPath()] == nil {
			continue
		}
		if e.GetDeleted() {
			err = a.Delete(e.GetPath(), e.GetExpectedSha256())
		} else {
			err = a.Replace(e.GetPath(), e.GetExpectedSha256(), e.GetContent())
		}
		if errors.Is(err, snapshot.ErrChanged) {
			stale.ErrorDetail = snapshot.RebaseWriteDetail("", len(req.GetEdits()), applied)
			return stale
		}
		if err != nil {
			return fail(err)
		}
		applied = append(applied, i)
	}
	if err := a.Sync(); err != nil {
		return fail(err)
	}
	m, problems, err := snapshot.Rebuild(ctx, dir, snapshot.Clock{Dir: stage}, req.GetBaseCommit())
	if err != nil {
		return fail(err)
	}
	if len(problems) != 0 {
		return fail(fmt.Errorf("rebuild found %v", problems))
	}
	m.RebaseReceipt = snapshot.RebaseWriteDetail("", len(req.GetEdits()), applied)
	if err := snapshot.WriteManifestFile(d.manifestPath(loc), m); err != nil {
		return fail(err)
	}
	return &pb.RebaseLedgerResult{Outcome: pb.RebaseLedgerResult_OUTCOME_REBASED, CurrentBaseCommit: req.GetBaseCommit(), ErrorDetail: m.RebaseReceipt}
}
