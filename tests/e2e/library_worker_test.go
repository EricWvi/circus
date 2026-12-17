//go:build e2e && linux

package e2e

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"google.golang.org/protobuf/encoding/protojson"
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
	body, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")
	must(t, err)
	notes := string(body)
	put, err := http.NewRequestWithContext(t.Context(), http.MethodPut, h.base+"/v1/attachments/files?name=photo.png", bytes.NewReader(body))
	must(t, err)
	put.Header.Set("Origin", h.base)
	pendingFile, err := b.client.Do(put)
	must(t, err)
	rawBody, err := io.ReadAll(pendingFile.Body)
	must(t, err)
	must(t, pendingFile.Body.Close())
	if pendingFile.StatusCode != http.StatusCreated {
		t.Fatalf("pending upload = %d: %s", pendingFile.StatusCode, rawBody)
	}
	original := &pb.LibraryItem{}
	must(t, protojson.Unmarshal(rawBody, original))
	savedSource, err := b.api.ListLibraryItems(t.Context(), connect.NewRequest(&pb.ListLibraryItemsRequest{}))
	must(t, err)
	if len(savedSource.Msg.GetItems()) != 0 {
		t.Fatal("pending upload leaked into Library")
	}
	downloadRequest := func(id, path string) *pb.AttachmentRequest {
		return &pb.AttachmentRequest{Op: &pb.AttachmentRequest_DownloadToDevice_{DownloadToDevice: &pb.AttachmentRequest_DownloadToDevice{ItemId: id, Path: path}}}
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
	request := func(r *pb.AttachmentRequest) *pb.AttachmentReply {
		t.Helper()
		r.SessionId, r.Epoch = s.id, epoch
		reply, err := link.Library(s.ctx, r)
		must(t, err)
		return reply
	}
	list := func() *pb.AttachmentReply {
		return request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ListItems_{ListItems: &pb.AttachmentRequest_ListItems{}}})
	}
	if reply := request(downloadRequest(original.GetItemId(), "")); reply.GetFenced() == nil {
		t.Fatalf("without lease: %v", reply)
	}
	_, err = sessions.SendMessage(s.ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.id, ClientMsgId: "attach", Text: "Read and upload attachments", Priority: pb.InputPriority_INPUT_PRIORITY_NORMAL, AttachmentIds: []string{original.GetItemId()}}))
	must(t, err)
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

	taken, err := link.Session(s.ctx, sessionclient.TakeInputs(s.id, epoch))
	must(t, err)
	inputs := taken.GetInputs().GetInputs()
	if len(inputs) != 1 || len(inputs[0].GetAttachments()) != 1 || inputs[0].GetAttachments()[0].GetItemId() != original.GetItemId() {
		t.Fatalf("input attachments = %v", taken)
	}
	circus := filepath.Join(cwd, ".circus")
	if reply := request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_PrepareDevice_{PrepareDevice: &pb.AttachmentRequest_PrepareDevice{}}}); reply.GetOk() == nil {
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
	got := request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_GetItem_{GetItem: &pb.AttachmentRequest_GetItem{
		ItemId: original.GetItemId(),
	}}}).GetItem()
	if !proto.Equal(got, original) {
		t.Fatalf("worker get = %v, want %v", got, original)
	}
	read := func(id, path, want string) {
		t.Helper()
		reply := request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ReadChunk_{ReadChunk: &pb.AttachmentRequest_ReadChunk{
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
	download := func(id, sub, want string) *pb.AttachmentTransferResult_Downloaded {
		t.Helper()
		r := request(downloadRequest(id, sub))
		d := r.GetDownloaded()
		if d.GetDevicePath() != want || d.GetFileCount() != 1 || d.GetSizeBytes() != int64(len(notes)) {
			t.Fatalf("download = %v, want %s", r, want)
		}
		return d
	}
	dir := filepath.Join(circus, "attachments")
	target := filepath.Join(dir, original.GetItemId(), "v1", original.GetName())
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

	scan := func(path string, kind pb.LibraryItem_Kind, size int64) *pb.AttachmentTransferResult_Scanned {
		t.Helper()
		r := request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ScanDeviceUpload_{ScanDeviceUpload: &pb.AttachmentRequest_ScanDeviceUpload{Path: path}}})
		got := r.GetScanned()
		if got.GetKind() != kind || got.GetFileCount() != 1 || got.GetSizeBytes() != size || got.GetDevicePath() != filepath.Join(cwd, path) ||
			len(got.GetFingerprint()) != 64 {
			t.Fatalf("scan = %v", r)
		}
		return got
	}
	uploadRequest := func(path, name, fingerprint string) *pb.AttachmentRequest {
		return &pb.AttachmentRequest{SessionId: s.id, Epoch: epoch, Op: &pb.AttachmentRequest_UploadFromDevice_{UploadFromDevice: &pb.AttachmentRequest_UploadFromDevice{
			Path: path, Name: name, Fingerprint: fingerprint}}}
	}
	upload := func(path, name, member string, kind pb.LibraryItem_Kind) *pb.LibraryItem {
		t.Helper()
		scanned := scan(path, kind, int64(len(notes)))
		r := request(uploadRequest(path, name, scanned.GetFingerprint()))
		item := r.GetItem()
		if item.GetSource() != "model" || item.GetVersion() != 1 || item.GetKind() != kind {
			t.Fatalf("upload = %v", r)
		}
		read(item.GetItemId(), member, notes)
		get, err := b.api.GetAttachment(s.ctx, connect.NewRequest(&pb.GetAttachmentRequest{SessionId: s.id, AttachmentId: item.GetItemId()}))
		must(t, err)
		if !proto.Equal(get.Msg.GetAttachment(), item) {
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
	entries := request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ListFolder_{ListFolder: &pb.AttachmentRequest_ListFolder{
		ItemId: folder.GetItemId(), Path: "nested",
	}}}).GetEntries().GetEntries()
	if len(entries) != 1 || entries[0].GetPath() != member {
		t.Fatalf("folder entries = %v", entries)
	}
	folderTarget := filepath.Join(dir, folder.GetItemId(), "v1", folder.GetName())
	download(folder.GetItemId(), "", folderTarget)
	checkCopy(filepath.Join(folderTarget, member), notes)

	scanned := scan("result", pb.LibraryItem_KIND_FOLDER, int64(len(notes)))
	must(t, os.Mkdir(filepath.Join(cwd, "result", "empty-after-approval"), 0700))
	if reply := request(uploadRequest("result", "changed", scanned.GetFingerprint())); reply.GetDeviceFailed().GetCode() != pb.AttachmentDeviceError_CODE_CHANGED {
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
	cancel := request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_CancelTransfer_{CancelTransfer: &pb.AttachmentRequest_CancelTransfer{RequestId: pending.ID}}})
	if cancel.GetOk() == nil {
		t.Fatalf("cancel = %v", cancel)
	}
	stopped, err := pending.AttachmentReply(s.ctx)
	must(t, err)
	if stopped.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_CANCELED {
		t.Fatalf("canceled transfer = %v", stopped)
	}
	usage, err := b.api.GetStorageUsage(s.ctx, connect.NewRequest(&pb.GetStorageUsageRequest{}))
	must(t, err)
	if usage.Msg.GetFileBytes() != 0 || usage.Msg.GetAttachmentBytes() != 3*int64(len(notes)) || usage.Msg.GetUploadBytes() != 0 {
		t.Fatalf("usage = %v", usage.Msg)
	}
	update := uploadRequest("model.txt", file.GetName(), scan("model.txt", pb.LibraryItem_KIND_FILE, int64(len(notes))).GetFingerprint())
	update.GetUploadFromDevice().AttachmentId = file.GetItemId()
	if result := request(update); result.GetItem().GetVersion() != 2 || len(result.GetItem().GetVersions()) != 2 {
		t.Fatalf("model update = %v", result)
	}
	var saved []*pb.LibraryItem
	for _, item := range []*pb.LibraryItem{file, folder} {
		res, err := b.api.SaveAttachment(s.ctx, connect.NewRequest(&pb.SaveAttachmentRequest{SessionId: s.id, AttachmentId: item.GetItemId(), Version: 1}))
		must(t, err)
		if res.Msg.GetItem().GetSourceSessionId() != s.id {
			t.Fatalf("saved item = %v", res.Msg)
		}
		saved = append(saved, res.Msg.GetItem())
	}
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
	const largeItem = "att_cancel_download"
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
	_, err = h.st.CreateAttachmentFile(s.ctx, s.id, store.LibraryItem{ID: largeItem, UserID: h.user(), Name: "large", Size: big,
		FileCount: 1, Kind: store.LibraryFile, SHA256: keyDigest, CreatedAt: when}, store.DefaultUserStorageQuota)
	must(t, err)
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
	cancel = request(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_CancelTransfer_{CancelTransfer: &pb.AttachmentRequest_CancelTransfer{RequestId: downloading.ID}}})
	if cancel.GetOk() == nil {
		t.Fatalf("cancel download = %v", cancel)
	}
	stopped, err = downloading.AttachmentReply(s.ctx)
	must(t, err)
	if stopped.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_CANCELED {
		t.Fatalf("canceled download = %v", stopped)
	}
	copies, err := filepath.Glob(staging)
	must(t, err)
	if len(copies) != 0 {
		t.Fatalf("download left temporary files: %v", copies)
	}
	if _, err := os.Lstat(filepath.Join(dir, largeItem, "v1", "large")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled download published a copy: %v", err)
	}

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
	if reply := request(downloadRequest(original.GetItemId(), "")); reply.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_DEVICE_UNAVAILABLE {
		t.Fatalf("offline download = %v", reply)
	}

	// An authenticated link never grants browser API access.
	httpReq, err := http.NewRequestWithContext(s.ctx, http.MethodGet, h.base+"/v1/sessions/"+s.id+"/attachments/"+original.GetItemId(), nil)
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
	after, err := b.api.GetStorageUsage(testwait.Ctx(t), connect.NewRequest(&pb.GetStorageUsageRequest{}))
	must(t, err)
	if after.Msg.GetAttachmentBytes() != 0 {
		t.Fatalf("after deletion = %v", after.Msg)
	}
	for _, item := range saved {
		get, err := b.api.GetLibraryItem(testwait.Ctx(t), connect.NewRequest(&pb.GetLibraryItemRequest{ItemId: item.GetItemId()}))
		must(t, err)
		if !proto.Equal(get.Msg.GetItem(), item) {
			t.Fatalf("after session deletion, item = %v, want %v", get.Msg, item)
		}
	}
}
