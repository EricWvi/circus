package ledgersnap

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"runtime"
	"slices"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"golang.org/x/sys/unix"
)

type (
	prepareResult = circusv1.PrepareLedgerResult
	collectResult = circusv1.CollectLedgerResult
	rebaseResult  = circusv1.RebaseLedgerResult
	removeResult  = circusv1.RemoveLedgerResult
)

func kindLabel(l *circusv1.SnapshotLocator) string {
	if l.GetKind() == circusv1.RepositoryKind_REPOSITORY_KIND_MEMORY {
		return "memory"
	}
	return "ledger"
}

func kindTitle(l *circusv1.SnapshotLocator) string {
	if l.GetKind() == circusv1.RepositoryKind_REPOSITORY_KIND_MEMORY {
		return "Memory"
	}
	return "Ledger"
}

func (s *Service) logFailure(name string, call *circusv1.DeviceCall, f *failure) {
	s.opts.Logger.Info("ledger snapshot call failed", "tool", name, "session_id", call.SessionId, "call_id", call.CallId,
		"error", f.code.String(), "detail", f.detail)
}

// foldsNames is true where the device's file system usually takes names
// differing in case or Unicode normalization for one (macOS). There
// requested paths that would collide are refused up front, naming them;
// elsewhere the last chunk's check that the file system holds exactly the
// requested paths (sameTree) catches a file system that folds anyway.
// Tests replace it.
var foldsNames = runtime.GOOS == "darwin"

// foldKey is the name a case-insensitive, normalization-insensitive file
// system (macOS by default) would see for p (snapshot.FoldKey).
func foldKey(p string) string { return snapshot.FoldKey(p) }

// collision finds two of paths, or of their parent directories, that are
// different names but one name to a case-insensitive or
// normalization-insensitive file system.
func collision(paths []string) *failure {
	seen := make(map[string]string, len(paths))
	for _, p := range paths {
		for i := 0; i <= len(p); i++ {
			if i < len(p) && p[i] != '/' {
				continue
			}
			prefix := p[:i]
			key := foldKey(prefix)
			if other, ok := seen[key]; ok && other != prefix {
				return fail(errInvalidRequest, "paths %q and %q are one name on a case-insensitive or normalizing file system", other, prefix)
			}
			seen[key] = prefix
		}
	}
	return nil
}

// checkFiles validates the files of a chunk or the edits of a rebase:
// valid, distinct paths and contents of valid UTF-8 within the bounds.
func checkFiles(l locator, paths []string, contents []string) *failure {
	if len(paths) > maxChunkFiles {
		return fail(errInvalidRequest, "more than %d files", maxChunkFiles)
	}
	seen := make(map[string]bool, len(paths))
	total := 0
	for i, p := range paths {
		if !l.validPath(p) {
			return fail(errInvalidRequest, "invalid path %q", p)
		}
		if seen[p] {
			return fail(errInvalidRequest, "path %q appears twice", p)
		}
		seen[p] = true
		c := contents[i]
		if len(c) > l.maxBytes(p) || !utf8.ValidString(c) {
			return fail(errInvalidRequest, "%s: content must be valid UTF-8 of at most %d bytes", p, l.maxBytes(p))
		}
		if !l.memory() && p == snapshot.IndexPath {
			// The generated index has its own bound.
			continue
		}
		if total += len(c); total > maxChunkBytes {
			return fail(errInvalidRequest, "more than %d bytes of content", maxChunkBytes)
		}
	}
	return nil
}

type knownChange = circusv1.CollectLedgerRequest_KnownChange

// parseKnown validates known changes and maps them by path: at most
// 4096, valid distinct paths, each with a lowercase hex SHA-256 or deleted.
func parseKnown(l locator, list []*knownChange) (map[string]*knownChange, *failure) {
	if len(list) > snapshot.MaxChanges {
		return nil, fail(errInvalidRequest, "more than %d known changes", snapshot.MaxChanges)
	}
	known := make(map[string]*knownChange, len(list))
	for _, k := range list {
		if !l.validPath(k.GetPath()) {
			return nil, fail(errInvalidRequest, "invalid known path %q", k.GetPath())
		}
		if known[k.Path] != nil {
			return nil, fail(errInvalidRequest, "known path %q appears twice", k.Path)
		}
		if !k.GetDeleted() && !snapshot.ValidHash(k.GetSha256()) {
			return nil, fail(errInvalidRequest, "known path %q needs a lowercase hex sha256 or deleted", k.Path)
		}
		known[k.Path] = k
	}
	return known, nil
}

