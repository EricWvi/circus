package webapi

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
)

// Allow the entire one-minute daemon scan, plus local reads and publication.
const (
	memoryImportRequestTimeout = time.Minute + ledgerRequestTimeout
	memoryImportFinishBudget   = 10 * time.Second
)

type ScanNativeMemoryFunc func(ctx context.Context, userID, deviceID, locationPath string) (*pb.ScanNativeMemoryResult, error)

type memoryImportLocation struct {
	deviceID, deviceName, path string
	revoked                    bool
}

func findMemoryImportLocation(project store.Project, id string) (memoryImportLocation, bool) {
	for _, loc := range project.Locations {
		if projectLocationID(project.ID, loc) != id {
			continue
		}
		path := loc.Path
		if path == "" && loc.Workspace != nil && loc.Workspace.State == store.WorkspaceReady {
			path = loc.Workspace.Path
		}
		return memoryImportLocation{deviceID: loc.DeviceID, deviceName: loc.DeviceName, path: path, revoked: loc.DeviceRevoked}, true
	}
	return memoryImportLocation{}, false
}

func (s *Service) memoryImportProject(ctx context.Context, projectID string) (store.User, store.Project, error) {
	u, err := user(ctx)
	if err != nil {
		return u, store.Project{}, err
	}
	if !ledger.ValidProjectID(projectID) {
		return u, store.Project{}, invalidField("project_id", "invalid project id")
	}
	var project store.Project
	err = s.st.ReadTx(ctx, func(ctx context.Context, tx store.Ops) error {
		project, err = tx.GetProject(ctx, u.ID, projectID)
		if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		exists, err := tx.LiveProjectExists(ctx, projectID)
		if err != nil {
			return err
		}
		if exists {
			return connect.NewError(connect.CodePermissionDenied, errors.New("only the project owner can import memory"))
		}
		return connect.NewError(connect.CodeNotFound, errProjectNotFound)
	})
	var rpcErr *connect.Error
	if err != nil && !errors.As(err, &rpcErr) {
		err = s.internal(ctx, "read memory import project", err)
	}
	return u, project, err
}

func importFailure(code pb.MemoryImportFailure_Code, dir, message string) *pb.MemoryImportFailure {
	return &pb.MemoryImportFailure{Code: code, NativeDir: dir, Message: message}
}

func (s *Service) scanMemoryImport(ctx context.Context, project store.Project, locationID string) (memoryImportLocation, *pb.ScanNativeMemoryResult_Scan, *pb.MemoryImportFailure) {
	loc, ok := findMemoryImportLocation(project, locationID)
	switch {
	case !ok:
		return loc, nil, importFailure(pb.MemoryImportFailure_CODE_LOCATION_NOT_IN_PROJECT, "", "The location is no longer bound to the project.")
	case loc.revoked || s.scanMemory == nil:
		return loc, nil, importFailure(pb.MemoryImportFailure_CODE_DEVICE_OFFLINE, "", "The selected device is offline.")
	}
	online, err := s.online(ctx, project.UserID)
	if err != nil {
		return loc, nil, memoryImportLinkFailure(err)
	}
	if !online[loc.deviceID] {
		return loc, nil, importFailure(pb.MemoryImportFailure_CODE_DEVICE_OFFLINE, "", "The selected device is offline.")
	}
	if loc.path == "" {
		return loc, nil, importFailure(pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY, "", "The default workspace has no ready checkout.")
	}
	if deadline, ok := ctx.Deadline(); ok {
		// Keep time to recheck the binding under lock, publish and reply.
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline.Add(-memoryImportFinishBudget))
		defer cancel()
	}
	if err := ctx.Err(); err != nil {
		return loc, nil, memoryImportLinkFailure(err)
	}
	result, err := s.scanMemory(ctx, project.UserID, loc.deviceID, loc.path)
	switch {
	case err != nil:
		return loc, nil, memoryImportLinkFailure(err)
	case result.GetFailure() != nil:
		return loc, nil, validatedMemoryImportFailure(result.GetFailure())
	}
	scan := result.GetScan()
	if scan == nil || !filepath.IsAbs(scan.GetNativeDir()) || strings.ContainsRune(scan.GetNativeDir(), 0) ||
		len(scan.GetFiles())+len(scan.GetSkipped()) > memoryfmt.MaxFiles || len(memoryfmt.CheckTree(importFiles(scan.GetFiles()))) != 0 {
		return loc, nil, importFailure(pb.MemoryImportFailure_CODE_IO, "", "The device sent an invalid scan result.")
	}
	return loc, scan, nil
}

