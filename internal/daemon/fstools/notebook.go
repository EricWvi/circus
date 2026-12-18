package fstools

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
)

// Jupyter stores multiline strings either whole or as fragments.
type notebookText string

func (t *notebookText) UnmarshalJSON(data []byte) error {
	if data[0] == '[' {
		var parts []string
		if err := json.Unmarshal(data, &parts); err != nil {
			return err
		}
		*t = notebookText(strings.Join(parts, ""))
		return nil
	}
	return json.Unmarshal(data, (*string)(t))
}

type cellOutput struct {
	Type string       `json:"output_type"`
	Text notebookText `json:"text,omitempty"`
	Data struct {
		Plain notebookText `json:"text/plain"`
		PNG   notebookText `json:"image/png"`
		JPEG  notebookText `json:"image/jpeg"`
		GIF   notebookText `json:"image/gif"`
		WebP  notebookText `json:"image/webp"`
	} `json:"data"`
	Ename     string   `json:"ename,omitempty"`
	Evalue    string   `json:"evalue,omitempty"`
	Traceback []string `json:"traceback,omitempty"`
}

const (
	notebookFileLimit   = wholeFileSizeLimitBytes
	notebookCellLimit   = 50000
	notebookOutputLimit = 50000
	cellOutputUnits     = 10000
	notebookImageLimit  = 87
)

var notebookLimit = errors.New("The notebook exceeds the device's processing limits. Use Bash with jq to extract the cells you need.")

type notebookCell struct {
	ID        string       `json:"id"`
	Type      string       `json:"cell_type"`
	Source    notebookText `json:"source"`
	Execution *int         `json:"execution_count"`

	Outputs []visibleOutput `json:"-"`
}

type visibleOutput struct {
	Type  string `json:"output_type"`
	Text  string `json:"text,omitempty"`
	Media string `json:"media_type,omitempty"`
	Image string `json:"data,omitempty"`
}

// Size only the representation that can reach the model. HTML, JSON and
// other alternate representations can dwarf a short text/plain result.
func visible(o cellOutput, unknown *bool) visibleOutput {
	v := visibleOutput{Type: o.Type}
	switch o.Type {
	case "stream":
		v.Text = string(o.Text)
	case "error":
		v.Text = strings.Join(append([]string{o.Ename + ": " + o.Evalue}, o.Traceback...), "\n")
	case "display_data", "execute_result":
		v.Text = string(o.Data.Plain)
		for _, image := range []struct {
			media string
			data  notebookText
		}{
			{"image/png", o.Data.PNG}, {"image/jpeg", o.Data.JPEG}, {"image/gif", o.Data.GIF}, {"image/webp", o.Data.WebP},
		} {
			if image.data != "" {
				v.Media, v.Image = image.media, string(image.data)
				break
			}
		}
	default:
		if !*unknown {
			v.Text = "Outputs of an unknown type are not shown."
			*unknown = true
		}
	}
	return v
}

func (c *notebookCell) readOutputs(ctx context.Context, dec *json.Decoder, index int, remaining *int) error {
	token, err := dec.Token()
	if err != nil || token == nil {
		return err
	}
	if token != json.Delim('[') {
		return errors.New("expected an array of cell outputs")
	}
	units := 0
	unknown := false
	for dec.More() {
		if err := ctx.Err(); err != nil {
			return err
		}
		if *remaining == 0 {
			return notebookLimit
		}
		*remaining--
		if units > cellOutputUnits {
			if err := skipNotebookValue(dec); err != nil {
				return err
			}
			continue
		}
		var o cellOutput
		if err := dec.Decode(&o); err != nil {
			return err
		}
		v := visible(o, &unknown)
		units += len(v.Image)
		for _, r := range v.Text {
			units++
			if r > 0xffff {
				units++
			}
			if units > cellOutputUnits {
				break
			}
		}
		if units > cellOutputUnits {
			c.Outputs = []visibleOutput{{Type: "stream", Text: fmt.Sprintf("Outputs are too large to include. Use Bash with: cat <notebook_path> | jq '.cells[%d].outputs'", index)}}
			continue
		}
		if v.Text != "" || v.Image != "" {
			c.Outputs = append(c.Outputs, v)
		}
	}
	_, err = dec.Token()
	return err
}

// Bound bytes and structure as the decoder reads. Quoting state spans
// buffer boundaries, including a backslash at the end of a buffer.
type notebookReader struct {
	ctx               context.Context
	src               io.Reader
	quoted, escaped   bool
	separators, bytes int
}