// prepareTool is prepare_ledger.
type prepareTool struct{ s *Service }

func (*prepareTool) Name() string { return "prepare_ledger" }

func (t *prepareTool) Run(ctx context.Context, dc *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	req := dc.GetPrepareLedger()
	if req == nil {
		return nil, errors.New("prepare_ledger request is required")
	}
	r, f := t.s.prepare(ctx, req)
	var text string
	switch {
	case f != nil:
		t.s.logFailure(t.Name(), dc, f)
		r = &prepareResult{Outcome: circusv1.PrepareLedgerResult_OUTCOME_FAILED, Error: f.code, ErrorDetail: f.detail}
		text = fmt.Sprintf("Couldn't prepare the %s snapshot: %s", kindLabel(req.Locator), codeText(f.code))
	case r.Outcome == circusv1.PrepareLedgerResult_OUTCOME_READY:
		text = kindTitle(req.Locator) + " snapshot ready at " + r.Path
	default:
		text = fmt.Sprintf("Staged chunk %d of the %s snapshot", req.ChunkIndex, kindLabel(req.Locator))
	}
	return &circusv1.DeviceResult{Output: textResult(text, f != nil), Detail: &circusv1.DeviceResult_PrepareLedger{PrepareLedger: r}}, nil
}

func (s *Service) prepare(ctx context.Context, req *circusv1.PrepareLedgerRequest) (*prepareResult, *failure) {
	l, f := parseLocator(req.Locator)
	if f != nil {
		return nil, f
	}
	if !snapshot.ValidCommit(req.BaseCommit) {
		return nil, fail(errInvalidRequest, "base_commit must be a full lowercase hex commit id")
	}
	paths, contents := make([]string, len(req.Files)), make([]string, len(req.Files))
	for i, f := range req.Files {
		paths[i], contents[i] = f.GetPath(), f.GetContent()
	}
	if f := checkFiles(l, paths, contents); f != nil {
		return nil, f
	}
	if f := l.collision(paths); f != nil {
		return nil, f
	}
	maxFiles := snapshot.MaxEntries
	if l.memory() {
		maxFiles = memoryfmt.MaxFiles
	}
	if req.Last && req.TotalFiles > uint32(maxFiles) {
		return nil, fail(errInvalidRequest, "more than %d files", maxFiles)
	}
	c, done, f := s.begin(l, req.ChunkIndex == 0)
	if f != nil {
		return nil, f
	}
	defer done()
	if f := c.openLayout(); f != nil {
		return nil, f
	}
	ready := func() (*prepareResult, *failure) {
		if f := c.ensureIgnore(); f != nil {
			return nil, f
		}
		if f := c.verifyTarget(); f != nil {
			return nil, f
		}
		if c.memory() {
			if err := c.ensureMemoryBinding(); err != nil {
				return nil, fsFailure("record memory path binding", err)
			}
		}
		return &prepareResult{Outcome: circusv1.PrepareLedgerResult_OUTCOME_READY, Path: c.path}, nil
	}

	if c.target != nil {
		if c.pendingInstalled() {
			pending, err := snapshot.ReadManifest(c.state.File, c.candidateName())
			if err != nil {
				return nil, fsFailure("read the pending manifest", err)
			}
			if f := c.openStage(); f != nil {
				return nil, f
			}
			if pending.BaseCommit == req.BaseCommit {
				if f := c.publish(pending); f != nil {
					return nil, f
				}
				return ready()
			}
			if !req.Reset_ || req.ChunkIndex != 0 {
				return nil, fail(errInvalidRequest, "the snapshot holds base %s; reset starting from chunk 0 replaces it", pending.BaseCommit)
			}
			if f := c.publish(pending); f != nil {
				return nil, f
			}
		}
		m, err := c.readManifest()
		switch {
		case errors.Is(err, snapshot.ErrNoManifest) && req.Reset_:
		case errors.Is(err, snapshot.ErrNoManifest):
			return nil, fail(errInvalidRequest, "the owned snapshot has no manifest; reset replaces it")
		case err != nil:
			return nil, fsFailure("read the manifest", err)
		case m.BaseCommit == req.BaseCommit && !req.Reset_:
			return ready()
		case !req.Reset_:
			return nil, fail(errInvalidRequest, "the snapshot holds base %s; reset replaces it", m.BaseCommit)
		}
	}

	if f := c.openStage(); f != nil {
		return nil, f
	}
	st, f := c.checkChunk(req)
	if f != nil {
		return nil, f
	}
	chunk := make([]chunkFile, len(paths))
	for i, path := range paths {
		chunk[i] = chunkFile{Path: path, Hash: snapshot.Hash(contents[i]), Size: len(contents[i])}
	}
	if st != nil && req.ChunkIndex == st.Chunk {
		last, err := readChunkFiles(c.stage.File, st.Chunk)
		if err != nil {
			return nil, fsFailure("read the accepted chunk", err)
		}
		if !slices.Equal(last, chunk) {
			return nil, fail(errInvalidRequest, "chunk %d differs from the accepted chunk", st.Chunk)
		}
	}
	requested, f := c.requestedFiles(req.ChunkIndex, chunk, req.Last, req.TotalFiles)
	if f != nil {
		return nil, f
	}

	if f := c.createStage(); f != nil {
		return nil, f
	}
	dir, f := c.prepareTree(ctx, st != nil)
	if f != nil {
		return nil, f
	}
	defer func() {
		if dir != c.target {
			dir.close()
		}
	}()
	for i, p := range paths {
		if err := ctx.Err(); err != nil {
			return nil, fsFailure("stage the snapshot", err)
		}
		if err := snapshot.StageFile(dir.File, c.stage.File, p, contents[i]); err != nil {
			if errors.Is(err, snapshot.ErrInvalidPath) {
				return nil, fail(errInvalidRequest, "%v", err)
			}
			return nil, fsFailure("write "+p, err)
		}
	}
	if !req.Last {
		if err := writeChunkFiles(c.stage.File, req.ChunkIndex, chunk); err != nil {
			return nil, fsFailure("record the chunk", err)
		}
		if err := writeChunkState(c.stage.File, chunkState{BaseCommit: req.BaseCommit, Chunk: req.ChunkIndex, Reset: req.Reset_}); err != nil {
			return nil, fsFailure("record the chunk", err)
		}
		return &prepareResult{Outcome: circusv1.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED}, nil
	}

	m, problems, err := c.rebuild(ctx, dir.File, req.BaseCommit)
	if errors.Is(err, snapshot.ErrTreeLimit) {
		return nil, fail(errInvalidRequest, "%v", err)
	}
	if err != nil {
		return nil, fsFailure("read the staged files", err)
	}
	if len(problems) > 0 {
		return nil, fail(errInvalidRequest, "%s", problemText(problems[0]))
	}
	// A filesystem may fold names that the collision check did not know
	// as one. The base must hold exactly the requested paths.
	if f := sameTree(m, requested); f != nil {
		return nil, f
	}
	if f := c.install(ctx, dir, m); f != nil {
		return nil, f
	}
	return ready()
}