func validatedMemoryImportFailure(failure *pb.MemoryImportFailure) *pb.MemoryImportFailure {
	switch failure.GetCode() {
	case pb.MemoryImportFailure_CODE_OVER_LIMIT:
		return failure
	case pb.MemoryImportFailure_CODE_INVALID_REQUEST, pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY,
		pb.MemoryImportFailure_CODE_NATIVE_DIRECTORY_MISSING, pb.MemoryImportFailure_CODE_UNREADABLE,
		pb.MemoryImportFailure_CODE_BUSY, pb.MemoryImportFailure_CODE_IO:
		return importFailure(failure.GetCode(), failure.GetNativeDir(), failure.GetMessage())
	default:
		return importFailure(pb.MemoryImportFailure_CODE_IO, failure.GetNativeDir(), "The device sent an invalid scan failure.")
	}
}

func (s *Service) recheckMemoryImportLocation(ctx context.Context, project store.Project, id string, before memoryImportLocation) (changed, revoked bool, err error) {
	current, err := s.st.GetProject(ctx, project.UserID, project.ID)
	if errors.Is(err, store.ErrNotFound) {
		return true, false, nil
	}
	if err != nil {
		return false, false, err
	}
	after, ok := findMemoryImportLocation(current, id)
	return !ok || after.deviceID != before.deviceID || after.path != before.path, after.revoked, nil
}

func memoryImportLinkFailure(err error) *pb.MemoryImportFailure {
	switch {
	case errors.Is(err, gateway.ErrDeviceOffline), errors.Is(err, gateway.ErrQueryLinkClosed):
		return importFailure(pb.MemoryImportFailure_CODE_DEVICE_OFFLINE, "", "The selected device is offline.")
	case errors.Is(err, context.DeadlineExceeded):
		return importFailure(pb.MemoryImportFailure_CODE_TIMEOUT, "", "The device did not finish the request in time.")
	case errors.Is(err, gateway.ErrQueryBusy):
		return importFailure(pb.MemoryImportFailure_CODE_BUSY, "", "The device is busy. Retry the import request.")
	default:
		return importFailure(pb.MemoryImportFailure_CODE_IO, "", "Could not scan native memory on the device.")
	}
}

func importFiles(files []*pb.ScanNativeMemoryResult_File) []memoryfmt.File {
	out := make([]memoryfmt.File, 0, len(files))
	for _, f := range files {
		out = append(out, memoryfmt.File{Name: f.GetName(), Content: f.GetContent()})
	}
	return out
}

type memoryImportPlan struct {
	files    []memoryfmt.File
	skipped  []*pb.NativeMemorySkippedFile
	retained *memoryfmt.File
}

func planMemoryImport(scan *pb.ScanNativeMemoryResult_Scan, state ledger.MemoryImportState) memoryImportPlan {
	plan := memoryImportPlan{files: importFiles(scan.GetFiles()), skipped: scan.GetSkipped(), retained: state.Index}
	slices.SortFunc(plan.files, func(a, b memoryfmt.File) int { return strings.Compare(a.Name, b.Name) })
	if plan.retained == nil {
		return plan
	}
	for i, file := range plan.files {
		if memoryfmt.FoldKey(file.Name) != memoryfmt.FoldKey(memoryfmt.Index) {
			continue
		}
		if file.Name == memoryfmt.Index {
			plan.retained = nil
			break
		}
		plan.files = slices.Delete(plan.files, i, i+1)
		// Preserve the daemon's original ordering around the additional skip.
		at := len(plan.skipped)
		for j, entry := range plan.skipped {
			if originalSkippedName(entry.GetName()) > file.Name {
				at = j
				break
			}
		}
		plan.skipped = slices.Insert(slices.Clone(plan.skipped), at, &pb.NativeMemorySkippedFile{
			Name: file.Name, Reason: pb.NativeMemorySkippedFile_REASON_CASE_COLLISION,
		})
		break
	}
	return plan
}

