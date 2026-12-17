package library

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/EricWvi/circus/internal/daemon/projectcontext"
)

func installSetupScript(ctx context.Context, cwd, script string) (string, error) {
	top := projectcontext.RepositoryRoot(ctx, cwd)
	if top == "" {
		return "", ctx.Err()
	}
	root, err := prepareWorkspaceRoot(top, true)
	if err != nil {
		return "", err
	}
	defer root.Close()
	const name = "worktree-setup.sh"
	if script == "" {
		err = root.Remove(name)
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		return "", err
	}
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'" }
	wrapper := "#!/bin/bash\nexport CIRCUS_PROJECT_DIR=" + quote(top) + "\nexport CIRCUS_WORKTREE=\"$PWD\"\nexec /bin/bash -c " + quote(script) + "\n"
	if err := atomicRecord(root, ".", name, []byte(wrapper)); err != nil {
		return "", err
	}
	return filepath.Join(top, ".circus", name), nil
}
