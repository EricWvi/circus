//go:build !linux && !darwin

package codextunnel

import (
	"context"
	"errors"
	"os/exec"
)

func launchExecutor(context.Context, *exec.Cmd) (executor, error) {
	return executor{}, errors.New("no Codex executor for this platform")
}
