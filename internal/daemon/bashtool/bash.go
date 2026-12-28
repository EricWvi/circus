package bashtool

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	"github.com/EricWvi/circus/internal/daemon/toolcontext"
	"github.com/EricWvi/circus/internal/textutil"
	"google.golang.org/protobuf/proto"
)

// Bash executes native-compatible bash calls without retaining session cwd.
type Bash struct {
	jobs      *jobs.Manager
	snapshots *snapshotStore
	outputs   *outputStore
	groups    groupTracker
	effects   *effects
}

// NewBash constructs private, lazy stores without touching startup files.
func NewBash(manager *jobs.Manager, options Options) *Bash {
	fx := &effects{}
	return &Bash{jobs: manager, effects: fx,
		snapshots: &snapshotStore{options: snapshotConfig(options), effects: fx},
		outputs:   &outputStore{options: outputConfig(options), effects: fx}}
}

// Warm explicitly starts background environment collection at daemon startup.
// Construction and DefaultTools never start it. Failed warm-up is shared with
// its waiting calls; a later independent call can retry.
func (b *Bash) Warm() {
	b.groups.mu.Lock()
	defer b.groups.mu.Unlock()
	if b.groups.closed {
		return
	}
	e := b.snapshots
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.warmDone != nil {
		return
	}
	e.warmDone = make(chan struct{})
	warmCtx, cancel := context.WithCancel(context.Background())
	e.warmCancel = cancel
	go func() {
		defer close(e.warmDone)
		defer cancel()
		_, _, lease, err := e.load(warmCtx)
		if err == nil {
			lease.release()
		}
	}()
}

// Name returns the device call tool name.
func (*Bash) Name() string { return "bash" }

func result(body string, failed bool, detail *circusv1.BashResult) *circusv1.DeviceResult {
	return &circusv1.DeviceResult{
		Output: &circusv1.ToolOutput{IsError: failed, Content: []*circusv1.ContentBlock{{Block: &circusv1.ContentBlock_Text{Text: textutil.NodeUTF8([]byte(body))}}}},
		Detail: &circusv1.DeviceResult_Bash{Bash: detail},
	}
}

func component(s string) string {
	if s == "" {
		return "_"
	}
	if s != "." && s != ".." && strings.IndexFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
	}) < 0 {
		return s
	}
	return base64.RawURLEncoding.EncodeToString([]byte(s))
}

// CommandShell is the shell used to run Bash tool commands.
const CommandShell = "/bin/bash"

func command(request *circusv1.BashRequest, snapshot, cwdFile string, env []string) *exec.Cmd {
	wrapper := "source " + quote(snapshot) + " 2>/dev/null || true && shopt -u extglob 2>/dev/null || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && export PATH=" + quote(filepath.Dir(snapshot)) + ":\"$PATH\" && shopt -s checkhash && eval " + quote(request.Command) + " < /dev/null && pwd -P >| " + quote(cwdFile)
	cmd := exec.Command(CommandShell, "-c", wrapper)
	cmd.Dir, cmd.Env = request.Cwd, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd
}

