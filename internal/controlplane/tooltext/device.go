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

func WorkspaceFailure(code pb.WorkspaceError, detail string) string {
	message := Workspace(code)
	if detail != "" {
		message += fmt.Sprintf(" The device reported %q.", detail)
	}
	return message
}

func Workspace(code pb.WorkspaceError) string {
	switch code {
	case pb.WorkspaceError_WORKSPACE_ERROR_INVALID_REQUEST:
		return "The workspace request is invalid."
	case pb.WorkspaceError_WORKSPACE_ERROR_HOME_UNKNOWN:
		return "The device's home directory is unknown."
	case pb.WorkspaceError_WORKSPACE_ERROR_UNSUPPORTED_OS:
		return "The device's operating system is unsupported."
	case pb.WorkspaceError_WORKSPACE_ERROR_PATH_CONFLICT:
		return "Part of the workspace path is not a directory."
	case pb.WorkspaceError_WORKSPACE_ERROR_NOT_EMPTY:
		return "The workspace directory is not empty and is not a usable repository."
	case pb.WorkspaceError_WORKSPACE_ERROR_REMOTE_MISMATCH:
		return "The repository has a different remote."
	case pb.WorkspaceError_WORKSPACE_ERROR_GIT_UNAVAILABLE:
		return "Git is unavailable on the device."
	case pb.WorkspaceError_WORKSPACE_ERROR_CLONE_FAILED:
		return "Git could not clone the repository."
	case pb.WorkspaceError_WORKSPACE_ERROR_NO_SPACE:
		return "The device ran out of disk space or quota."
	case pb.WorkspaceError_WORKSPACE_ERROR_PERMISSION_DENIED:
		return "The device denied access to the workspace."
	case pb.WorkspaceError_WORKSPACE_ERROR_TIMEOUT:
		return "Workspace preparation timed out."
	case pb.WorkspaceError_WORKSPACE_ERROR_BUSY:
		return "The device is busy preparing another workspace."
	case pb.WorkspaceError_WORKSPACE_ERROR_CANCELLED:
		return "Workspace preparation was canceled."
	case pb.WorkspaceError_WORKSPACE_ERROR_IO:
		return "A Git or file operation failed on the device."
	case pb.WorkspaceError_WORKSPACE_ERROR_REFUSED:
		return "The device refused the workspace request."
	case pb.WorkspaceError_WORKSPACE_ERROR_WORKTREE_EXISTS:
		return "The branch, worktree directory or Git worktree registration already exists."
	case pb.WorkspaceError_WORKSPACE_ERROR_BASE_NOT_FOUND:
		return "Git could not find the requested base revision."
	case pb.WorkspaceError_WORKSPACE_ERROR_SETUP_FAILED:
		return "The setup script failed."
	case pb.WorkspaceError_WORKSPACE_ERROR_DEVICE_REVOKED:
		return "The device's access was revoked."
	case pb.WorkspaceError_WORKSPACE_ERROR_INTERRUPTED:
		return "Workspace preparation was interrupted."
	default:
		return "The device could not prepare the workspace."
	}
}
