package fakeworker

import (
	"encoding/json"
	"fmt"
	"maps"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

// Keep fake usage checkpoints separate from the SDK's conversation entries.
const usageSubpath = "fakeworker/usage"

type usageTotals struct {
	Selection string                 `json:"selection"`
	Model     string                 `json:"model"`
	Context   int                    `json:"context_tokens"`
	Models    map[string]tokenCounts `json:"models"`
}

type tokenCounts struct {
	Input    int `json:"input_tokens"`
	Output   int `json:"output_tokens"`
	Thinking int `json:"thinking_tokens"`
}

func (u tokenCounts) plus(v tokenCounts) tokenCounts {
	return tokenCounts{Input: u.Input + v.Input, Output: u.Output + v.Output, Thinking: u.Thinking + v.Thinking}
}

func (t *turn) account(model string, delta tokenCounts) {
	if t.byModel == nil {
		t.byModel = map[string]tokenCounts{}
	}
	t.byModel[model] = t.byModel[model].plus(delta)
}

// Save cumulative usage before publishing the result that exposes it. A new
// holder can then continue even if the worker died before it reported ENDED.
func (s *session) saveUsage(total usageTotals) error {
	if total.Context == s.totalUsage.Context && total.Model == s.totalUsage.Model && total.Selection == s.totalUsage.Selection && maps.Equal(total.Models, s.totalUsage.Models) {
		return nil
	}
	entry := &pb.TranscriptEntry{Uuid: uuid.NewString(), Json: jsonString(total)}
	r, err := s.request(wc.Append(s.id, s.epoch, usageSubpath, s.usageBatchSeq+1, entry))
	if err != nil {
		return fmt.Errorf("save usage: %w", err)
	}
	if r.GetOk() == nil {
		return fmt.Errorf("save usage: %v", r)
	}
	s.usageBatchSeq++
	s.totalUsage = total
	return nil
}

func (s *session) loadUsage(raw string) error {
	var total usageTotals
	if err := json.Unmarshal([]byte(raw), &total); err != nil {
		return fmt.Errorf("load usage: %w", err)
	}
	for _, n := range total.Models {
		if n.Input < 0 || n.Output < 0 || n.Thinking < 0 {
			return fmt.Errorf("load usage: negative cumulative token count")
		}
	}
	for id, old := range s.totalUsage.Models {
		n := total.Models[id]
		if n.Input < old.Input || n.Output < old.Output || n.Thinking < old.Thinking {
			return fmt.Errorf("load usage: cumulative token counts decreased")
		}
	}
	s.totalUsage = total
	return nil
}
