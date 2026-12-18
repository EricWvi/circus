package paritypath

import (
	"bufio"
	"io"
	"os"
	"testing"

	"github.com/EricWvi/circus/internal/textutil"
)

// FullRead models native context tracking for external fixture replays.
// A positive limit must exceed the line count including a trailing empty line.
func FullRead(t testing.TB, path string, offset uint64, limit uint32) bool {
	t.Helper()
	if offset > 1 || limit == 1 {
		return false
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !info.Mode().IsRegular() {
		return false
	}
	if limit == 0 {
		return true
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	return fewerLines(t, file, limit)
}

func fewerLines(t testing.TB, source io.Reader, limit uint32) bool {
	t.Helper()
	reader := bufio.NewReader(source)
	if prefix, _ := reader.Peek(2); textutil.HasUTF16LEBOM(prefix) {
		reader = bufio.NewReader(textutil.NewUTF16LEDecoder(reader))
	}
	for lines := uint32(1); lines < limit; {
		switch _, err := reader.ReadSlice('\n'); err {
		case nil:
			lines++
		case bufio.ErrBufferFull:
			// Continue the same line without retaining its previous fragments.
		case io.EOF:
			return true
		default:
			t.Fatal(err)
		}
	}
	return false
}