// Run executes a foreground command or registers an independent background job.
func (b *Bash) Run(ctx context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	req := call.GetBash()
	if req == nil {
		return nil, errors.New("bash request is required")
	}
	// Inferred: the daemon requires cwd, although native always supplies one.
	if req.Cwd == "" {
		return nil, errors.New("cwd is required")
	}
	if !filepath.IsAbs(req.Cwd) {
		return nil, errors.New("cwd must be absolute")
	}
	// Work on a copy: a deleted session cwd falls back to the initial directory.
	req = proto.Clone(req).(*circusv1.BashRequest)
	original := req.Cwd
	if _, err := os.Stat(req.Cwd); os.IsNotExist(err) {
		req.Cwd = startFolder(req)
	}
	if info, err := os.Stat(req.Cwd); err != nil {
		return nil, err
	} else if !info.IsDir() {
		return nil, errors.New("cwd is not a directory")
	}
	if !filepath.IsAbs(req.Cwd) {
		return nil, errors.New("start folder must be absolute")
	}
	if original != req.Cwd {
		return result(fmt.Sprintf(`Working directory "%s" no longer exists, so this command was not run. Shell cwd recovered to "%s": re-issue the command if it still makes sense there.`, original, req.Cwd), true, &circusv1.BashResult{Cwd: req.Cwd}), nil
	}
	if blocked := commandRefusal(req.Command); blocked != "" {
		return result(blocked, true, &circusv1.BashResult{Cwd: req.Cwd}), nil
	}
	started := time.Now()
	duration := time.Duration(0)
	if deadline, ok := ctx.Deadline(); ok {
		duration = deadline.Sub(started)
	}
	snapshot, env, lease, err := b.snapshots.load(ctx)
	if err == nil && ctx.Err() != nil {
		lease.release()
		err = ctx.Err()
	}
	if err != nil {
		detail := &circusv1.BashResult{Cwd: req.Cwd, ExitCode: 143}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			detail.TimedOut = true
			return result("Exit code 143\nCommand timed out after "+timeoutText(duration), true, detail), nil
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			detail.Interrupted = true
			return result("Command was interrupted", true, detail), nil
		}
		return nil, err
	}
	defer lease.release()
	// The dispatcher arms its command budget only after environment collection.
	commandStart := time.Now()
	budget := toolcontext.StartTimeout(ctx)
	if budget > 0 {
		duration = budget
	} else if deadline, ok := ctx.Deadline(); ok {
		duration = time.Until(deadline)
	}
	capped := budget > 0 && time.Duration(call.TimeoutMs)*time.Millisecond > budget
	var cwdFile *os.File
	err = b.effects.attempt("cwd-open", func() error { var err error; cwdFile, err = os.CreateTemp(filepath.Dir(snapshot), "cwd-"); return err })
	if err != nil {
		return nil, err
	}
	cwdPath := cwdFile.Name()
	_ = cwdFile.Close()
	if req.RunInBackground {
		return b.background(call, req, snapshot, cwdPath, env, lease)
	}
	out, err := b.outputs.outputFile(call.SessionId, "tool-results", component(call.CallId)+"-*.txt")
	if err != nil {
		_ = os.Remove(cwdPath)
		return nil, err
	}
	c, err := b.startCapture(command(req, snapshot, cwdPath, env), out, cwdPath, lease)
	if err != nil {
		return nil, err
	}
	defer c.abandonForeground()
	toolcontext.SetOutput(ctx, func() *circusv1.CallOutput { return liveOutput(call.CallId, out) })
	waited := c.waited
	var outcome processOutcome
	tick := time.NewTicker(outputPollInterval)
	defer tick.Stop()
	capMessage := ""
