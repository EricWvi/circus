// Package questions validates Claude Code and Codex question approvals and
// formats the user's answers for the next turn.
package questions

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/prompts"
	"github.com/EricWvi/circus/internal/store"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
)

// Tool is the name of the tool a question approval carries.
const Tool = "AskUserQuestion"

// CodexTool is the app-server requestUserInput tool.
const CodexTool = "request_user_input"

// CodexAsyncTool identifies non-blocking questions in both the API and events.
const CodexAsyncTool = store.CodexAsyncQuestionTool

// Bounds of an AskUserQuestion input (the whole input is bounded by
// store.MaxQuestionInputBytes) and of the answers.
const (
	MinQuestions = 1
	MaxQuestions = 4
	MinOptions   = 2
	MaxOptions   = 4
	// MaxQuestionBytes bounds a question's text, and so the question an
	// answer names.
	MaxQuestionBytes = 4 << 10
	// MaxHeaderBytes bounds a question's header (a short chip).
	MaxHeaderBytes = 256
	// MaxLabelBytes bounds an option's label.
	MaxLabelBytes = 1 << 10
	// MaxOtherBytes bounds the user's own answer.
	MaxOtherBytes = 4 << 10
)

// Option is one choice of a question.
type Option struct {
	Label string
}

// Question is one question of an AskUserQuestion input.
type Question struct {
	ID          string // Set for Codex questions.
	Question    string
	Header      string
	Options     []Option
	MultiSelect bool
}

// Parse validates an AskUserQuestion input (as the CLI gave it to the
// worker's canUseTool) and returns its questions: 1-4 questions, each with
// a nonempty question (unique in the input) and header, 2-4 options with
// nonempty labels unique in the question, and a boolean multiSelect.
// Other fields (an option's description and preview, fields the tool may
// add) are kept in the stored input but not read here. Errors describe
// the first problem.
func Parse(inputJSON string) ([]Question, error) {
	if !utf8.ValidString(inputJSON) {
		return nil, errors.New("the input is not valid UTF-8")
	}
	var raw struct {
		Questions []struct {
			Question    *string `json:"question"`
			Header      *string `json:"header"`
			MultiSelect *bool   `json:"multiSelect"`
			Options     []struct {
				Label       *string `json:"label"`
				Description any     `json:"description"`
				Preview     any     `json:"preview"`
			} `json:"options"`
		} `json:"questions"`
	}
	dec := json.NewDecoder(strings.NewReader(inputJSON))
	if err := dec.Decode(&raw); err != nil {
		return nil, fmt.Errorf("the input is not an AskUserQuestion input: %v", err)
	}
	if dec.More() {
		return nil, errors.New("the input has data after its JSON object")
	}
	if n := len(raw.Questions); n < MinQuestions || n > MaxQuestions {
		return nil, fmt.Errorf("the input needs %d-%d questions, not %d", MinQuestions, MaxQuestions, n)
	}
	out := make([]Question, 0, len(raw.Questions))
	seen := map[string]bool{}
	for i, rq := range raw.Questions {
		var q Question
		switch {
		case rq.Question == nil || *rq.Question == "":
			return nil, fmt.Errorf("question %d has no question text", i+1)
		case len(*rq.Question) > MaxQuestionBytes:
			return nil, fmt.Errorf("question %d is longer than %d bytes", i+1, MaxQuestionBytes)
		case seen[*rq.Question]:
			return nil, fmt.Errorf("question %d repeats an earlier question", i+1)
		case rq.Header == nil || *rq.Header == "":
			return nil, fmt.Errorf("question %d has no header", i+1)
		case len(*rq.Header) > MaxHeaderBytes:
			return nil, fmt.Errorf("question %d has a header longer than %d bytes", i+1, MaxHeaderBytes)
		case rq.MultiSelect == nil:
			return nil, fmt.Errorf("question %d has no boolean multiSelect", i+1)
		case len(rq.Options) < MinOptions || len(rq.Options) > MaxOptions:
			return nil, fmt.Errorf("question %d needs %d-%d options, not %d", i+1, MinOptions, MaxOptions, len(rq.Options))
		}
		seen[*rq.Question] = true
		q.Question, q.Header, q.MultiSelect = *rq.Question, *rq.Header, *rq.MultiSelect
		labels := map[string]bool{}
		for j, ro := range rq.Options {
			switch {
			case ro.Label == nil || *ro.Label == "":
				return nil, fmt.Errorf("option %d of question %d has no label", j+1, i+1)
			case len(*ro.Label) > MaxLabelBytes:
				return nil, fmt.Errorf("option %d of question %d has a label longer than %d bytes", j+1, i+1, MaxLabelBytes)
			case labels[*ro.Label]:
				return nil, fmt.Errorf("option %d of question %d repeats a label", j+1, i+1)
			}
			if _, ok := ro.Description.(string); ro.Description != nil && !ok {
				return nil, fmt.Errorf("option %d of question %d has a description that is not a string", j+1, i+1)
			}
			if _, ok := ro.Preview.(string); ro.Preview != nil && !ok {
				return nil, fmt.Errorf("option %d of question %d has a preview that is not a string", j+1, i+1)
			}
			labels[*ro.Label] = true
			q.Options = append(q.Options, Option{Label: *ro.Label})
		}
		out = append(out, q)
	}
	return out, nil
}

