package coldstorage

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the cleaner and the pinned reader together. A successful resume
// alone is insufficient because Codex can skip malformed rollout records.
func TestClearCodexRolloutResume(t *testing.T) {
	binary, err := filepath.Abs("../../../node_modules/.bin/codex")
	requireOK(t, err)
	if _, err := os.Stat(binary); os.IsNotExist(err) {
		t.Skip("run npm ci to install the pinned Codex binary")
	}
	fixture, err := os.ReadFile("testdata/codex-resume.jsonl")
	requireOK(t, err)
	var cleaned bytes.Buffer
	for line := range bytes.Lines(fixture) {
		cleaned.Write(checkCodexClear(t, bytes.TrimSpace(line), clearCodexRollout))
		cleaned.WriteByte('\n')
	}

	const id = "019b0000-0000-7000-8000-000000000001"
	scratch, err := filepath.Abs("../../../.tmp")
	requireOK(t, err)
	requireOK(t, os.MkdirAll(scratch, 0700))
	home, err := os.MkdirTemp(scratch, "codex-clean-")
	requireOK(t, err)
	defer os.RemoveAll(home)
	dir := filepath.Join(home, "sessions/2026/12/11")
	requireOK(t, os.MkdirAll(dir, 0700))
	requireOK(t, os.WriteFile(filepath.Join(dir, "rollout-2026-12-11T04-00-00-"+id+".jsonl"), cleaned.Bytes(), 0600))

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "app-server", "-c", "features.apps=false", "-c", "features.plugins=false",
		"-c", "analytics.enabled=false", "-c", `model_provider="fixture"`, "-c", `model_providers.fixture.name="Fixture"`,
		"-c", `model_providers.fixture.base_url="http://127.0.0.1:1/v1"`)
	cmd.Dir = home
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home, "CODEX_HOME=" + home}
	stdin, err := cmd.StdinPipe()
	requireOK(t, err)
	stdout, err := cmd.StdoutPipe()
	requireOK(t, err)
	requireOK(t, cmd.Start())
	defer func() {
		_ = stdin.Close()
		requireOK(t, cmd.Wait())
	}()
	encoder, decoder := json.NewEncoder(stdin), json.NewDecoder(stdout)
	rpc := func(n int, method string, params map[string]any) json.RawMessage {
		t.Helper()
		requireOK(t, encoder.Encode(map[string]any{"id": n, "method": method, "params": params}))
		for {
			var reply struct {
				ID            int
				Result, Error json.RawMessage
			}
			requireOK(t, decoder.Decode(&reply))
			if reply.ID != n {
				continue
			}
			if len(reply.Error) > 0 {
				t.Fatalf("%s failed: %s", method, reply.Error)
			}
			return reply.Result
		}
	}
	init := rpc(1, "initialize", map[string]any{
		"clientInfo":   map[string]string{"name": "circus", "version": "test"},
		"capabilities": map[string]bool{"experimentalApi": true},
	})
	var server struct{ UserAgent string }
	requireOK(t, json.Unmarshal(init, &server))
	t.Logf("Resuming with %s", server.UserAgent)
	data := rpc(2, "thread/resume", map[string]any{"threadId": id, "cwd": home})
	var result struct {
		Thread struct {
			ID    string
			Turns []struct {
				Status string
				Items  []struct {
					Type, ID, ClientID, AggregatedOutput string
					Output                               []struct{ Type, Text string }
					Results                              []string
				}
			}
		}
	}
	requireOK(t, json.Unmarshal(data, &result))
	turns := result.Thread.Turns
	if result.Thread.ID != id || len(turns) != 1 || turns[0].Status != "completed" || len(turns[0].Items) != 4 {
		t.Fatalf("unexpected resumed thread: %s", data)
	}
	items := turns[0].Items
	if items[0].Type != "userMessage" || items[0].ClientID != "delivery" ||
		items[1].Type != "functionCallOutput" || items[1].ID != "call_1" || len(items[1].Output) != 1 ||
		items[1].Output[0].Type != "input_text" || items[1].Output[0].Text != Placeholder ||
		items[2].Type != "commandExecution" || items[2].ID != "command_1" || items[2].AggregatedOutput != Placeholder ||
		items[3].Type != "webSearch" || items[3].ID != "search_1" || len(items[3].Results) != 1 || items[3].Results[0] != Placeholder {
		t.Fatalf("unexpected cleaned items: %+v", items)
	}
}
