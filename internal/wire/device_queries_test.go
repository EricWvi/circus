package wire_test

import (
	"fmt"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"google.golang.org/protobuf/proto"
)

func TestDeviceQueryResultFragmentation(t *testing.T) {
	track(t)
	a, b := wiretest.Pipe(wiretest.Options{})
	opts := wire.Options{DisableHeartbeat: true}
	sender := newLink(t, a, wire.DaemonDownlink, wire.DaemonUplink, opts)
	receiver := newLink(t, b, wire.DaemonUplink, wire.DaemonDownlink, opts)
	listing := &circusv1.ListDirectoryResult{Path: "/projects", Parent: "/"}
	for i := range wire.MaxDirectoryEntries {
		listing.Entries = append(listing.Entries, &circusv1.DirectoryEntry{
			Name: fmt.Sprintf("%04d%s", i, strings.Repeat("x", 251)), Symlink: true, GitRepository: true,
		})
	}
	msg := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_DeviceQueryResult{DeviceQueryResult: &circusv1.DeviceQueryResult{
		RequestId: "listing", Outcome: &circusv1.DeviceQueryResult_ListDirectory{ListDirectory: listing},
	}}}
	if proto.Size(msg) <= wire.DefaultMaxFragmentBytes {
		t.Fatalf("fixture must exceed one fragment, got %d bytes", proto.Size(msg))
	}
	ctx := contextFor(t)
	if err := sender.Send(ctx, msg); err != nil {
		t.Fatal(err)
	}
	got, err := receiver.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !proto.Equal(got, msg) || receiver.Stats().FramesRead < 2 {
		t.Fatal("fragmented directory result was not received intact")
	}
}

func TestSessionFileQueryBounds(t *testing.T) {
	listing := &circusv1.ListSessionFilesResponse{Root: "/work", Truncated: true}
	for range wire.MaxSessionFileEntries {
		listing.Entries = append(listing.Entries, &circusv1.SessionFileEntry{Name: strings.Repeat("x", 255), Kind: circusv1.SessionFileEntry_KIND_FILE, SizeBytes: proto.Int64(1 << 62), Symlink: true})
	}
	m := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_DeviceQueryResult{DeviceQueryResult: &circusv1.DeviceQueryResult{RequestId: "listing", Outcome: &circusv1.DeviceQueryResult_ListSessionFiles{ListSessionFiles: listing}}}}
	check := func(want bool) {
		t.Helper()
		_, chargeErr := wire.Charge(m, wire.MaxDirectoryResultBytes)
		data, err := proto.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		_, decodeErr := wire.Decode(wire.DaemonUplink, data, wire.DefaultMaxMessageBytes)
		if (chargeErr == nil) != want || (decodeErr == nil) != want {
			t.Fatalf("%d entries: charge %v, decode %v", len(listing.Entries), chargeErr, decodeErr)
		}
	}
	check(true)
	listing.Entries = append(listing.Entries, listing.Entries[0])
	check(false)

	// Even with maximum-length names and file metadata, the full text
	// budget fits in a single directory result.
	listing.Entries = listing.Entries[:wire.MaxSessionFileEntries]
	const full = wire.MaxSessionListingLinkBytes / wire.MaxSessionLinkTargetBytes
	for _, entry := range listing.Entries[:full] {
		entry.LinkTarget = strings.Repeat("x", wire.MaxSessionLinkTargetBytes)
	}
	check(true)
	listing.Entries[full].LinkTarget = "x"
	check(false)
	listing.Entries[full].LinkTarget = ""
	listing.Entries[1].LinkTarget = ""
	listing.Entries[0].LinkTarget += "x"
	check(false)
}

func TestSessionGitParts(t *testing.T) {
	path := strings.Repeat("x", 4096)
	s := &circusv1.SessionGitStatus{Root: "/work", Repository: true}
	for range wire.MaxSessionGitChanges {
		s.Staged = append(s.Staged, &circusv1.SessionGitChange{Path: path, OriginalPath: path, Kind: circusv1.SessionGitChange_KIND_RENAMED})
	}
	d := &circusv1.GetSessionGitDiffResponse{Change: &circusv1.SessionGitChange{Path: path}, Old: &circusv1.SessionGitContent{Text: strings.Repeat("o", 1<<20)}, New: &circusv1.SessionGitContent{Text: strings.Repeat("n", 1<<20)}}
	for i := range wire.MaxDecodeNodes {
		d.Hunks = append(d.Hunks, &circusv1.SessionGitHunk{OldStart: uint32(i), NewStart: uint32(i)})
	}
	for _, result := range []*circusv1.DeviceQueryResult{
		{RequestId: "git", Outcome: &circusv1.DeviceQueryResult_SessionGitStatus{SessionGitStatus: &circusv1.GetSessionGitStatusResponse{Status: s}}},
		{RequestId: "git", Outcome: &circusv1.DeviceQueryResult_SessionGitDiff{SessionGitDiff: d}},
	} {
		original := proto.Clone(result)
		reader := wire.GitPartsReader{Diff: result.GetSessionGitDiff() != nil}
		count := 0
		for part := range wire.GitParts(result, wire.MinSessionGitBytes) {
			count++
			envelope := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_DeviceQueryResult{DeviceQueryResult: part}}
			data, err := proto.Marshal(envelope)
			if err != nil {
				t.Fatal(err)
			}
			decoded, err := wire.Decode(wire.DaemonUplink, data, wire.MinSessionGitBytes)
			if err != nil {
				t.Fatal(err)
			}
			if !reader.Append(decoded.(*circusv1.DaemonUplink).GetDeviceQueryResult()) {
				t.Fatal("chunk rejected")
			}
		}
		if count < 2 || !proto.Equal(reader.Result, original) {
			t.Fatalf("incomplete reassembly from %d chunks", count)
		}
	}
}