func (c *call) checkChunk(req *circusv1.PrepareLedgerRequest) (*chunkState, *failure) {
	var st *chunkState
	if c.stage != nil {
		var err error
		st, err = readChunkState(c.stage.File)
		if err != nil && !errors.Is(err, unix.ENOENT) {
			return nil, fsFailure("read the staged chunk", err)
		}
	}
	switch {
	case st == nil && req.ChunkIndex == 0:
		return nil, nil
	case st == nil:
		return nil, fail(errInvalidRequest, "chunk %d without the chunks before it; start again from chunk 0", req.ChunkIndex)
	case req.ChunkIndex != st.Chunk && req.ChunkIndex != st.Chunk+1:
		return nil, fail(errInvalidRequest, "expected chunk %d (or %d again), got %d", st.Chunk+1, st.Chunk, req.ChunkIndex)
	case st.BaseCommit != req.BaseCommit || st.Reset != req.Reset_:
		return nil, fail(errInvalidRequest, "the staged chunks are of base %s (reset=%t)", st.BaseCommit, st.Reset)
	default:
		return st, nil
	}
}

func (c *call) prepareTree(ctx context.Context, continuing bool) (*directory, *failure) {
	o := c.owner
	dir, f := openOwnedDirectory(c.stage, o.TreeName, o.Tree)
	if f != nil {
		return nil, f
	}
	if continuing {
		if dir == nil {
			return nil, fail(errInvalidRequest, "the staged tree is missing; start again from chunk 0")
		}
		return dir, nil
	}
	// An empty directory from an incomplete intent can be adopted on
	// retry. Otherwise discard the previous attempt before creating one.
	if dir != nil && o.Tree != (persistentIdentity{}) {
		err := removeDirectory(ctx, dir)
		dir.close()
		dir = nil
		if err != nil {
			return nil, fsFailure("remove earlier staged tree", err)
		}
	}
	if dir == nil {
		if o.TreeName == "" || o.Tree != (persistentIdentity{}) {
			o.TreeName, o.Tree, o.Pending = randomStageName(), persistentIdentity{}, false
			if err := c.saveOwner(o); err != nil {
				return nil, fsFailure("record staged tree intent", err)
			}
		}
		dir, f = exclusiveDir(c.stage, o.TreeName)
		if f != nil {
			return nil, f
		}
	}
	var err error
	o.Tree, err = dir.persistentID()
	if err == nil {
		err = c.saveOwner(o)
	}
	if err != nil {
		dir.close()
		return nil, fsFailure("record staged tree ownership", err)
	}
	return dir, nil
}