waitForeground:
	for {
		select {
		case <-tick.C:
			capMessage = b.outputs.outputStopMessage(out)
			if capMessage == "" {
				continue
			}
			outcome = c.terminate(true)
			break waitForeground
		case outcome = <-waited:
			break waitForeground
		case <-ctx.Done():
			toolcontext.SetOutput(ctx, nil)
			select {
			case outcome = <-waited:
			default:
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					if b.jobs == nil {
						return nil, errors.New("background job manager is unavailable")
					}
					// Keep ownership until the first progress check. A completed
					// failure follows the ordinary foreground error path. A
					// success still gets a job and a completion notification.
					finished := false
					if remaining := 2*time.Second - time.Since(commandStart); remaining > 0 && budget > 0 {
						progress := time.NewTimer(remaining)
						defer progress.Stop()
					waitProgress:
						for {
							select {
							case <-tick.C:
								if capMessage = b.outputs.outputStopMessage(out); capMessage != "" {
									outcome = c.terminate(true)
									break waitForeground
								}
							case outcome = <-waited:
								if outcome.signal != 0 || exitFailed(req.Command, outcome.code) {
									break waitForeground
								}
								// Hand the real Wait result to the background owner.
								c.waited <- outcome
								finished = true
								break waitProgress
							case <-progress.C:
								break waitProgress
							}
						}
					}
					detail := &circusv1.BashResult{Cwd: req.Cwd}
					body, formatErr := b.outputs.formatResult(out, detail, false)
					if formatErr != nil {
						return nil, formatErr
					}
					body = textutil.TrimJS(body)
					// Inferred: promotion starts a fresh remaining background lifetime,
					// default 30 minutes, capped at two hours (independent of foreground timeout).
					var stat os.FileInfo
					statErr := b.effects.attempt("promotion-stat", func() error { var err error; stat, err = out.Stat(); return err })
					if statErr != nil {
						return nil, statErr
					}
					lifetime := defaultBackground(req)
					info, startErr := b.adopt(call, req, c, lifetime)
					if startErr != nil {
						return nil, startErr
					}
					detail.JobId, detail.OutputPath = info.ID, info.OutputPath
					message := promotionMessage(duration, lifetime, info.ID, info.OutputPath, stat.Size() == 0, capped)
					if finished {
						message = backgroundMessage(info)
					}
					if strings.HasPrefix(strings.TrimSpace(req.Command), "cd ") {
						message = appendLine(message, "Session cwd remains "+req.Cwd+"; directory changes made by the backgrounded command do not apply to subsequent commands.")
					}
					return result(appendLine(body, message), false, detail), nil
				}
				outcome = c.terminate(false)
				outcome.code, outcome.err = 143, ctx.Err()
			}
			break waitForeground
		}
	}
	toolcontext.SetOutput(ctx, nil)
	outcome, leftovers, finishErr := c.finishShell(outcome, capMessage, false)
	if finishErr != nil {
		return nil, finishErr
	}
	timedOut, interrupted := errors.Is(outcome.err, context.DeadlineExceeded), errors.Is(outcome.err, context.Canceled)
	if outcome.signal != 0 && !outcome.terminationRequested && !timedOut && !interrupted {
		outcome.code = signalStatus(outcome.signal)
	}
	detail := &circusv1.BashResult{ExitCode: int32(outcome.code), Cwd: req.Cwd, TimedOut: timedOut, Interrupted: interrupted}
	failed := outcome.code != 0
	if !timedOut && !interrupted && !outcome.terminationRequested {
		failed = exitFailed(req.Command, outcome.code)
	}
	body, err := b.outputs.formatResult(out, detail, failed && !outcome.terminationRequested)
	if err != nil {
		return nil, err
	}
	trailer := ""
	switch {
	case timedOut:
		body = appendLine("Command timed out after "+timeoutText(duration), body)
	case interrupted:
		// Inferred: cancellation preserves collected output and appends this line.
		trailer = "Command was interrupted"
	case outcome.code == 0:
		if cwd, err := os.ReadFile(cwdPath); err == nil && len(cwd) > 0 {
			next := strings.TrimSuffix(textutil.NodeUTF8(cwd), "\n")
			if allowedCwd(next, req) {
				detail.Cwd = next
			} else {
				detail.Cwd = startFolder(req)
				trailer = "Shell cwd was reset to " + detail.Cwd
			}
		}
	}
	if failed && !interrupted {
		body = appendLine(fmt.Sprintf("Exit code %d", outcome.code), body)
	}
	// Surrounding whitespace is trimmed after the status lines are added, so
	// output keeps its leading blank lines after "Exit code N" but not alone.
	body = appendLine(textutil.TrimJS(body), trailer)
	if failed && !outcome.terminationRequested {
		// Native clips the failure before sanitizing a cut through
		// a NUL-delimited stream. The saved output retains its raw bytes.
		body = textutil.TrimJSRight(strings.ReplaceAll(truncateFailure(body), "\x00", " "))
	}
	if body == "" {
		body = "(Bash completed with no output)"
	}
	if detail.OutputTruncated {
		c.disposition = retainOutput
	}
	if leftovers {
		if err := c.track(c.disposition); err != nil {
			return nil, err
		}
		c.releaseShell()
	} else {
		if err := c.release(ownerForeground, c.disposition); err != nil {
			return nil, err
		}
	}
	return result(body, failed, detail), nil
}