func originalSkippedName(display string) string {
	// A literal escape in an invalid basename has the same wire spelling
	// as a malformed byte. Existing skipped entries keep their scan order.
	var name strings.Builder
	for len(display) > 0 {
		if len(display) >= 4 && strings.HasPrefix(display, `\x`) {
			if b, err := strconv.ParseUint(display[2:4], 16, 8); err == nil && b >= 0x80 {
				name.WriteByte(byte(b))
				display = display[4:]
				continue
			}
		}
		name.WriteByte(display[0])
		display = display[1:]
	}
	return name.String()
}

func (p memoryImportPlan) limitFailure(dir string) *pb.MemoryImportFailure {
	count, total := len(p.files), int64(0)
	for _, file := range p.files {
		total += int64(len(file.Content))
	}
	if p.retained != nil {
		count++
		total += int64(len(p.retained.Content))
	}
	if problems := memoryfmt.TreeLimitProblems(count, total); len(problems) != 0 {
		failure := importFailure(pb.MemoryImportFailure_CODE_OVER_LIMIT, dir, strings.Join(problems, "\n"))
		failure.FileCount = uint64(count)
		failure.TotalBytes = uint64(total)
		return failure
	}
	return nil
}

func memoryImportFingerprint(files []memoryfmt.File) (string, []*pb.PreviewMemoryImportResponse_File) {
	hash := sha256.New()
	var out []*pb.PreviewMemoryImportResponse_File
	for _, file := range files {
		contentHash := fmt.Sprintf("%x", sha256.Sum256(file.Content))
		fmt.Fprintf(hash, "%s\x00%s\n", file.Name, contentHash)
		out = append(out, &pb.PreviewMemoryImportResponse_File{Name: file.Name, SizeBytes: uint64(len(file.Content)), Sha256: contentHash})
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), out
}

func (s *Service) PreviewMemoryImport(ctx context.Context, req *connect.Request[pb.PreviewMemoryImportRequest]) (*connect.Response[pb.PreviewMemoryImportResponse], error) {
	_, project, err := s.memoryImportProject(ctx, req.Msg.GetProjectId())
	if err != nil {
		return nil, err
	}
	if req.Msg.GetLocationId() == "" {
		return nil, invalidField("location_id", "location id is required")
	}
	fail := func(failure *pb.MemoryImportFailure) (*connect.Response[pb.PreviewMemoryImportResponse], error) {
		return connect.NewResponse(&pb.PreviewMemoryImportResponse{Outcome: &pb.PreviewMemoryImportResponse_Failure{Failure: failure}}), nil
	}
	loc, scan, failure := s.scanMemoryImport(ctx, project, req.Msg.GetLocationId())
	if failure != nil {
		return fail(failure)
	}
	state := ledger.MemoryImportState{Empty: true}
	if s.memory != nil {
		state, err = s.memory.MemoryImportState(ctx, project.ID)
		if err != nil {
			return nil, s.internal(ctx, "read memory import state", err)
		}
	}
	plan := planMemoryImport(scan, state)
	if failure := plan.limitFailure(scan.GetNativeDir()); failure != nil {
		return fail(failure)
	}
	fingerprint, files := memoryImportFingerprint(plan.files)
	preview := &pb.PreviewMemoryImportResponse_Preview{
		Device: loc.deviceName, LocationId: req.Msg.GetLocationId(), LocationPath: loc.path,
		NativeDir: scan.GetNativeDir(), Files: files, Skipped: plan.skipped, Fingerprint: fingerprint,
		HeadCommit: state.Head, MemoryEmpty: state.Empty,
	}
	return connect.NewResponse(&pb.PreviewMemoryImportResponse{Outcome: &pb.PreviewMemoryImportResponse_Preview_{Preview: preview}}), nil
}