// requestedFiles checks the combined tree the chunks asked for. Its
// result is sorted by path so it can be compared with the staged manifest.
func (c *call) requestedFiles(index uint32, files []chunkFile, last bool, total uint32) ([]chunkFile, *failure) {
	all := slices.Clone(files)
	for n := range index {
		files, err := readChunkFiles(c.stage.File, n)
		if err != nil {
			return nil, fail(errInvalidRequest, "the files of chunk %d are lost; start again from chunk 0", n)
		}
		all = append(all, files...)
	}
	if last && uint32(len(all)) != total {
		return nil, fail(errInvalidRequest, "total_files is %d but the chunks sent %d files", total, len(all))
	}
	slices.SortFunc(all, func(a, b chunkFile) int { return cmp.Compare(a.Path, b.Path) })
	paths := make([]string, len(all))
	var bytes int64
	for i, f := range all {
		paths[i] = f.Path
		bytes += int64(f.Size)
		if i > 0 && paths[i] == paths[i-1] {
			return nil, fail(errInvalidRequest, "path %q is in two chunks", f.Path)
		}
	}
	if f := c.collision(paths); f != nil {
		return nil, f
	}
	if c.memory() {
		if problems := memoryfmt.TreeLimitProblems(len(paths), bytes); len(problems) != 0 {
			return nil, fail(errInvalidRequest, "%s", problems[0])
		}
		return all, nil
	}
	dirs := map[string]bool{}
	for _, p := range paths {
		for i := range len(p) {
			if p[i] == '/' {
				dirs[p[:i]] = true
			}
		}
	}
	for _, p := range paths {
		if dirs[p] {
			return nil, fail(errInvalidRequest, "%q is both a file and a directory", p)
		}
	}
	if n := len(paths) + len(dirs); n > snapshot.MaxEntries {
		return nil, fail(errInvalidRequest, "%d files in %d directories are more than the %d entries a snapshot holds", len(paths), len(dirs), snapshot.MaxEntries)
	}
	return all, nil
}