// Native keeps the first and last 5000 UTF-16 units only if doing so
// removes more than 1024 units. The status line counts toward this budget.
func truncateFailure(body string) string {
	return textutil.ClipMiddle(body, 11024, 5000, 5000)
}

// inlineOutputLimit is the largest raw output, in bytes, returned inline.
const inlineOutputLimit = 30000

// previewUnits is the preview length in UTF-16 code units.
const previewUnits = 2000

func (s *outputStore) formatResult(out *os.File, detail *circusv1.BashResult, failed bool) (string, error) {
	// Read a bounded prefix even if descendants are still writing the file.
	raw := make([]byte, inlineOutputLimit+1)
	var n int
	err := s.effects.attempt("format-read", func() error { var err error; n, err = out.ReadAt(raw, 0); return err })
	if err != nil && err != io.EOF {
		return "", err
	}
	raw = raw[:n]
	var stat os.FileInfo
	err = s.effects.attempt("format-stat", func() error { var err error; stat, err = out.Stat(); return err })
	if err != nil {
		return "", err
	}
	source := textutil.NodeUTF8(raw[:min(len(raw), inlineOutputLimit)])
	if failed {
		return source, nil
	}
	source = strings.ReplaceAll(source, "\x00", " ")
	if len(raw) <= inlineOutputLimit && stat.Size() <= inlineOutputLimit {
		return source, nil
	}
	preview, more := outputPreview(textutil.TrimJSRight(textutil.StripLeadingBlankLines(source)))
	if more {
		preview += "\n..."
	}
	detail.OutputTruncated, detail.OutputPath = true, out.Name()
	return fmt.Sprintf("<persisted-output>\nOutput too large (%s). Full output saved to: %s\n\nPreview (first 2KB):\n%s\n</persisted-output>", textutil.FormatSize(stat.Size()), out.Name(), preview), nil
}

// outputPreview returns text up to previewUnits UTF-16 code units, without
// splitting a surrogate pair, and whether text continues beyond it. When the
// last LF inside that limit lies beyond its first half, the preview ends just
// before that LF instead.
func outputPreview(text string) (string, bool) {
	units, end, newline, newlineUnits := 0, len(text), -1, 0
	for i, r := range text {
		width := 1
		if r > 0xffff {
			width = 2
		}
		if units+width > previewUnits {
			end = i
			break
		}
		if r == '\n' {
			newline, newlineUnits = i, units
		}
		units += width
	}
	if end == len(text) {
		return text, false
	}
	if newline >= 0 && newlineUnits > previewUnits/2 {
		end = newline
	}
	return text[:end], true
}

func appendLine(body, line string) string {
	if body == "" {
		return line
	}
	if line == "" {
		return body
	}
	return body + "\n" + line
}

func timeoutText(d time.Duration) string {
	d = d.Round(time.Millisecond)
	if d < time.Second {
		return fmt.Sprintf("%dms", d.Milliseconds())
	}
	// Native drops fractional seconds once a whole second has elapsed.
	var parts []string
	for _, unit := range []struct {
		size   time.Duration
		suffix string
	}{{time.Hour, "h"}, {time.Minute, "m"}, {time.Second, "s"}} {
		if n := d / unit.size; n > 0 {
			parts = append(parts, fmt.Sprintf("%d%s", n, unit.suffix))
			d %= unit.size
		}
	}
	return strings.Join(parts, " ")
}

func startFolder(req *circusv1.BashRequest) string {
	if len(req.WorkingDirs) > 0 {
		return req.WorkingDirs[0]
	}
	return req.Cwd
}