// ParseCodex validates the question array from item/tool/requestUserInput.
func ParseCodex(inputJSON string) ([]Question, error) {
	if len(inputJSON) > store.MaxQuestionInputBytes || !utf8.ValidString(inputJSON) {
		return nil, errors.New("the input must be UTF-8 and at most 32 KiB")
	}
	var raw struct {
		Questions []struct {
			ID       string `json:"id"`
			Question string `json:"question"`
			Header   string `json:"header"`
			IsOther  bool   `json:"isOther"`
			IsSecret bool   `json:"isSecret"`
			Options  []struct {
				Label       string  `json:"label"`
				Description *string `json:"description"`
			} `json:"options"`
		} `json:"questions"`
	}
	if err := json.Unmarshal([]byte(inputJSON), &raw); err != nil {
		return nil, fmt.Errorf("invalid request_user_input JSON: %w", err)
	}
	if n := len(raw.Questions); n < MinQuestions || n > MaxQuestions {
		return nil, fmt.Errorf("the input needs %d-%d questions, not %d", MinQuestions, MaxQuestions, n)
	}
	out := make([]Question, 0, len(raw.Questions))
	for i, rq := range raw.Questions {
		if rq.ID == "" || rq.Header == "" || rq.Question == "" {
			return nil, fmt.Errorf("question %d needs an id, header and question text", i+1)
		}
		if len(rq.Question) > MaxQuestionBytes {
			return nil, fmt.Errorf("question %d is longer than %d bytes", i+1, MaxQuestionBytes)
		}
		if len(rq.Options) > MaxOptions {
			return nil, fmt.Errorf("question %d has more than %d options", i+1, MaxOptions)
		}
		q := Question{ID: rq.ID, Question: rq.Question, Header: rq.Header}
		for j, option := range rq.Options {
			if option.Label == "" || option.Description == nil {
				return nil, fmt.Errorf("option %d of question %d needs a label and description", j+1, i+1)
			}
			q.Options = append(q.Options, Option{Label: option.Label})
		}
		out = append(out, q)
	}
	return out, nil
}

