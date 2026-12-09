package webapi

import (
	"testing"

	"github.com/EricWvi/circus/internal/memoryfmt"
)

func TestMemoryImportFingerprint(t *testing.T) {
	const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	digest, files := memoryImportFingerprint(nil)
	if digest != emptyHash || len(files) != 0 {
		t.Fatalf("empty fingerprint = %q, %v", digest, files)
	}
	digest, files = memoryImportFingerprint([]memoryfmt.File{
		{Name: "A.md", Content: []byte("A\r\n")},
		{Name: "topic.md"},
	})
	if digest != "3f22b4d1f2d4924b8305e5c2eccbad843cf5a6132e80c69fa1b8ad47d3c6cfaf" {
		t.Fatalf("fingerprint = %q", digest)
	}
	if len(files) != 2 || files[0].GetName() != "A.md" || files[0].GetSizeBytes() != 3 ||
		files[0].GetSha256() != "26ffd5886253906a36a7ea0f6e26056fc36472626cb4894bcb100a34dc69d1db" ||
		files[1].GetName() != "topic.md" || files[1].GetSizeBytes() != 0 || files[1].GetSha256() != emptyHash {
		t.Fatalf("fingerprinted files = %v", files)
	}
}
