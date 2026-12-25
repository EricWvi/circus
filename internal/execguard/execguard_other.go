//go:build !linux && !darwin

package execguard

import (
	"io"
	"runtime"
)

func run(_ int, _ []string, stderr io.Writer) int {
	return fail(stderr, ExitUsage, "not supported on %s; only Linux and macOS are", runtime.GOOS)
}

func runStdio(_ int, _ []string, stderr io.Writer, _ func(uint32) error) int {
	return fail(stderr, ExitUsage, "stdio supervision requires Linux")
}

func runTerminal(_ int, _ []string, stderr io.Writer, _ func(uint32) error) int {
	return fail(stderr, ExitUsage, "unsupported platform")
}
