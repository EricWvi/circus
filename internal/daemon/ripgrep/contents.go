package ripgrep

import (
	"context"
	"encoding/json"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type Options struct {
	Pattern                         string
	CaseSensitive, WholeWord, Regex bool
}

// Limits bounds the result, including the total number of file, line and
// range objects when the caller needs to fit them in one message.
type Limits struct {
	Files, Lines, LineBytes, Objects int
}

type File struct {
	Path  string
	Lines []Line
}

type Line struct {
	Number uint32
	Text   string
	Ranges []Range
	Cut    bool
}

// Range is half-open, in UTF-16 code units of Text.
type Range struct{ Start, End int }

type event struct {
	Type string
	Data struct {
		Path  struct{ Text string }
		Lines struct {
			Text  string
			Bytes []byte
		}
		Number  uint32  `json:"line_number"`
		Matches []Range `json:"submatches"`
		Binary  *uint64 `json:"binary_offset"`
	}
}

func (e *Engine) Contents(ctx context.Context, root string, opts Options, limits Limits) ([]File, bool, error) {
	exe, err := executable(e.StateDir)
	if err != nil {
		return nil, false, ErrUnavailable
	}
	args := []string{"--json", "--sort", "path"}
	if !opts.CaseSensitive {
		args = append(args, "--ignore-case")
	}
	if !opts.Regex {
		args = append(args, "--fixed-strings")
	}
	if opts.WholeWord {
		args = append(args, "--word-regexp")
	}
	args = append(args, "-e", opts.Pattern)
	var files []File
	lines, objects := 0, 0
	cut, err := run(ctx, exe, root, false, args, func(data []byte) (bool, error) {
		var ev event
		if err := json.Unmarshal(data, &ev); err != nil {
			return false, err
		}
		name := relative(ev.Data.Path.Text)
		if name == "" {
			return true, nil
		}
		newFile := len(files) == 0 || files[len(files)-1].Path != name
		if ev.Type == "end" && !newFile {
			// A NUL may be detected after the first matching lines.
			if ev.Data.Binary != nil {
				last := files[len(files)-1]
				lines -= len(last.Lines)
				objects--
				for _, l := range last.Lines {
					objects -= 1 + len(l.Ranges)
				}
				files = files[:len(files)-1]
			}
			return true, nil
		}
		if ev.Type != "match" {
			return true, nil
		}
		line := ev.line(limits.LineBytes)
		cost := 1 + len(line.Ranges)
		if newFile {
			cost++
		}
		if objects+cost > limits.Objects || lines >= limits.Lines || newFile && len(files) >= limits.Files {
			return false, nil
		}
		if newFile {
			files = append(files, File{Path: name})
		}
		file := &files[len(files)-1]
		file.Lines = append(file.Lines, line)
		lines++
		objects += cost
		return true, nil
	})
	return files, cut, err
}

func (ev *event) line(limit int) Line {
	d := &ev.Data
	text := d.Lines.Text
	if d.Lines.Bytes != nil {
		text = string(d.Lines.Bytes)
	}
	if before, ok := strings.CutSuffix(text, "\n"); ok {
		text = strings.TrimSuffix(before, "\r")
	}
	// rg reports raw byte positions even when it base64-encodes a line.
	// Replace each invalid byte and adjust the offsets in one forward pass.
	if !utf8.ValidString(text) {
		var out strings.Builder
		prev := 0
		convert := func(pos int) int {
			pos = min(pos, len(text))
			for prev < pos {
				r, width := utf8.DecodeRuneInString(text[prev:])
				out.WriteRune(r)
				prev += width
			}
			return out.Len() - (prev - pos)
		}
		for i, r := range d.Matches {
			d.Matches[i] = Range{convert(r.Start), convert(r.End)}
		}
		convert(len(text))
		text = out.String()
	}
	// A byte-mode regex can match part of a Unicode character. Highlight
	// the whole character, even when several matches touch the same rune.
	for i, r := range d.Matches {
		lo := min(max(0, r.Start), len(text))
		hi := min(max(lo, r.End), len(text))
		for lo > 0 && lo < len(text) && !utf8.RuneStart(text[lo]) {
			lo--
		}
		for hi < len(text) && !utf8.RuneStart(text[hi]) {
			hi++
		}
		d.Matches[i] = Range{lo, hi}
	}
	start := 0
	if len(text) > limit && len(d.Matches) > 0 {
		first := d.Matches[0]
		padding := max(0, limit-(first.End-first.Start)) / 2
		start = min(max(0, first.Start-padding), len(text)-limit)
		// Round toward the first match so a full match at the end of
		// a line is never lost to a partial rune at the left edge.
		for start < len(text) && !utf8.RuneStart(text[start]) {
			start++
		}
	}
	end := min(len(text), start+limit)
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end--
	}
	line := Line{Number: d.Number, Text: strings.Clone(text[start:end]), Cut: len(text) > limit}
	offset := make([]int, len(line.Text)+1)
	units := 0
	for i, r := range line.Text {
		offset[i] = units
		units += utf16.RuneLen(r)
	}
	offset[len(line.Text)] = units
	for _, r := range d.Matches {
		if r.Start > end || r.Start == end && r.End > end {
			break
		}
		if r.Start < start {
			continue
		}
		line.Ranges = append(line.Ranges, Range{offset[r.Start-start], offset[min(end, r.End)-start]})
	}
	return line
}
