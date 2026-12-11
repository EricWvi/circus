//go:build e2e && linux

package e2e

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	sessionclient "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

func TestLibraryWorkerAccess(t *testing.T) {
	h := newHarness(t)
	b := newLibraryBrowser(h)
	const notes = "notes for the worker"
	original := b.put("notes.txt", notes)
	downloadRequest := func(id, path string) *pb.LibraryRequest {
		return &pb.LibraryRequest{Op: &pb.LibraryRequest_DownloadToDevice_{DownloadToDevice: &pb.LibraryRequest_DownloadToDevice{ItemId: id, Path: path}}}
	}
	cwd := filepath.Join(h.dir, "session-cwd")
	must(t, os.Mkdir(cwd, 0700))
	projects, sessions := browserClients(t, h)
	project, err := projects.CreateProject(testwait.Ctx(t), connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Library transfer", Locations: []*pb.Project_Location{{Device: "desk", Path: cwd}},
	}))
	must(t, err)
	// CreateSession needs a model report, so the worker attaches and
	// reports its models before the session is created.
	linkCtx := t.Context()
	link, err := sessionclient.Dial(linkCtx, sessionclient.Options{URL: h.base, Token: h.worker.Token,
		PrincipalID: h.worker.PrincipalID, BootID: uuid.Must(uuid.NewV7()).String()})
	must(t, err)
	defer link.Close()
	offers, err := link.Attach(linkCtx, &pb.Attach{MaxSessions: 1, Agents: sessionclient.ClaudeInstalled()})
	must(t, err)
	reportScriptedModels(t, linkCtx, link, offers, h.providerID, providertest.Model)
	s := openFakeSession(t, sessions, project.Msg.GetProject().GetProjectId())

	epoch := uint64(1)
	request := func(r *pb.LibraryRequest) *pb.LibraryReply {
		t.Helper()
		r.SessionId, r.Epoch = s.id, epoch
		reply, err := link.Library(s.ctx, r)
		must(t, err)
		return reply
	}
	list := func() *pb.LibraryReply {
		return request(&pb.LibraryRequest{Op: &pb.LibraryRequest_ListItems_{ListItems: &pb.LibraryRequest_ListItems{}}})
	}
	if reply := request(downloadRequest(original.GetItemId(), "")); reply.GetFenced() == nil {
		t.Fatalf("without lease: %v", reply)
	}
	s.send("Read and upload Library items", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	event, err := offers.Next(s.ctx)
	must(t, err)
	if event.GetOffer().GetSessionId() != s.id {
		t.Fatalf("session offer = %v, want %s", event, s.id)
	}
	acquired, err := link.Session(s.ctx, sessionclient.Acquire(s.id, true))
	must(t, err)
	epoch = acquired.GetLease().GetEpoch()
	if epoch == 0 {
		t.Fatalf("lease acquisition = %v", acquired)
	}

	circus := filepath.Join(cwd, ".circus")
	if reply := request(&pb.LibraryRequest{Op: &pb.LibraryRequest_PrepareDevice_{PrepareDevice: &pb.LibraryRequest_PrepareDevice{}}}); reply.GetOk() == nil {
		t.Fatalf("workspace preparation = %v", reply)
	}
	ignored, err := os.ReadFile(filepath.Join(circus, ".gitignore"))
	must(t, err)
	if string(ignored) != "*" {
		t.Fatalf(".gitignore before the first download = %q", ignored)
	}
	local, err := os.Stat(filepath.Join(circus, "local"))
	must(t, err)
	if !local.IsDir() {
		t.Fatal(".circus/local before the first download is not a directory")
	}

	page := list().GetItems().GetItems()
	if len(page) != 1 || !proto.Equal(page[0], original) {
		t.Fatalf("worker list = %v, want %v", page, original)
	}
	got := request(&pb.LibraryRequest{Op: &pb.LibraryRequest_GetItem_{GetItem: &pb.LibraryRequest_GetItem{
		ItemId: original.GetItemId(),
	}}}).GetItem()
	if !proto.Equal(got, original) {
		t.Fatalf("worker get = %v, want %v", got, original)
	}
	read := func(id, path, want string) {
		t.Helper()
		reply := request(&pb.LibraryRequest{Op: &pb.LibraryRequest_ReadChunk_{ReadChunk: &pb.LibraryRequest_ReadChunk{
			ItemId: id, Path: path, Length: 192 << 10,
		}}})
		chunk := reply.GetChunk()
		if string(chunk.GetData()) != want || chunk.GetSizeBytes() != int64(len(want)) ||
			chunk.GetSha256() != fmt.Sprintf("%x", sha256.Sum256([]byte(want))) {
			t.Fatalf("download = %v", reply)
		}
	}
	read(original.GetItemId(), "", notes)

	checkCopy := func(path, want string) os.FileInfo {
		t.Helper()
		res, err := os.ReadFile(path)
		must(t, err)
		info, err := os.Lstat(path)
		must(t, err)
		if string(res) != want || info.Mode() != 0400 {
			t.Fatalf("copy %s = %q (%v)", path, res, info.Mode())
		}
		return info
	}
	download := func(id, sub, want string) *pb.LibraryTransferResult_Downloaded {
		t.Helper()
		r := request(downloadRequest(id, sub))
		d := r.GetDownloaded()
		if d.GetDevicePath() != want || d.GetFileCount() != 1 || d.GetSizeBytes() != int64(len(notes)) {
			t.Fatalf("download = %v, want %s", r, want)
		}
		return d
	}
	dir := filepath.Join(circus, "library")
	target := filepath.Join(dir, original.GetItemId()+".txt")
	download(original.GetItemId(), "", target)
	before := checkCopy(target, notes)

	// Metadata remains available while the object's content is inaccessible.
	// A second copy can only succeed if the daemon requests no content bytes.
	key := filepath.Join(h.dir, "library", objstore.Key(h.user(), fmt.Sprintf("%x", sha256.Sum256([]byte(notes)))))
	must(t, os.Rename(key, key+".hidden"))
	download(original.GetItemId(), "", target)
	if after := checkCopy(target, notes); !os.SameFile(before, after) {
		t.Fatal("cache hit replaced the file")
	}
	must(t, os.Rename(key+".hidden", key))

	scan := func(path string, kind pb.LibraryItem_Kind, size int64) *pb.LibraryTransferResult_Scanned {
		t.Helper()
		r := request(&pb.LibraryRequest{Op: &pb.LibraryRequest_ScanDeviceUpload_{ScanDeviceUpload: &pb.LibraryRequest_ScanDeviceUpload{Path: path}}})
		got := r.GetScanned()
		if got.GetKind() != kind || got.GetFileCount() != 1 || got.GetSizeBytes() != size || got.GetDevicePath() != filepath.Join(cwd, path) ||
			len(got.GetFingerprint()) != 64 {
			t.Fatalf("scan = %v", r)
		}
		return got
	}
	uploadRequest := func(path, name, fingerprint string) *pb.LibraryRequest {
		return &pb.LibraryRequest{SessionId: s.id, Epoch: epoch, Op: &pb.LibraryRequest_UploadFromDevice_{UploadFromDevice: &pb.LibraryRequest_UploadFromDevice{
			Path: path, Name: name, Fingerprint: fingerprint}}}
	}
	upload := func(path, name, member string, kind pb.LibraryItem_Kind) *pb.LibraryItem {
		t.Helper()
		approved := scan(path, kind, int64(len(notes)))
		r := request(uploadRequest(path, name, approved.GetFingerprint()))
		item := r.GetItem()
		if item.GetSourceSessionId() != s.id || item.GetKind() != kind {
			t.Fatalf("upload = %v", r)
		}
		read(item.GetItemId(), member, notes)
		get, err := b.api.GetLibraryItem(s.ctx, connect.NewRequest(&pb.GetLibraryItemRequest{ItemId: item.GetItemId()}))
		must(t, err)
		if !proto.Equal(get.Msg.GetItem(), item) {
			t.Fatalf("browser item = %v, want %v", get.Msg, item)
		}
		return item
	}
	must(t, os.WriteFile(filepath.Join(cwd, "model.txt"), []byte(notes), 0600))
	file := upload("model.txt", "model.txt", "", pb.LibraryItem_KIND_FILE)
	must(t, os.MkdirAll(filepath.Join(cwd, "result", "nested"), 0700))
	const member = "nested/note.txt"
	must(t, os.WriteFile(filepath.Join(cwd, "result", member), []byte(notes), 0600))
	folder := upload("result", "model folder", member, pb.LibraryItem_KIND_FOLDER)
	entries := request(&pb.LibraryRequest{Op: &pb.LibraryRequest_ListFolder_{ListFolder: &pb.LibraryRequest_ListFolder{
		ItemId: folder.GetItemId(), Path: "nested",
	}}}).GetEntries().GetEntries()
	if len(entries) != 1 || entries[0].GetPath() != member {
		t.Fatalf("folder entries = %v", entries)
	}
	folderTarget := filepath.Join(dir, folder.GetItemId())
	download(folder.GetItemId(), "", folderTarget)
	checkCopy(filepath.Join(folderTarget, member), notes)

	approved := scan("result", pb.LibraryItem_KIND_FOLDER, int64(len(notes)))
	must(t, os.Mkdir(filepath.Join(cwd, "result", "empty-after-approval"), 0700))
	if reply := request(uploadRequest("result", "changed", approved.GetFingerprint())); reply.GetDeviceFailed().GetCode() != pb.LibraryDeviceError_CODE_CHANGED {
		t.Fatalf("changed upload = %v", reply)
	}

	const big = 1 << 30
	large, err := os.Create(filepath.Join(cwd, "large"))
	must(t, err)
	must(t, large.Truncate(big))
	must(t, large.Close())
	bigScan := scan("large", pb.LibraryItem_KIND_FILE, big)
	pending, err := link.OpenLibrary(s.ctx, uploadRequest("large", "cancel", bigScan.GetFingerprint()))
	must(t, err)
	testwait.For(t, func() bool {
		u, err := h.st.GetStorageUsage(s.ctx, h.user(), time.Now().UnixMilli())
		must(t, err)
		return u.UploadBytes == big
	})
	cancel := request(&pb.LibraryRequest{Op: &pb.LibraryRequest_CancelTransfer_{CancelTransfer: &pb.LibraryRequest_CancelTransfer{RequestId: pending.ID}}})
	if cancel.GetOk() == nil {
		t.Fatalf("cancel = %v", cancel)
	}
	stopped, err := pending.LibraryReply(s.ctx)
	must(t, err)
	if stopped.GetRejected().GetCode() != pb.LibraryReply_Rejected_CODE_CANCELED {
		t.Fatalf("canceled transfer = %v", stopped)
	}
	b.usage(3*int64(len(notes)), 0)
	stages, err := os.ReadDir(filepath.Join(h.dir, "library", ".pending"))
	must(t, err)
	if len(stages) != 0 {
		t.Fatalf("transfer left spool files: %v", stages)
	}
	if page := list().GetItems().GetItems(); len(page) != 3 {
		t.Fatalf("items after canceled and changed uploads = %v", page)
	}

	// Keep a large raw object sparse on the server. Wait for the device to
	// stage its copy before sending CancelTransfer.
	const largeItem = "lib_cancel_download"
	const keyDigest = "49bc20df15e412a64472421e13fe86ff1c5165e18b2afccf160d4dc19fe68a14" // SHA-256 of 1 GiB of zeroes.
	obj := store.LibraryObjectKey{UserID: h.user(), SHA256: keyDigest}
	rawPath := filepath.Join(h.dir, "library", objstore.Key(obj.UserID, obj.SHA256))
	must(t, os.MkdirAll(filepath.Dir(rawPath), 0700))
	raw, err := os.Create(rawPath)
	must(t, err)
	must(t, raw.Truncate(big))
	must(t, raw.Close())
	when := time.Now().UnixMilli()
	_, err = h.st.StageLibraryObject(s.ctx, store.LibraryObject{LibraryObjectKey: obj, Size: big, StoredSize: big, Encoding: store.LibraryRaw}, when)
	must(t, err)
	must(t, h.st.CreateLibraryFile(s.ctx, store.LibraryItem{ID: largeItem, UserID: h.user(), Name: "large", Size: big,
		FileCount: 1, Kind: store.LibraryFile, SHA256: keyDigest, CreatedAt: when}, store.DefaultUserStorageQuota))
	toDownload := downloadRequest(largeItem, "")
	toDownload.SessionId, toDownload.Epoch = s.id, epoch
	downloading, err := link.OpenLibrary(s.ctx, toDownload)
	must(t, err)
	staging := filepath.Join(dir, ".cache", ".circus-*.tmp")
	testwait.For(t, func() bool {
		files, err := filepath.Glob(staging)
		must(t, err)
		return len(files) != 0
	})
	cancel = request(&pb.LibraryRequest{Op: &pb.LibraryRequest_CancelTransfer_{CancelTransfer: &pb.LibraryRequest_CancelTransfer{RequestId: downloading.ID}}})
	if cancel.GetOk() == nil {
		t.Fatalf("cancel download = %v", cancel)
	}
	stopped, err = downloading.LibraryReply(s.ctx)
	must(t, err)
	if stopped.GetRejected().GetCode() != pb.LibraryReply_Rejected_CODE_CANCELED {
		t.Fatalf("canceled download = %v", stopped)
	}
	copies, err := filepath.Glob(staging)
	must(t, err)
	if len(copies) != 0 {
		t.Fatalf("download left temporary files: %v", copies)
	}
	if _, err := os.Lstat(filepath.Join(dir, largeItem)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled download published a copy: %v", err)
	}
	b.remove(largeItem)

	now := time.Now().UnixMilli()
	const otherUser, otherWorker = "other-library-user", "other-library-worker"
	must(t, h.st.CreateUser(s.ctx, store.User{ID: otherUser, Name: otherUser, CreatedAt: now}))
	must(t, h.st.CreateIdentity(s.ctx, store.Identity{ID: otherWorker, UserID: otherUser, Kind: store.KindWorker, Name: "other desk", MachineID: "other-machine", CreatedAt: now}))
	token, err := auth.NewToken()
	must(t, err)
	must(t, h.st.CreateCredential(s.ctx, store.Credential{ID: "other-library-credential", PrincipalID: otherWorker, Kind: store.KindWorker, TokenHash: auth.HashToken(token), CreatedAt: now}))
	other, err := sessionclient.Dial(s.ctx, sessionclient.Options{URL: h.base, Token: token, PrincipalID: otherWorker, BootID: uuid.Must(uuid.NewV7()).String()})
	must(t, err)
	defer other.Close()
	foreign := downloadRequest(original.GetItemId(), "")
	foreign.SessionId, foreign.Epoch = s.id, epoch
	reply, err := other.Library(s.ctx, foreign)
	must(t, err)
	if reply.GetFenced() == nil || reply.GetFenced().GetEpoch() != 0 {
		t.Fatalf("foreign worker download = %v", reply)
	}

	h.daemon.signal(t, syscall.SIGKILL)
	h.offline()
	if reply := request(downloadRequest(original.GetItemId(), "")); reply.GetRejected().GetCode() != pb.LibraryReply_Rejected_CODE_DEVICE_UNAVAILABLE {
		t.Fatalf("offline download = %v", reply)
	}

	// An authenticated link never grants browser API access.
	httpReq, err := http.NewRequestWithContext(s.ctx, http.MethodGet, h.base+"/v1/library/items/"+original.GetItemId(), nil)
	must(t, err)
	httpReq.Header.Set("Authorization", "Bearer "+h.worker.Token)
	httpReq.Header.Set("Circus-Session-Id", s.id)
	res, err := http.DefaultClient.Do(httpReq)
	must(t, err)
	_, err = io.Copy(io.Discard, res.Body)
	must(t, err)
	must(t, res.Body.Close())
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("worker download over HTTP = %d, want 401", res.StatusCode)
	}
	rpc := connect.NewRequest(&pb.ListLibraryItemsRequest{})
	rpc.Header().Set("Authorization", "Bearer "+h.worker.Token)
	rpc.Header().Set("Circus-Session-Id", s.id)
	api := circusv1connect.NewLibraryServiceClient(http.DefaultClient, h.base)
	_, err = api.ListLibraryItems(s.ctx, rpc)
	if connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("worker LibraryService = %v, want unauthenticated", err)
	}

	released, err := link.Session(s.ctx, sessionclient.Release(s.id, epoch, pb.ReleaseLease_REASON_IDLE))
	must(t, err)
	if released.GetOk() == nil {
		t.Fatalf("release = %v", released)
	}
	if reply := list(); reply.GetFenced() == nil {
		t.Fatalf("after release: %v", reply)
	}
	_, err = sessions.DeleteSession(s.ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: s.id}))
	must(t, err)
	testwait.For(t, func() bool {
		_, err := h.st.GetSessionIncludingDeleting(t.Context(), s.id, time.Now().UnixMilli())
		if errors.Is(err, store.ErrNotFound) {
			return true
		}
		must(t, err)
		return false
	})
	for _, item := range []*pb.LibraryItem{file, folder} {
		get, err := b.api.GetLibraryItem(testwait.Ctx(t), connect.NewRequest(&pb.GetLibraryItemRequest{ItemId: item.GetItemId()}))
		must(t, err)
		if !proto.Equal(get.Msg.GetItem(), item) {
			t.Fatalf("after session deletion, item = %v, want %v", get.Msg, item)
		}
	}
}