func (s *Service) ImportMemory(ctx context.Context, req *connect.Request[pb.ImportMemoryRequest]) (*connect.Response[pb.ImportMemoryResponse], error) {
	m := req.Msg
	u, project, err := s.memoryImportProject(ctx, m.GetProjectId())
	if err != nil {
		return nil, err
	}
	fail := func(failure *pb.MemoryImportFailure) (*connect.Response[pb.ImportMemoryResponse], error) {
		return connect.NewResponse(&pb.ImportMemoryResponse{Outcome: &pb.ImportMemoryResponse_Failure{Failure: failure}}), nil
	}
	if m.GetLocationId() == "" {
		return nil, invalidField("location_id", "location id is required")
	}
	if fingerprint := m.GetExpectedFingerprint(); len(fingerprint) != 64 || !validMemoryCommit(fingerprint) {
		return nil, invalidField("expected_fingerprint", "fingerprint must be 64 lowercase hexadecimal characters")
	}
	if head := m.GetExpectedHeadCommit(); head != "" && !validMemoryCommit(head) {
		return nil, invalidField("expected_head_commit", "head commit must be empty or 40 or 64 lowercase hexadecimal characters")
	}
	loc, scan, failure := s.scanMemoryImport(ctx, project, m.GetLocationId())
	if failure != nil {
		if loc.deviceID != "" {
			changed, revoked, err := s.recheckMemoryImportLocation(ctx, project, m.GetLocationId(), loc)
			if err != nil {
				return nil, s.internal(ctx, "recheck failed memory import", err)
			}
			if changed {
				failure = importFailure(pb.MemoryImportFailure_CODE_CHANGED, failure.GetNativeDir(), "The location changed. Preview the import again.")
			} else if revoked {
				failure = importFailure(pb.MemoryImportFailure_CODE_DEVICE_OFFLINE, failure.GetNativeDir(), "The selected device was revoked.")
			}
		}
		return fail(failure)
	}
	dir := scan.GetNativeDir()
	if s.memory == nil {
		return fail(importFailure(pb.MemoryImportFailure_CODE_IO, dir, "Project memory storage is unavailable."))
	}
	options := ledger.CommitOptions{
		Author:  u.DisplayName,
		Message: fmt.Sprintf("Import project memory from %q at %q\n\nCircus-Memory-Import: true", loc.deviceName, dir),
	}
	commit, err := s.memory.PublishMemoryImport(ctx, project.ID, options, func(state ledger.MemoryImportState) ([]memoryfmt.File, error) {
		bindingChanged, revoked, err := s.recheckMemoryImportLocation(ctx, project, m.GetLocationId(), loc)
		if err != nil {
			return nil, err
		}
		if bindingChanged || state.Head != m.GetExpectedHeadCommit() {
			failure = importFailure(pb.MemoryImportFailure_CODE_CHANGED, dir, "The location or memory head changed. Preview the import again.")
			return nil, nil
		}
		if revoked {
			failure = importFailure(pb.MemoryImportFailure_CODE_DEVICE_OFFLINE, dir, "The selected device was revoked.")
			return nil, nil
		}
		plan := planMemoryImport(scan, state)
		fingerprint, _ := memoryImportFingerprint(plan.files)
		switch {
		case fingerprint != m.GetExpectedFingerprint():
			failure = importFailure(pb.MemoryImportFailure_CODE_CHANGED, dir, "The accepted files changed. Preview the import again.")
		case !state.Empty:
			failure = importFailure(pb.MemoryImportFailure_CODE_MEMORY_NOT_EMPTY, dir, "Project memory is no longer empty.")
		case len(plan.files) == 0:
			failure = importFailure(pb.MemoryImportFailure_CODE_NOTHING_TO_IMPORT, dir, "There are no accepted files to import.")
		default:
			failure = plan.limitFailure(dir)
		}
		if failure != nil {
			return nil, nil
		}
		if plan.retained != nil {
			plan.files = append(plan.files, *plan.retained)
		}
		return plan.files, nil
	})
	if errors.Is(err, store.ErrNotFound) {
		return fail(importFailure(pb.MemoryImportFailure_CODE_CHANGED, dir, "The project changed. Preview the import again."))
	}
	if err != nil {
		return nil, s.internal(ctx, "publish memory import", err)
	}
	if failure != nil {
		return fail(failure)
	}
	return connect.NewResponse(&pb.ImportMemoryResponse{Outcome: &pb.ImportMemoryResponse_Commit{Commit: commit}}), nil
}
