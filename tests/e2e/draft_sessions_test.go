//go:build e2e && linux

package e2e

import (
	"context"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/coder/websocket"
)

func TestFakeWorkerDraftSession(t *testing.T) {
	h := newHarness(t)
	browser := h.browser()
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	var draft *pb.Session
	testwait.For(t, func() bool {
		res, err := sessions.CreateDraftSession(ctx, connect.NewRequest(&pb.CreateDraftSessionRequest{ProjectId: project, Model: sessionConfig().Model}))
		var ce *connect.Error
		if errors.As(err, &ce) && ce.Code() == connect.CodeInvalidArgument && ce.Message() == "no worker has reported this model" {
			return false
		}
		must(t, err)
		draft = res.Msg.Session
		return true
	})
	if !draft.Draft || draft.Ledger != nil {
		t.Fatal(draft)
	}
	id := draft.SessionId
	socket, _, err := websocket.Dial(ctx, h.base+"/v1/web/terminal", &websocket.DialOptions{HTTPClient: browser, HTTPHeader: http.Header{"Origin": {h.base}}})
	must(t, err)
	defer socket.CloseNow()
	page := terminalPage{t, ctx, socket}
	if page.read().GetList() == nil {
		t.Fatal("missing terminal list")
	}
	terminals := api.NewTerminalServiceClient(browser, h.base)
	opened, err := terminals.CreateTerminal(ctx, connect.NewRequest(&pb.CreateTerminalRequest{SessionId: id, ClientRequestId: "shell", Cols: 80, Rows: 24}))
	must(t, err)
	tid := opened.Msg.Terminal.TerminalId
	page.subscribe(tid)
	page.typeIn(tid, "draft_value=survived; printf 'from the shell' >draft.txt; printf 'file-%s\\n' ready\r")
	page.expect(tid, "file-ready")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.base+"/v1/sessions/"+id+"/files/preview?path=draft.txt", nil)
	must(t, err)
	resp, err := browser.Do(req)
	must(t, err)
	data, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	must(t, err)
	if resp.StatusCode != http.StatusOK || string(data) != "from the shell" {
		t.Fatalf("preview %s %q", resp.Status, data)
	}
	files := api.NewSessionFileServiceClient(browser, h.base)
	saved, err := files.SaveSessionFileAsAttachment(ctx, connect.NewRequest(&pb.SaveSessionFileAsAttachmentRequest{SessionId: id, Path: "draft.txt"}))
	must(t, err)
	created, err := sessions.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: project, DraftSessionId: &id, ClientRequestId: "promote", Config: sessionConfig()}))
	must(t, err)
	if s := created.Msg.Session; s.Draft || s.SessionId != id || s.Name != draft.Name {
		t.Fatal(s)
	}
	library := api.NewLibraryServiceClient(browser, h.base)
	list, err := library.ListAttachments(ctx, connect.NewRequest(&pb.ListAttachmentsRequest{SessionId: id}))
	must(t, err)
	if len(list.Msg.Attachments) != 1 || list.Msg.Attachments[0].ItemId != saved.Msg.AttachmentId {
		t.Fatal(list.Msg)
	}
	session := &sessionBrowser{t: t, ctx: ctx, api: sessions, id: id}
	session.send("hello", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	if session.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED).TurnCount != 1 {
		t.Fatal("missing first turn")
	}
	page.typeIn(tid, "printf 'shell-%s\\n' \"$draft_value\"\r")
	page.expect(tid, "shell-survived")
}