// ParseApproval checks the tool against the session and parses the stored
// input the same way at registration and resolution.
func ParseApproval(agent store.AgentKind, a store.Approval) ([]Question, error) {
	if agent != store.AgentCodex {
		if a.Tool != Tool {
			return nil, fmt.Errorf("a question approval's tool is %s", Tool)
		}
		return Parse(a.InputJSON)
	}
	if a.Tool != CodexTool && a.Tool != CodexAsyncTool {
		return nil, fmt.Errorf("a Codex question approval's tool is %s or %s", CodexTool, CodexAsyncTool)
	}
	qs, err := ParseCodex(a.InputJSON)
	if err != nil || a.Tool == CodexTool {
		return qs, err
	}
	for i, q := range qs {
		// The TUI keys individual answers by the source message and position.
		var id []any
		if len(q.ID) > 512 || json.Unmarshal([]byte(q.ID), &id) != nil || len(id) != 3 ||
			id[0] != CodexAsyncTool || id[1] != a.ToolUseID || id[2] != float64(i) {
			return nil, fmt.Errorf("question %d has an invalid async question ID", i+1)
		}
	}
	return qs, nil
}

// Summary is a question approval's display: its first question.
func Summary(qs []Question) string {
	if len(qs) == 0 {
		return ""
	}
	return qs[0].Question
}

// CheckAnswers validates the answers to qs: exactly one per question, in
// order, each naming its question verbatim; selected labels are the
// question's option labels, without repeats, more than one only when it is
// multiSelect; selected and other are not both empty; other is at most
// MaxOtherBytes.
func CheckAnswers(qs []Question, answers []*circusv1.QuestionAnswer) error {
	if len(answers) != len(qs) {
		return fmt.Errorf("%d answers for %d questions", len(answers), len(qs))
	}
	for i, a := range answers {
		q := qs[i]
		if a.GetQuestion() != q.Question {
			return fmt.Errorf("answer %d does not name question %d verbatim", i+1, i+1)
		}
		if len(a.GetSelected()) == 0 && a.GetOther() == "" {
			return fmt.Errorf("answer %d selects nothing and gives no answer of its own", i+1)
		}
		if len(a.GetSelected()) > 1 && !q.MultiSelect {
			return fmt.Errorf("answer %d selects %d options of a single-choice question", i+1, len(a.GetSelected()))
		}
		if len(a.GetOther()) > MaxOtherBytes {
			return fmt.Errorf("answer %d is longer than %d bytes", i+1, MaxOtherBytes)
		}
		chosen := map[string]bool{}
		for _, label := range a.GetSelected() {
			if chosen[label] {
				return fmt.Errorf("answer %d selects an option twice", i+1)
			}
			chosen[label] = true
			found := false
			for _, o := range q.Options {
				if o.Label == label {
					found = true
					break
				}
			}
			if !found {
				return fmt.Errorf("answer %d selects a label that is not an option of question %d", i+1, i+1)
			}
		}
	}
	return nil
}

// AnswerText is the input that gives checked answers to the model
// (prompts.QuestionAnswers), after the tool result Claude Code writes for
// an answered AskUserQuestion.
func AnswerText(answers []*circusv1.QuestionAnswer) string {
	return prompts.QuestionAnswers(promptAnswers(nil, answers), false)
}

// CodexAnswerText includes the request's question IDs alongside its verbatim text.
func CodexAnswerText(qs []Question, answers []*circusv1.QuestionAnswer) string {
	return prompts.QuestionAnswers(promptAnswers(qs, answers), qs != nil)
}

// AsyncAnswerText accepts a single choice or a typed response per question.
func AsyncAnswerText(qs []Question, answers []*circusv1.QuestionAnswer) (string, error) {
	for i, a := range answers {
		hasOption := len(a.GetSelected()) > 0
		if hasOption && a.GetOther() != "" || !hasOption && strings.TrimSpace(a.GetOther()) == "" {
			return "", fmt.Errorf("answer %d needs either one option or a text answer", i+1)
		}
	}
	return prompts.AsyncQuestionAnswers(promptAnswers(qs, answers)), nil
}

func promptAnswers(qs []Question, answers []*circusv1.QuestionAnswer) []prompts.QuestionAnswer {
	out := make([]prompts.QuestionAnswer, len(answers))
	for i, a := range answers {
		out[i] = prompts.QuestionAnswer{Question: a.GetQuestion(), Selected: a.GetSelected(), Other: a.GetOther()}
		if qs != nil {
			out[i].ID = qs[i].ID
		}
	}
	return out
}