// sameTree checks that the staged tree still contains exactly what the
// control plane sent, including the contents of previously accepted chunks.
func sameTree(m *snapshot.Manifest, requested []chunkFile) *failure {
	// Find mismatched names first to diagnose unexpected filesystem folding.
	extra, missing := "", ""
	for _, e := range m.Files {
		if _, ok := slices.BinarySearchFunc(requested, e.Path, func(f chunkFile, p string) int { return cmp.Compare(f.Path, p) }); !ok {
			extra = e.Path
			break
		}
	}
	for _, f := range requested {
		if m.Lookup(f.Path) == nil {
			missing = f.Path
			break
		}
	}
	if extra != "" || missing != "" {
		return fail(errInvalidRequest, "the device's file system holds %q but not the requested %q (%d files held, %d requested); start again from chunk 0",
			extra, missing, len(m.Files), len(requested))
	}
	for i, e := range m.Files {
		if e.SHA256 != requested[i].Hash {
			return fail(errInvalidRequest, "the staged content of %q changed", e.Path)
		}
	}
	return nil
}

// collectTool is collect_ledger.
type collectTool struct{ s *Service }

func (*collectTool) Name() string { return "collect_ledger" }

func (t *collectTool) Run(ctx context.Context, dc *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	req := dc.GetCollectLedger()
	if req == nil {
		return nil, errors.New("collect_ledger request is required")
	}
	r, path, base, f := t.s.collect(ctx, req)
	var text string
	if f != nil {
		t.s.logFailure(t.Name(), dc, f)
		r = &collectResult{Outcome: circusv1.CollectLedgerResult_OUTCOME_FAILED, Error: f.code, ErrorDetail: f.detail}
	}
	r.CurrentBaseCommit = base
	if f != nil {
		text = fmt.Sprintf("Couldn't collect the %s snapshot: %s", kindLabel(req.Locator), codeText(f.code))
	} else {
		text = fmt.Sprintf("Collected %d changes, %d reverted and %d problems from %s", len(r.Changes), len(r.Reverted), len(r.Problems), path)
		if r.TooLarge {
			text += " (too large to use)"
		}
	}
	return &circusv1.DeviceResult{Output: textResult(text, f != nil), Detail: &circusv1.DeviceResult_CollectLedger{CollectLedger: r}}, nil
}

// collect also returns the base commit the manifest records, empty when
// there is no manifest.
func (s *Service) collect(ctx context.Context, req *circusv1.CollectLedgerRequest) (*collectResult, string, string, *failure) {
	base := ""
	l, f := parseLocator(req.Locator)
	if f != nil {
		return nil, "", base, f
	}
	known, requestFailure := parseKnown(l, req.Known)
	c, done, f := s.begin(l, false)
	if f != nil {
		return nil, "", base, f
	}
	defer done()
	if f := c.openLayout(); f != nil {
		return nil, "", base, f
	}
	m, f := c.openSnapshot()
	if m != nil {
		base = m.BaseCommit
	}
	if requestFailure != nil {
		return nil, "", base, requestFailure
	}
	if f != nil {
		return nil, "", base, f
	}
	if f := c.recoverAside(); f != nil {
		return nil, "", base, f
	}
	res, err := snapshot.Compare(ctx, c.target.File, m, snapshot.Limits{Memory: l.memory()})
	if err != nil {
		return nil, "", base, fsFailure("compare the snapshot", err)
	}
	if f := c.verifyTarget(); f != nil {
		return nil, "", base, f
	}
	out := &collectResult{Outcome: circusv1.CollectLedgerResult_OUTCOME_COLLECTED, TooLarge: res.TooLarge}
	changed := make(map[string]bool, len(res.Changes))
	for _, ch := range res.Changes {
		changed[ch.Path] = true
		k := known[ch.Path]
		switch {
		case ch.Deleted && k != nil && k.GetDeleted():
			out.Changes = append(out.Changes, &circusv1.CollectLedgerResult_Change{Path: ch.Path, Change: &circusv1.CollectLedgerResult_Change_Known{Known: true}})
		case ch.Deleted:
			out.Changes = append(out.Changes, &circusv1.CollectLedgerResult_Change{Path: ch.Path, Change: &circusv1.CollectLedgerResult_Change_Deleted{Deleted: true}})
		case res.TooLarge || k != nil && !k.GetDeleted() && k.GetSha256() == ch.SHA256:
			out.Changes = append(out.Changes, &circusv1.CollectLedgerResult_Change{Path: ch.Path, Change: &circusv1.CollectLedgerResult_Change_Known{Known: true},
				Sha256: ch.SHA256, Size: uint64(ch.Size)})
		default:
			out.Changes = append(out.Changes, &circusv1.CollectLedgerResult_Change{Path: ch.Path, Change: &circusv1.CollectLedgerResult_Change_Content{Content: ch.Content},
				Sha256: ch.SHA256, Size: uint64(ch.Size)})
		}
	}
	if res.Complete && !(res.TooLarge && len(res.Changes) == 0) {
		for _, k := range req.Known {
			if !changed[k.Path] && !res.Unknown(k.Path) {
				out.Reverted = append(out.Reverted, k.Path)
			}
		}
	}
	for _, p := range res.Problems {
		if len(out.Problems) == maxProblems {
			break
		}
		out.Problems = append(out.Problems, &circusv1.CollectLedgerResult_Problem{Path: p.Path, Message: clip(p.Message)})
	}
	return out, c.path, base, nil
}