func allowedCwd(cwd string, req *circusv1.BashRequest) bool {
	dirs := req.WorkingDirs
	if len(dirs) == 0 {
		dirs = []string{req.Cwd}
	}
	for _, dir := range dirs {
		if resolved, err := filepath.EvalSymlinks(dir); err == nil {
			dir = resolved
		}
		rel, err := filepath.Rel(dir, cwd)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func (b *Bash) adopt(call *circusv1.DeviceCall, req *circusv1.BashRequest, c *capture, lifetime time.Duration) (jobs.Info, error) {
	var info jobs.Info
	err := b.effects.attempt("register-job", func() error {
		var err error
		info, err = b.jobs.Start(call.SessionId, call.CallId, req.Command, func(string) (jobs.Job, string, error) {
			job, err := c.background(lifetime)
			b.effects.pause("job-launched")
			return job, c.out.Name(), err
		})
		return err
	})
	if err != nil {
		c.reject()
	}
	return info, err
}

func (b *Bash) background(call *circusv1.DeviceCall, req *circusv1.BashRequest, snapshot, cwdPath string, env []string, lease *snapshotLease) (*circusv1.DeviceResult, error) {
	if b.jobs == nil {
		_ = os.Remove(cwdPath)
		return nil, errors.New("background job manager is unavailable")
	}
	var c *capture
	var info jobs.Info
	err := b.effects.attempt("register-job", func() error {
		var err error
		info, err = b.jobs.Start(call.SessionId, call.CallId, req.Command, func(id string) (jobs.Job, string, error) {
			out, err := b.outputs.outputFile(call.SessionId, "tasks", id+"-*.output")
			if err != nil {
				return nil, "", err
			}
			c, err = b.startCapture(command(req, snapshot, cwdPath, env), out, cwdPath, lease)
			if err != nil {
				return nil, "", err
			}
			lifetime := defaultBackground(req)
			if call.TimeoutMs != 0 {
				lifetime = backgroundLifetime(time.Duration(call.TimeoutMs) * time.Millisecond)
			}
			job, err := c.background(lifetime)
			b.effects.pause("job-launched")
			return job, out.Name(), err
		})
		return err
	})
	if err != nil {
		if c != nil {
			c.reject()
		}
		_ = os.Remove(cwdPath)
		return nil, err
	}
	return result(backgroundMessage(info), false, &circusv1.BashResult{Cwd: req.Cwd, JobId: info.ID, OutputPath: info.OutputPath}), nil
}

func backgroundMessage(info jobs.Info) string {
	return fmt.Sprintf("Command running in background with ID: %s. Output is being written to: %s. You will be notified when it completes. To check interim output, use Read on that file path.", info.ID, info.OutputPath)
}

func promotionMessage(duration, lifetime time.Duration, id, path string, empty, capped bool) string {
	seconds := max(1, int(duration.Round(time.Second)/time.Second))
	reason := fmt.Sprintf("Command did not complete within its %ds timeout and was moved to the background (ID: %s).", seconds, id)
	if capped {
		reason = fmt.Sprintf("Command was moved to the background (ID: %s) after running for %ds, the maximum for a foreground command.", id, seconds)
	}
	body := reason + fmt.Sprintf(" Output is being written to: %s. You will be notified when it completes. If it is still running after %s in the background, it will be stopped and you will be notified. It is running now: do not start a second copy while it runs.", path, timeoutText(lifetime))
	if empty {
		body += " No output had been read from it when it was moved. A program that buffers its output, or a pipe into one such as tail, can keep the output file empty until the command finishes."
	}
	return body + " To check interim output, use Read on that file path."
}

func defaultBackground(req *circusv1.BashRequest) time.Duration {
	return backgroundLifetime(max(time.Duration(req.DefaultBackgroundTimeoutMs)*time.Millisecond, 30*time.Minute))
}

func backgroundLifetime(requested time.Duration) time.Duration {
	if requested <= 0 {
		return 30 * time.Minute
	}
	if requested > 2*time.Hour {
		return 2 * time.Hour
	}
	return requested
}

// PreparationBudget bounds both collector attempts and their termination grace.
func (b *Bash) PreparationBudget() time.Duration {
	// Inferred: allow two bounded attempts, their two-second cleanup grace each,
	// and one second for snapshot file I/O. Default total: 25 seconds.
	return 2*b.snapshots.collectorTimeout() + 5*time.Second
}
