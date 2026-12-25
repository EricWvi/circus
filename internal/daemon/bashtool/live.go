package bashtool

import (
	"os"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
)

// Read the same descriptor as formatResult. ReadAt leaves the shared
// stdout/stderr offset alone even if the command writes during the read.
func liveOutput(id string, out *os.File) *pb.CallOutput {
	const limit = 8 << 10
	info, err := out.Stat()
	if err != nil || info.Size() == 0 {
		return nil
	}
	size := info.Size()
	raw := make([]byte, min(size, limit))
	if _, err := out.ReadAt(raw, size-int64(len(raw))); err != nil {
		return nil
	}
	if size > limit {
		// A cut can split at most one rune. Decode any further malformed
		// bytes normally, even when the whole tail is continuation bytes.
		for i := 0; i < utf8.UTFMax-1 && !utf8.RuneStart(raw[0]); i++ {
			raw = raw[1:]
		}
	}
	text := textutil.NodeUTF8(raw)
	// Decoding malformed bytes can expand them into replacement characters.
	expanded := len(text) > limit
	if expanded {
		text = text[len(text)-limit:]
		for !utf8.RuneStart(text[0]) {
			text = text[1:]
		}
	}
	return &pb.CallOutput{CallId: id, Output: text, TotalBytes: uint64(size), Truncated: size > limit || expanded}
}