func (r *notebookReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := r.src.Read(p[:min(len(p), 64<<10)])
	r.bytes += n
	if r.bytes > notebookFileLimit {
		return 0, notebookLimit
	}
	for _, b := range p[:n] {
		if r.escaped {
			r.escaped = false
			continue
		}
		if r.quoted && b == '\\' {
			r.escaped = true
			continue
		}
		if b == '"' {
			r.quoted = !r.quoted
		}
		if !r.quoted && (b == ',' || b == ':' || b == '[' || b == '{') {
			r.separators++
			if r.separators > 1000000 {
				return 0, notebookLimit
			}
		}
	}
	return n, err
}

// Skip a value without materializing nested arrays or maps.
func skipNotebookValue(dec *json.Decoder) error {
	depth := 0
	for {
		t, err := dec.Token()
		if err != nil {
			return err
		}
		switch t {
		case json.Delim('['), json.Delim('{'):
			depth++
		case json.Delim(']'), json.Delim('}'):
			depth--
		}
		if depth <= 0 {
			return nil
		}
	}
}

func notebookObject(dec *json.Decoder, field func(string) error) error {
	token, err := dec.Token()
	if err != nil {
		return err
	}
	if token != json.Delim('{') {
		return errors.New("expected a JSON object")
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return err
		}
		name, ok := key.(string)
		if !ok {
			return errors.New("expected a field name")
		}
		if err := field(name); err != nil {
			return err
		}
	}
	_, err = dec.Token()
	return err
}

func readNotebookCell(ctx context.Context, dec *json.Decoder, index int, remaining *int) (notebookCell, error) {
	var c notebookCell
	err := notebookObject(dec, func(key string) error {
		switch key {
		case "id":
			return dec.Decode(&c.ID)
		case "cell_type":
			return dec.Decode(&c.Type)
		case "source":
			return dec.Decode(&c.Source)
		case "execution_count":
			return dec.Decode(&c.Execution)
		case "outputs":
			return c.readOutputs(ctx, dec, index, remaining)
		default:
			return skipNotebookValue(dec)
		}
	})
	if c.ID == "" {
		c.ID = fmt.Sprintf("cell-%d", index)
	}
	return c, err
}

func notebookRange(req *pb.ReadRequest) (uint64, uint64) {
	// Bound the start before adding the limit, even for a maximum uint64 offset.
	start := min(max(req.GetOffset(), 1)-1, notebookCellLimit)
	return start, start + uint64(req.GetLimit())
}

// The language field may follow cells. Accumulate per-cell costs first,
// then add the size of the single encoded language to each prefix sum.
func parseNotebook(ctx context.Context, src io.Reader, req *pb.ReadRequest) ([]notebookCell, []int64, error) {
	reader := bufio.NewReader(&notebookReader{ctx: ctx, src: src})
	if prefix, err := reader.Peek(3); err == nil && string(prefix) == textutil.UTF8BOM {
		_, _ = reader.Discard(3)
	}
	dec := json.NewDecoder(reader)
	var metadata struct {
		Language struct {
			Name string `json:"name"`
		} `json:"language_info"`
	}
	var cells []notebookCell
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	sizes := []int64{0}
	remaining := notebookOutputLimit
	start, end := notebookRange(req)
	seen := false
	err := notebookObject(dec, func(key string) error {
		switch key {
		case "metadata":
			return dec.Decode(&metadata)
		case "cells":
			if seen {
				return errors.New("duplicate cells array")
			}
			seen = true
			token, err := dec.Token()
			if err != nil {
				return err
			}
			if token != json.Delim('[') {
				return errors.New("expected an array of cells")
			}
			for dec.More() {
				if err := ctx.Err(); err != nil {
					return err
				}
				i := len(cells)
				if i == notebookCellLimit {
					return notebookLimit
				}
				c, err := readNotebookCell(ctx, dec, i, &remaining)
				if err != nil {
					return err
				}
				buf.Reset()
				if err := enc.Encode(struct {
					ID        string          `json:"cell_id"`
					Type      string          `json:"cellType"`
					Source    notebookText    `json:"source"`
					Execution *int            `json:"execution_count,omitempty"`
					Outputs   []visibleOutput `json:"outputs,omitempty"`
				}{c.ID, c.Type, c.Source, c.Execution, c.Outputs}); err != nil {
					return err
				}
				sizes = append(sizes, sizes[i]+int64(buf.Len()))
				// Keep at most the inline prefix and the requested page. Metadata
				// can only increase the size once all fields have been read.
				if sizes[i+1] > nativeReadSizeLimitBytes && (uint64(i) < start || uint64(i) >= end || sizes[i+1]-sizes[start] > nativeReadSizeLimitBytes) {
					c = notebookCell{}
				}
				cells = append(cells, c)
			}
			_, err = dec.Token()
			return err
		default:
			return skipNotebookValue(dec)
		}
	})
	if err != nil {
		return nil, nil, err
	}
	if !seen {
		return nil, nil, errors.New("expected an array of cells")
	}
	if _, err := dec.Token(); err != io.EOF {
		if err == nil {
			err = errors.New("unexpected data after notebook")
		}
		return nil, nil, err
	}
	if language := metadata.Language.Name; language != "" {
		buf.Reset()
		if err := enc.Encode(language); err != nil {
			return nil, nil, err
		}
		cost := int64(len(`,"language":`) + buf.Len() - 1)
		for i := range sizes {
			sizes[i] += int64(i) * cost
		}
	}
	return cells, sizes, nil
}

