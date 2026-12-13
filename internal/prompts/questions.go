package prompts

import (
	"bytes"
	"encoding/json"
	"strings"
)

// QuestionAnswer is the user's answer to one question.
type QuestionAnswer struct {
	// Question is the question's verbatim text.
	Question string
	// ID is the question's ID; QuestionAnswers shows it when withIDs.
	ID string
	// Selected are the labels of the chosen options.
	Selected []string
	// Other is the user's own answer, or "".
	Other string
}

// QuestionAnswers is the input that gives checked answers to the model:
//
//	The user answered your questions: "<question>"="<answer>", .... Continue with these answers in mind.
//
// With withIDs each question is followed by (id "<id>"). An answer is its
// selected labels joined with ", ", then the user's own answer after them.
// Each question and answer is quoted as a JSON string, so quotes,
// backslashes and control characters in the user's text cannot break the
// format.
func QuestionAnswers(answers []QuestionAnswer, withIDs bool) string {
	var b strings.Builder
	b.WriteString("The user answered your questions: ")
	for i, a := range answers {
		if i > 0 {
			b.WriteString(", ")
		}
		parts := append([]string(nil), a.Selected...)
		if a.Other != "" {
			parts = append(parts, a.Other)
		}
		b.WriteString(quote(a.Question))
		if withIDs {
			b.WriteString(" (id ")
			b.WriteString(quote(a.ID))
			b.WriteByte(')')
		}
		b.WriteByte('=')
		b.WriteString(quote(strings.Join(parts, ", ")))
	}
	b.WriteString(". Continue with these answers in mind.")
	return b.String()
}

// quote is s as a JSON string, without HTML escaping.
func quote(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s) // a string always encodes
	return strings.TrimSuffix(buf.String(), "\n")
}