// rebaseTool is rebase_ledger.
type rebaseTool struct{ s *Service }

func (*rebaseTool) Name() string { return "rebase_ledger" }

func (t *rebaseTool) Run(ctx context.Context, dc *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	req := dc.GetRebaseLedger()
	if req == nil {
		return nil, errors.New("rebase_ledger request is required")
	}
	var receipt string
	path, base, f := t.s.rebase(ctx, req, &receipt)
	r := &rebaseResult{Outcome: circusv1.RebaseLedgerResult_OUTCOME_REBASED, CurrentBaseCommit: base, ErrorDetail: receipt}
	text := fmt.Sprintf("Rebased the %s snapshot at %s on %s", kindLabel(req.Locator), path, req.BaseCommit)
	if f != nil {
		t.s.logFailure(t.Name(), dc, f)
		r = &rebaseResult{Outcome: circusv1.RebaseLedgerResult_OUTCOME_FAILED, Error: f.code, ErrorDetail: clip(receipt + f.detail), CurrentBaseCommit: base}
		text = fmt.Sprintf("Couldn't rebase the %s snapshot: %s", kindLabel(req.Locator), codeText(f.code))
	}
	return &circusv1.DeviceResult{Output: textResult(text, f != nil), Detail: &circusv1.DeviceResult_RebaseLedger{RebaseLedger: r}}, nil
}

// removeTool is remove_ledger.
type removeTool struct{ s *Service }

func (*removeTool) Name() string { return "remove_ledger" }

func (t *removeTool) Run(ctx context.Context, dc *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	req := dc.GetRemoveLedger()
	if req == nil {
		return nil, errors.New("remove_ledger request is required")
	}
	removed, path, f := t.s.remove(ctx, req)
	var r *removeResult
	var text string
	switch {
	case f != nil:
		t.s.logFailure(t.Name(), dc, f)
		r = &removeResult{Outcome: circusv1.RemoveLedgerResult_OUTCOME_FAILED, Error: f.code, ErrorDetail: f.detail}
		text = fmt.Sprintf("Couldn't remove the %s snapshot: %s", kindLabel(req.Locator), codeText(f.code))
	case removed:
		r = &removeResult{Outcome: circusv1.RemoveLedgerResult_OUTCOME_REMOVED}
		text = "Removed the " + kindLabel(req.Locator) + " snapshot at " + path
	default:
		r = &removeResult{Outcome: circusv1.RemoveLedgerResult_OUTCOME_ABSENT}
		text = "No " + kindLabel(req.Locator) + " snapshot to remove"
		if path != "" {
			text += " at " + path
		}
	}
	return &circusv1.DeviceResult{Output: textResult(text, f != nil), Detail: &circusv1.DeviceResult_RemoveLedger{RemoveLedger: r}}, nil
}

func (s *Service) remove(ctx context.Context, req *circusv1.RemoveLedgerRequest) (bool, string, *failure) {
	l, f := parseLocator(req.Locator)
	if f != nil {
		return false, "", f
	}
	c, done, f := s.begin(l, false)
	if f != nil {
		return false, "", f
	}
	defer done()
	if f := c.openLayout(); f != nil {
		if f.code == errWorkRootMissing {
			_, cleanup := c.removeState()
			return false, c.path, cleanup
		}
		return false, c.path, f
	}
	return c.remove(ctx)
}
