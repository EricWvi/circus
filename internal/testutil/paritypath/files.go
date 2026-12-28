package paritypath

import (
	"path/filepath"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

// Files replays the worker's per-reader cache in both native parity suites.
// Read and Edit return the next visibility directly. A Write supplies all bytes.
type Files map[fileKey]record

type fileKey struct{ reader, path string }
type record struct {
	digest     string
	visibility pb.FileVisibility
}

func (f Files) Reset(reader string) {
	for key, file := range f {
		if key.reader == reader {
			file.visibility = pb.FileVisibility_FILE_VISIBILITY_UNSPECIFIED
			f[key] = file
		}
	}
}

func (f Files) Get(reader, path string) (*string, pb.FileVisibility) {
	file, ok := f[fileKey{reader, filepath.Clean(path)}]
	if !ok {
		return nil, pb.FileVisibility_FILE_VISIBILITY_UNSPECIFIED
	}
	return &file.digest, file.visibility
}

func (f Files) Save(reader, path string, result *pb.DeviceResult) {
	if result.GetOutput().GetIsError() {
		return
	}
	var next record
	switch d := result.Detail.(type) {
	case *pb.DeviceResult_Read:
		next = record{d.Read.Sha256, d.Read.Visibility}
	case *pb.DeviceResult_Write:
		next = record{d.Write.Sha256, pb.FileVisibility_FILE_VISIBILITY_FULL}
	case *pb.DeviceResult_Edit:
		next = record{d.Edit.Sha256, d.Edit.Visibility}
	}
	path = filepath.Clean(path)
	if len(next.digest) == 64 && len(path) <= 4096 {
		f[fileKey{reader, path}] = next
	}
}
