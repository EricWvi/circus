package daemon

import (
	"github.com/EricWvi/circus/internal/daemon/bashtool"
	"github.com/EricWvi/circus/internal/daemon/fstools"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	"github.com/EricWvi/circus/internal/daemon/ledgersnap"
	"github.com/EricWvi/circus/internal/daemon/projectcontext"
	"github.com/EricWvi/circus/internal/daemon/workspace"
)

// DefaultTools is the single registry for tools available on this device.
// Workspace preparation runs git with the Bash tool's environment.
func DefaultTools(manager *jobs.Manager, options bashtool.Options) []Tool {
	return DefaultToolsWithRead(manager, options, fstools.NewRead())
}

// DefaultToolsWithRead configures the registry's Read tool for a daemon link.
func DefaultToolsWithRead(manager *jobs.Manager, options bashtool.Options, read *fstools.Read) []Tool {
	bash := bashtool.NewBash(manager, options)
	ws := workspace.Options{Jobs: manager, Environment: bash, Home: options.Home}
	snapshots := ledgersnap.New(ledgersnap.Options{Home: options.Home})
	project := projectcontext.New(options.Home, bashtool.CommandShell)
	project.OpenMemorySnapshot = snapshots.OpenMemorySnapshot
	tools := []Tool{read, fstools.NewWrite(), fstools.NewEdit(), bash, bashtool.NewTaskStop(manager),
		project,
		workspace.CheckDirectory{}, workspace.NewPrepare(ws), workspace.NewRemove(ws)}
	for _, tool := range snapshots.Tools() {
		tools = append(tools, tool)
	}
	return tools
}
