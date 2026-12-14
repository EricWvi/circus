package gitexec

import (
	"bytes"
	"testing"
)

func TestOutputKeepsBoundedPrefix(t *testing.T) {
	var out Output
	chunk := bytes.Repeat([]byte("x"), maxGitOutput-1)
	for range 3 {
		if n, err := out.Write(chunk); n != len(chunk) || err != nil {
			t.Fatalf("write = %d, %v", n, err)
		}
	}
	if !out.Truncated || out.Buffer.Len() != maxGitOutput {
		t.Fatalf("truncated = %v, length = %d", out.Truncated, out.Buffer.Len())
	}
}
