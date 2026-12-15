package prompts

import "fmt"

func approvalAction(tool string) string {
	switch tool {
	case "commandExecution":
		return "command"
	case "fileChange":
		return "file change (apply_patch)"
	case "permissions":
		return "permission request"
	default:
		return tool + " call"
	}
}

// ApprovalRetry tells the model the user approved a call once, so it
// retries it. display is the call as the approval showed it.
func ApprovalRetry(tool, display string) string {
	return fmt.Sprintf("The user approved this %s once: %s\nRetry it now.", approvalAction(tool), display)
}

// ApprovalRetryOnDevice is ApprovalRetry for a call the approval bound to
// a device.
func ApprovalRetryOnDevice(tool, device, display string) string {
	return fmt.Sprintf("The user approved this %s on device %q once: %s\nRetry it now.", approvalAction(tool), device, display)
}
