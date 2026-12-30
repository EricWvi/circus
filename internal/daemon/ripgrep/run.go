// Package ripgrep lists and searches files under a working directory.
package ripgrep

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os/exec"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/daemon/gitexec"
)

var ErrUnavailable = errors.New("ripgrep unavailable")

type InvalidPattern struct{ Message string }

func (e *InvalidPattern) Error() string { return e.Message }

// Engine shares short-lived listings across concurrent searches.
type Engine struct {
	StateDir string

	mu    sync.Mutex
	cache []listing
}

// run consumes NUL-delimited paths or JSON lines. Returning false stops the
// entire group. Join the process and both pipe copies before returning.
func run(ctx context.Context, path, root string, files bool, args []string, visit func([]byte) (bool, error)) (bool, error) {
	child, cancel := context.WithCancel(ctx)
	flags := []string{"--no-config", "--no-require-git", "--hidden", "--glob", "!.git/", "--no-messages"}
	flags = append(flags, args...)
	cmd := exec.CommandContext(child, path, append(flags, "--", ".")...)
	cmd.Dir = root
	var stderr gitexec.Output
	reader, writer := io.Pipe()
	cmd.Stdout, cmd.Stderr = writer, &stderr
	done := make(chan struct{})
	var err error
	go func() {
		defer close(done)
		defer writer.Close()
		err = gitexec.Run(cmd)
	}()
	// Also join the process and pipe copies if visit panics or stops early.
	defer func() {
		cancel()
		reader.Close()
		<-done
	}()

	delimiter := byte('\n')
	if files {
		delimiter = 0
	}
	records := bufio.NewReader(reader)
	var record bytes.Buffer
	var output, skipped, discard bool
	for {
		part, readErr := records.ReadSlice(delimiter)
		if ctx.Err() != nil {
			return true, ctx.Err()
		}
		if readErr == io.EOF {
			if !discard && (record.Len() != 0 || len(part) != 0) {
				return false, io.ErrUnexpectedEOF
			}
			break
		}
		if readErr != nil && readErr != bufio.ErrBufferFull {
			return false, readErr
		}
		output = true
		// ReadSlice returns fragments of long records. Drain an oversized
		// record through its delimiter without retaining further fragments.
		if discard || record.Len()+len(part) > maxRecordBytes {
			skipped = true
			discard = readErr == bufio.ErrBufferFull
			record.Reset()
			continue
		}
		if readErr == bufio.ErrBufferFull {
			record.Write(part)
			continue
		}
		if record.Len() != 0 {
			record.Write(part)
			part = record.Bytes()
			record.Reset()
		}
		more, parseErr := visit(part[:len(part)-1])
		if parseErr != nil {
			return false, parseErr
		}
		if !more {
			return true, nil
		}
	}
	<-done
	switch {
	case ctx.Err() != nil:
		return true, ctx.Err()
	case err == nil:
		return skipped, nil
	case cmd.Process == nil:
		return false, ErrUnavailable
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		switch exit.ExitCode() {
		case 1: // No matches.
			return skipped, nil
		case 2:
			// Compilation fails before even the JSON summary. Traversal
			// errors alone do not count as hitting a search limit.
			if !files && !output && stderr.Buffer.Len() != 0 {
				return false, &InvalidPattern{strings.TrimSpace(stderr.Buffer.String())}
			}
			return skipped, nil
		}
	}
	return false, err
}

const maxRecordBytes = 8 << 20

func relative(name string) string {
	name = strings.TrimPrefix(name, "./")
	if len(name) > 4096 || !utf8.ValidString(name) {
		return ""
	}
	return name
}
