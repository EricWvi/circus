package preview

import (
	"bytes"
	"testing"
)

func TestPreviewReadLimit(t *testing.T) {
	for _, tc := range []struct {
		name, header string
		size, want   int
	}{
		{"empty", "", 0, 0},
		{"text", "hello", MaxImageBytes + 1, MaxTextBytes},
		{"oversized raster", "GIF89a", MaxImageBytes + 1, 12},
		{"oversized SVG", "<svg>", MaxSVGBytes + 1, MaxTextBytes},
		{"SVG", "<svg>", MaxSVGBytes, MaxSVGBytes},
		{"raster", "RIFF0000WEBP", MaxImageBytes, MaxImageBytes},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := bytes.Repeat([]byte{'a'}, tc.want+1)
			copy(data, tc.header)
			r := bytes.NewReader(data)
			got, err := Read(r, int64(tc.size))
			if err != nil || !bytes.Equal(got, data[:tc.want]) || r.Len() != 1 {
				t.Fatalf("read %d, returned %d, want %d, error %v", len(data)-r.Len(), len(got), tc.want, err)
			}
		})
	}
}
