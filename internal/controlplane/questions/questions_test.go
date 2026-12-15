package questions_test

import (
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/questions"
	"github.com/EricWvi/circus/internal/store"
)

func TestParse(t *testing.T) {
	qs, err := questions.Parse(`{"questions":[{"question":"Q?","header":"H","multiSelect":true,"extra":1,` +
		`"options":[{"label":"A","description":"a","preview":"p"},{"label":"B"}]}]}`)
	if err != nil {
		t.Fatal(err)
	}
	if len(qs) != 1 || qs[0].Question != "Q?" || qs[0].Header != "H" || !qs[0].MultiSelect || len(qs[0].Options) != 2 || qs[0].Options[1].Label != "B" {
		t.Fatalf("questions %+v", qs)
	}
	if questions.Summary(qs) != "Q?" {
		t.Fatal(questions.Summary(qs))
	}
	for _, bad := range []string{
		"", "null", `[]`, `{"questions":null}`, "{\"questions\":[]}\xff",
		`{"questions":[{"question":"Q?","header":"H","multiSelect":false,"options":[{"label":"A","description":1},{"label":"B"}]}]}`,
		`{"questions":[{"question":"Q?","header":"H","multiSelect":false,"options":[{"label":"A","preview":{}},{"label":"B"}]}]}`,
		`{"questions":[{"question":"` + strings.Repeat("q", questions.MaxQuestionBytes+1) + `","header":"H","multiSelect":false,"options":[{"label":"A"},{"label":"B"}]}]}`,
		`{"questions":[{"question":"Q?","header":"H","multiSelect":false,"options":[{"label":"` + strings.Repeat("l", questions.MaxLabelBytes+1) + `"},{"label":"B"}]}]}`,
	} {
		if _, err := questions.Parse(bad); err == nil {
			t.Fatalf("parsed %.80q", bad)
		}
	}
}

func TestAnswerText(t *testing.T) {
	got := questions.AnswerText([]*circusv1.QuestionAnswer{
		{Question: "Which <color>?", Selected: []string{"Blue"}},
		{Question: `Say "hi"`, Other: "tab\there\u2028"},
		{Question: "Which features?", Selected: []string{"A", "B"}, Other: "and C"},
	})
	want := `The user answered your questions: "Which <color>?"="Blue", "Say \"hi\""="tab\there\u2028", ` +
		`"Which features?"="A, B, and C". Continue with these answers in mind.`
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestCodexQuestions(t *testing.T) {
	const input = `{"questions":[{"id":"color","header":"Color","question":"Which color?","isOther":true,"isSecret":false,"options":[{"label":"Blue","description":""},{"label":"Red","description":"Warm"}]},{"id":"title","header":"Title","question":"What title?","isOther":false,"isSecret":true,"options":null}]}`
	qs, err := questions.ParseCodex(input)
	if err != nil || len(qs) != 2 || len(qs[1].Options) != 0 || qs[0].MultiSelect {
		t.Fatalf("parsed = %+v, %v", qs, err)
	}
	for _, invalid := range []string{
		input + "{}", `{"questions":[]}`,
		strings.Replace(input, `"id":"color",`, "", 1),
		strings.Replace(input, `"header":"Color",`, "", 1),
		strings.Replace(input, `"question":"Which color?",`, "", 1),
		strings.Replace(input, `,"description":""`, "", 1),
		strings.Replace(input, `{"label":"Red","description":"Warm"}`, strings.Repeat(`{"label":"Red","description":"Warm"},`, 4)+`{"label":"Red","description":"Warm"}`, 1),
		strings.Replace(input, `"description":""`, `"description":"`+strings.Repeat("x", 32<<10)+`"`, 1),
	} {
		if _, err := questions.ParseCodex(invalid); err == nil {
			t.Fatalf("invalid Codex input accepted (%d bytes)", len(invalid))
		}
	}
	atLimit := strings.Repeat("é", questions.MaxQuestionBytes/2)
	if _, err := questions.ParseCodex(strings.Replace(input, "Which color?", atLimit, 1)); err != nil {
		t.Fatalf("question at byte limit: %v", err)
	}
	if _, err := questions.ParseCodex(strings.Replace(input, "Which color?", atLimit+"x", 1)); err == nil {
		t.Fatal("question over byte limit accepted")
	}

	blue := &circusv1.QuestionAnswer{Question: "Which color?", Selected: []string{"Blue"}}
	title := &circusv1.QuestionAnswer{Question: "What title?", Other: `A "quote"`}
	for _, invalid := range [][]*circusv1.QuestionAnswer{
		{blue}, {title, blue}, {blue, {Question: "What title?", Selected: []string{"title"}}},
		{{Question: "Which color?", Selected: []string{"Blue", "Red"}}, title},
		{{Question: "Which color?", Selected: []string{"Green"}}, title},
		{blue, {Question: "What title?"}},
	} {
		if err := questions.CheckAnswers(qs, invalid); err == nil {
			t.Fatalf("invalid answers accepted: %v", invalid)
		}
	}
	answers := []*circusv1.QuestionAnswer{blue, title}
	if err := questions.CheckAnswers(qs, answers); err != nil {
		t.Fatal(err)
	}
	const want = `The user answered your questions: "Which color?" (id "color")="Blue", "What title?" (id "title")="A \"quote\"". Continue with these answers in mind.`
	if got := questions.CodexAnswerText(qs, answers); got != want {
		t.Fatalf("answer = %q, want %q", got, want)
	}
}

func TestAsyncQuestion(t *testing.T) {
	title := strings.Repeat("a", 511) + "é"
	raw := `{"questions":[{"id":"[\"request_user_input_async\",\"call\",0]","header":"Question 1","question":"` + title + `","options":null}]}`
	a := store.Approval{Tool: questions.CodexAsyncTool, ToolUseID: "call", InputJSON: raw}
	qs, err := questions.ParseApproval(store.AgentCodex, a)
	if err != nil {
		t.Fatal(err)
	}
	text, err := questions.AsyncAnswerText(qs, []*circusv1.QuestionAnswer{{Question: title, Other: "  Yes  "}})
	if err != nil || !strings.Contains(text, `"answer":"Yes","question":"`+strings.Repeat("a", 511)+`"`) {
		t.Fatalf("async text %q, %v", text, err)
	}
	if _, err := questions.ParseApproval(store.AgentClaudeCode, a); err == nil {
		t.Fatal("accepted a Codex question from Claude Code")
	}
	a.ToolUseID = "wrong"
	if _, err := questions.ParseApproval(store.AgentCodex, a); err == nil {
		t.Fatal("accepted a mismatched item ID")
	}
}