func TestGitPartSequenceAndLimits(t *testing.T) {
	status := func(n uint32, more bool, s *circusv1.SessionGitStatus) *circusv1.DeviceQueryResult {
		return &circusv1.DeviceQueryResult{RequestId: "s", GitPart: n, GitMore: more, Outcome: &circusv1.DeviceQueryResult_SessionGitStatus{SessionGitStatus: &circusv1.GetSessionGitStatusResponse{Status: s}}}
	}
	for _, seq := range [][]uint32{{1}, {0, 2}, {0, 0}, {0, 1, 1}, {0, 1, 3, 2}} {
		var r wire.GitPartsReader
		rejected := false
		for _, n := range seq {
			if !r.Append(status(n, true, &circusv1.SessionGitStatus{})) {
				rejected = true
				break
			}
		}
		if !rejected {
			t.Fatalf("accepted invalid sequence %v", seq)
		}
	}
	for _, metadata := range []*circusv1.SessionGitStatus{
		{Repository: true}, {Root: "/other"}, {WorkingDirectory: "dir"}, {Head: &circusv1.SessionGitHead{}}, {Operation: 1}, {ConflictCount: 1}, {StagedCount: 1}, {UnstagedCount: 1}, {Truncated: true},
	} {
		var r wire.GitPartsReader
		if !r.Append(status(0, true, &circusv1.SessionGitStatus{Repository: true})) || r.Append(status(1, false, metadata)) {
			t.Fatalf("accepted repeated metadata %v", metadata)
		}
	}
	diff := func(n uint32, d *circusv1.GetSessionGitDiffResponse) *circusv1.DeviceQueryResult {
		return &circusv1.DeviceQueryResult{RequestId: "d", GitPart: n, GitMore: n == 0, Outcome: &circusv1.DeviceQueryResult_SessionGitDiff{SessionGitDiff: d}}
	}
	for _, metadata := range []*circusv1.GetSessionGitDiffResponse{
		{Change: &circusv1.SessionGitChange{}}, {Old: &circusv1.SessionGitContent{}}, {New: &circusv1.SessionGitContent{}}, {Version: "v"},
	} {
		r := wire.GitPartsReader{Diff: true}
		if !r.Append(diff(0, &circusv1.GetSessionGitDiffResponse{Version: "first"})) || r.Append(diff(1, metadata)) {
			t.Fatalf("accepted repeated diff metadata %v", metadata)
		}
	}
	for _, more := range []bool{false, true} {
		var r wire.GitPartsReader
		for n := range uint32(20) {
			if got := r.Append(status(n, n < 19 || more, &circusv1.SessionGitStatus{})); got != (n < 19 || !more) {
				t.Fatalf("part %d, more %t: accepted %t", n, more, got)
			}
		}
		if r.Append(status(20, false, &circusv1.SessionGitStatus{})) {
			t.Fatal("accepted 21st part")
		}
	}
	// Fill exactly 42 MiB with 14 parts under the per-message byte limit.
	for _, over := range []int{0, 1} {
		var r wire.GitPartsReader
		for n := range uint32(14) {
			change := &circusv1.SessionGitChange{Path: strings.Repeat("x", 3<<20)}
			part := status(n, n < 13, &circusv1.SessionGitStatus{Unstaged: []*circusv1.SessionGitChange{change}})
			goal := 3 << 20
			if n == 13 {
				goal += over
			}
			change.Path = change.Path[:len(change.Path)-(proto.Size(part)-goal)]
			if proto.Size(part) != goal {
				t.Fatal("bad byte boundary fixture")
			}
			if r.Append(part) != (n < 13 || over == 0) {
				t.Fatalf("part %d, excess %d", n, over)
			}
		}
	}
}

func TestGitTimeoutOnFullQueue(t *testing.T) {
	track(t)
	a, _ := wiretest.Pipe(wiretest.Options{AtoB: wiretest.Faults{BlockWrites: true}})
	l := newLink(t, a, wire.DaemonDownlink, wire.DaemonUplink, wire.Options{DisableHeartbeat: true, MaxQueuedMessages: 1})
	ctx := contextFor(t)
	message := func(id string, code circusv1.DeviceQueryError_Code) *circusv1.DaemonUplink {
		result := &circusv1.DeviceQueryResult{RequestId: id, Outcome: &circusv1.DeviceQueryResult_Error{Error: &circusv1.DeviceQueryError{Code: code}}}
		return &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_DeviceQueryResult{DeviceQueryResult: result}}
	}
	if err := l.Send(ctx, message("first", circusv1.DeviceQueryError_CODE_BUSY)); err != nil {
		t.Fatal(err)
	}
	if err := l.Send(ctx, message("git", circusv1.DeviceQueryError_CODE_GIT_TIMEOUT)); err != wire.ErrBusy || l.Err() != nil {
		t.Fatalf("send: %v, link: %v", err, l.Err())
	}
}
