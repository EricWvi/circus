package fstools

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"testing/iotest"
)

func TestNotebookResourceBounds(t *testing.T) {
	for _, test := range []struct {
		name, prefix, item, suffix string
		count                      int
	}{
		{"cells", `{"cells":[`, `{}`, `]}`, notebookCellLimit + 1},
		{"outputs", `{"cells":[{"outputs":[`, `{}`, `]}]}`, notebookOutputLimit + 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			data := []byte(test.prefix + strings.Repeat(test.item+",", test.count-1) + test.item + test.suffix)
			if _, _, err := parseNotebook(t.Context(), bytes.NewReader(data), nil); !errors.Is(err, notebookLimit) {
				t.Fatalf("expected notebook limit, got %v", err)
			}
		})
	}
}

func TestNotebookLanguageBudget(t *testing.T) {
	data := []byte(`{"metadata":{"language_info":{"name":"` + strings.Repeat("a", 64<<10) + `"}},"cells":[` + strings.Repeat("{},", 999) + "{}]}")
	cells, sizes, err := parseNotebook(t.Context(), bytes.NewReader(data), nil)
	if err != nil || len(cells) != 1000 || sizes[1000] < 1000*(64<<10) {
		t.Fatalf("unexpected notebook budget: cells=%d err=%v", len(cells), err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := parseNotebook(ctx, bytes.NewReader(data), nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}

func TestNotebookStreaming(t *testing.T) {
	// Exercise field order, a split BOM, escaping, and trailing garbage.
	input := "\xef\xbb\xbf" + `{"cells":[{"source":"a\\\"b","cell_type":"code"}],"metadata":{"language_info":{"name":"python"}}}`
	cells, sizes, err := parseNotebook(t.Context(), iotest.OneByteReader(strings.NewReader(input)), nil)
	if err != nil || len(cells) != 1 || cells[0].Source != `a\"b` {
		t.Fatalf("streamed cells: %v, %v", cells, err)
	}
	_, without, err := parseNotebook(t.Context(), strings.NewReader(`{"cells":[{"source":"a\\\"b","cell_type":"code"}]}`), nil)
	if err != nil || sizes[1]-without[1] != int64(len(`,"language":"python"`)) {
		t.Fatalf("metadata cost: %v, %v, %v", sizes, without, err)
	}
	if _, _, err := parseNotebook(t.Context(), strings.NewReader(input+"x"), nil); err == nil {
		t.Fatal("accepted trailing garbage")
	}
	if _, _, err := parseNotebook(t.Context(), strings.NewReader(`{"cells":[],"extra":[`+strings.Repeat("0,", 1000000)+"0]}"), nil); !errors.Is(err, notebookLimit) {
		t.Fatalf("structural bound: %v", err)
	}
}
