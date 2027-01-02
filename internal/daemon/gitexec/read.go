package gitexec

import (
	"context"
	"os"
	"os/exec"

	"github.com/EricWvi/circus/internal/gitenv"
)

// ReadCommand isolates a local read from the daemon's own checkout.
// Set the output streams and use Run to manage the whole process group.
func ReadCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	flags := []string{"--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
		"-c", "log.showSignature=false", "-c", "submodule.recurse=false", "-c", "core.untrackedCache=false"}
	cmd := exec.CommandContext(ctx, "git", append(flags, args...)...)
	cmd.Dir = dir
	cmd.Env = append(gitenv.WithoutRepository(os.Environ()), "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0",
		"GCM_INTERACTIVE=never", "GIT_PAGER=cat", "GIT_ALLOW_PROTOCOL=", "GIT_NO_LAZY_FETCH=1")
	return cmd
}
