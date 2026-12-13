package prompts

import "fmt"

// ApprovalRetry tells the model the user approved a call once, so it
// retries it. display is the call as the approval showed it.
func ApprovalRetry(tool, display string) string {
	return fmt.Sprintf("The user approved this %s call once: %s\nRetry it now.", tool, display)
}

// ApprovalRetryOnDevice is ApprovalRetry for a call the approval bound to
// a device.
func ApprovalRetryOnDevice(tool, device, display string) string {
	return fmt.Sprintf("The user approved this %s call on device %q once: %s\nRetry it now.", tool, device, display)
}