const notebookHelp = ` Use Bash with jq to read specific portions:
  cat <notebook_path> | jq '.cells[:20]' # First 20 cells
  cat <notebook_path> | jq '.cells[100:120]' # Cells 100-120
  cat <notebook_path> | jq '.cells | length' # Count total cells
  cat <notebook_path> | jq '.cells[] | select(.cell_type=="code") | .source' # All code sources`

func readNotebook(ctx context.Context, f *os.File, info os.FileInfo, req *pb.ReadRequest) (*pb.DeviceResult, error) {
	if info.Size() > notebookFileLimit {
		return output(notebookLimit.Error(), true), nil
	}
	digest := sha256.New()
	cells, sizes, err := parseNotebook(ctx, io.TeeReader(f, digest), req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, notebookLimit) {
			return output(err.Error(), true), nil
		}
		reason := err.Error()
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			reason = "JSON Parse error: Expected '}'"
		}
		return output("Notebook file is not valid JSON (it may be truncated, corrupted, or still being written): "+reason, true), nil
	}
	total := len(cells)
	notice := ""
	if size := 1 + sizes[total]; size > nativeReadSizeLimitBytes {
		start, end := notebookRange(req)
		end = min(end, uint64(total))
		prefix := "Notebook content (" + textutil.FormatSize(size) + ") exceeds maximum allowed size (256KB). "
		if start >= end {
			return output(prefix+fmt.Sprintf("It has %d cells. To read some of them, set offset to the first cell you want, counting from 1, and limit to how many cells.", len(cells))+notebookHelp, true), nil
		}
		notice = fmt.Sprintf("\nThese are cells %d to %d of %d.\n", start+1, end, len(cells))
		cells = cells[start:end]
		if 1+sizes[end]-sizes[start] > nativeReadSizeLimitBytes {
			return output(prefix+"Those cells are too large together. Ask for fewer."+notebookHelp, true), nil
		}
	}
	blocks := notebookBlocks(cells, notice)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &pb.DeviceResult{
		Output: &pb.ToolOutput{Content: blocks},
		Detail: &pb.DeviceResult_Read{Read: &pb.ReadResult{
			Kind: pb.ReadResult_KIND_NOTEBOOK, Sha256: hex.EncodeToString(digest.Sum(nil)), MtimeUnixMs: info.ModTime().UnixMilli(),
		}},
	}, nil
}

func notebookBlocks(cells []notebookCell, notice string) []*pb.ContentBlock {
	images := 0
	for _, c := range cells {
		for _, o := range c.Outputs {
			if o.Image != "" {
				images++
			}
		}
	}
	var blocks []*pb.ContentBlock
	var text strings.Builder
	flush := func(trim bool) {
		body := text.String()
		if trim {
			body = strings.TrimSuffix(body, "\n")
		}
		if body != "" {
			blocks = append(blocks, &pb.ContentBlock{Block: &pb.ContentBlock_Text{Text: body}})
		}
		text.Reset()
	}
	for _, c := range cells {
		fmt.Fprintf(&text, `<cell id="%s">`, c.ID)
		if c.Type != "code" {
			fmt.Fprintf(&text, "<cell_type>%s</cell_type>", c.Type)
		}
		fmt.Fprintf(&text, "%s</cell id=\"%s\">\n", c.Source, c.ID)
		for _, o := range c.Outputs {
			if o.Text != "" {
				fmt.Fprintf(&text, "\n%s\n", o.Text)
			}
			if o.Image == "" {
				continue
			}
			flush(true)
			images--
			block := &pb.ContentBlock{}
			if images >= notebookImageLimit {
				block.Block = &pb.ContentBlock_Text{Text: "[media removed: request limit. You have not seen this: it did not fit in the request. If you need it, get it again once, by itself. If it is dropped again, go on without it and say so. Re-reading pushes out others and re-sends everything, so don't re-read them all.]"}
			} else {
				data, err := base64.StdEncoding.DecodeString(o.Image)
				if err != nil {
					continue
				}
				block.Block = &pb.ContentBlock_Image{Image: &pb.ImageBlock{Data: data, MediaType: o.Media}}
			}
			blocks = append(blocks, block)
		}
	}
	flush(notice != "")
	if len(blocks) == 0 {
		notice = "(Read completed with no output)"
	}
	if notice != "" {
		blocks = append(blocks, &pb.ContentBlock{Block: &pb.ContentBlock_Text{Text: notice}})
	}
	return blocks
}
