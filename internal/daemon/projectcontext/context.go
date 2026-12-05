package projectcontext

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
)

// Tool collects device context for a remote-mode session.
type Tool struct {
	home, shell string
}

// New returns the project context tool. An empty home uses the device user's home.
func New(home, shell string) *Tool {
	return &Tool{home: home, shell: filepath.Base(shell)}
}

// Name returns the device call tool name.
func (*Tool) Name() string { return "project_context" }

// Run returns the environment and expanded memory files for an existing directory.
func (t *Tool) Run(ctx context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cwd := call.GetProjectContext().GetCwd()
	info, err := os.Stat(cwd)
	if !filepath.IsAbs(cwd) || err != nil || !info.IsDir() {
		return &circusv1.DeviceResult{Output: &circusv1.ToolOutput{
			IsError: true,
			Content: []*circusv1.ContentBlock{{Block: &circusv1.ContentBlock_Text{
				Text: fmt.Sprintf("The session's working directory %q is not a directory on this device.", cwd),
			}}},
		}}, nil
	}
	home := t.home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home != "" {
		home, _ = filepath.Abs(home)
	}
	hostname, _ := os.Hostname()
	platform := runtime.GOOS
	if platform == "windows" {
		platform = "win32"
	}
	arch := runtime.GOARCH
	switch arch {
	case "amd64":
		arch = "x64"
	case "386":
		arch = "ia32"
	}
	result := &circusv1.ProjectContextResult{
		Environment: &circusv1.ProjectContextResult_Environment{
			Platform: platform, Arch: arch, OsVersion: osVersion(), Hostname: hostname,
			Shell: t.shell, Home: home,
		},
		Files: collectContextFiles(ctx, home, cwd),
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &circusv1.DeviceResult{
		Output: &circusv1.ToolOutput{},
		Detail: &circusv1.DeviceResult_ProjectContext{ProjectContext: result},
	}, nil
}
