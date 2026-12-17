package tooltext

import (
	"fmt"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func FileFailure(path string, code pb.RawFileResult_Failure_Code) string {
	switch code {
	case pb.RawFileResult_Failure_CODE_INVALID:
		return fmt.Sprintf("The request for %q is invalid or the path is not an allowed destination.", path)
	case pb.RawFileResult_Failure_CODE_NOT_FOUND:
		return fmt.Sprintf("The device could not find %q, its parent, the session root or a symlink target.", path)
	case pb.RawFileResult_Failure_CODE_NOT_REGULAR:
		return fmt.Sprintf("The path %q does not resolve to the required regular file or directory.", path)
	case pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT:
		return fmt.Sprintf("The path %q resolves outside the session root.", path)
	case pb.RawFileResult_Failure_CODE_TOO_LARGE:
		return fmt.Sprintf("The file %q exceeds the 256 KiB size limit.", path)
	case pb.RawFileResult_Failure_CODE_NOT_UTF8:
		return fmt.Sprintf("The file %q contains invalid UTF-8.", path)
	case pb.RawFileResult_Failure_CODE_PERMISSION_DENIED:
		return fmt.Sprintf("The device denied permission to access %q.", path)
	case pb.RawFileResult_Failure_CODE_IO:
		return fmt.Sprintf("The device encountered an I/O error while accessing %q.", path)
	default:
		return fmt.Sprintf("The device could not complete the file operation for %q.", path)
	}
}
