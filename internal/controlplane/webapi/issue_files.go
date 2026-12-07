package webapi

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

type issueCallerCheck func(context.Context, store.Ops) (store.Session, error)

func cleanIssuePath(p, os string) bool {
	if p == "" || len(p) > store.MaxPathBytes || !utf8.ValidString(p) || strings.ContainsRune(p, 0) {
		return false
	}
	if !isWindows(os) {
		return isAbsolutePath(p, os) && path.Clean(p) == p
	}
	p = strings.ReplaceAll(p, "/", `\`)
	if !isAbsolutePath(p, os) || windowsDevicePath(p) {
		return false
	}
	normalized := strings.ReplaceAll(p, `\`, "/")
	rest, unc := strings.CutPrefix(normalized, "//")
	if unc {
		return path.Clean(rest) == rest
	}
	return path.Clean(normalized[2:]) == normalized[2:]
}

// Clean the trusted root with the device's path syntax, independent of the
// control plane's own OS. Windows volumes sit outside the path being cleaned.
func relativeIssuePath(root, target, os string) string {
	if isWindows(os) {
		// Resolve device paths component-wise. The daemon verifies this again
		// with the target filesystem's resolved paths.
		root = strings.ToLower(strings.ReplaceAll(root, `\`, "/"))
		target = strings.ToLower(strings.ReplaceAll(target, `\`, "/"))
	}
	relative, ok := strings.CutPrefix(target, strings.TrimSuffix(root, "/")+"/")
	if !ok {
		return ""
	}
	return relative
}

func (s IssueLink) issueFile(ctx context.Context, check issueCallerCheck, target string, content *string) (*pb.RawFileResult, error) {
	var caller store.Session
	var root string
	err := s.Store.ReadTx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		caller, err = check(ctx, tx)
		if err != nil {
			return err
		}
		device, err := tx.GetIdentity(ctx, store.KindDevice, caller.DefaultDeviceID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return issueDeviceUnavailable
			}
			return err
		}
		if caller.ParentSessionID != "" {
			root = caller.AgentInfo.Path
		} else {
			root = caller.StartDirectory
			if root == "" {
				root, err = sessions.DefaultStartDirectory(ctx, tx, caller)
				if err != nil {
					return err
				}
			}
		}
		// A root is used as given, never cleaned: "link/.." means the parent of
		// the link's target, so lexical cleaning could widen the confinement.
		if !cleanIssuePath(root, device.OS) {
			return fmt.Errorf("%w: file arguments are unavailable in this session because its start directory %q is not an absolute, lexically clean path (it has . or .. components, say); pass the text inline instead", store.ErrInvalid, root)
		}
		if !cleanIssuePath(target, device.OS) {
			return fmt.Errorf("%w: file path must be an absolute, lexically clean UTF-8 device path of at most 4096 bytes without NUL", store.ErrInvalid)
		}
		relative := relativeIssuePath(root, target, device.OS)
		if relative == "" {
			return fmt.Errorf("%w: file path must be strictly inside the session's start directory or worktree", store.ErrInvalid)
		}
		if content != nil && relative == ".circus/.gitignore" {
			return fmt.Errorf("%w: .circus/.gitignore is reserved and cannot be written", store.ErrInvalid)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if s.Files == nil {
		return nil, issueDeviceUnavailable
	}
	req := &pb.RawFileRequest{Path: target, AllowedRoot: root, MaxBytes: store.MaxIssueBodyBytes,
		Op: &pb.RawFileRequest_Read_{Read: &pb.RawFileRequest_Read{}}}
	if content != nil {
		req.Op = &pb.RawFileRequest_Write_{Write: &pb.RawFileRequest_Write{Content: []byte(*content)}}
	}
	result, err := s.Files.RawFile(ctx, caller.UserID, caller.DefaultDeviceID, req)
	switch {
	case err == nil:
	case errors.Is(err, wire.ErrBusy):
		return nil, issueRejection{pb.IssueReply_Rejected_CODE_UNAVAILABLE, "device busy, retry"}
	case errors.Is(err, wire.ErrTooLarge):
		return nil, issueRejection{pb.IssueReply_Rejected_CODE_LIMIT, "file content is too large for the link"}
	case errors.Is(err, gateway.ErrDeviceOffline), errors.Is(err, gateway.ErrNoRoute),
		errors.Is(err, gateway.ErrQueryLinkClosed), errors.Is(err, wire.ErrClosed),
		errors.Is(err, wire.ErrClosing), errors.Is(err, context.DeadlineExceeded):
		return nil, issueDeviceUnavailable
	default:
		if s.Logger != nil && ctx.Err() == nil {
			s.Logger.WarnContext(ctx, "issue file request failed", "error", err)
		}
		return nil, issueRejection{pb.IssueReply_Rejected_CODE_UNAVAILABLE, "device file request unavailable; retry"}
	}
	if failure := result.GetFailure(); failure != nil {
		return nil, fmt.Errorf("%w: file %q failed the %s rule: %s", store.ErrInvalid, target,
			fileFailureRule(failure.Code), clipAgentText(failure.Message, 1024))
	}
	return result, nil
}

var issueDeviceUnavailable = issueRejection{pb.IssueReply_Rejected_CODE_DEVICE_UNAVAILABLE,
	"the session's default device is offline, disconnected, or did not answer; reconnect the device and retry"}

func fileFailureRule(code pb.RawFileResult_Failure_Code) string {
	switch code {
	case pb.RawFileResult_Failure_CODE_INVALID:
		return "valid request and allowed destination"
	case pb.RawFileResult_Failure_CODE_NOT_FOUND:
		return "existing root, target, parent or symlink referent"
	case pb.RawFileResult_Failure_CODE_NOT_REGULAR:
		return "regular file and directory type"
	case pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT:
		return "path confinement inside the session root"
	case pb.RawFileResult_Failure_CODE_TOO_LARGE:
		return "256 KiB file size limit"
	case pb.RawFileResult_Failure_CODE_NOT_UTF8:
		return "valid UTF-8 content"
	case pb.RawFileResult_Failure_CODE_PERMISSION_DENIED:
		return "filesystem permission"
	case pb.RawFileResult_Failure_CODE_IO:
		return "filesystem I/O"
	default:
		return "device file operation"
	}
}

func (s IssueLink) readIssueFile(ctx context.Context, check issueCallerCheck, target string) (string, error) {
	result, err := s.issueFile(ctx, check, target, nil)
	if err != nil {
		return "", err
	}
	content, ok := result.GetOutcome().(*pb.RawFileResult_Content)
	if !ok {
		return "", fmt.Errorf("%w: device did not return file content", store.ErrInvalid)
	}
	body := string(content.Content)
	return body, store.CheckIssueBody(body, false)
}

func (s IssueLink) writeIssueFile(ctx context.Context, check issueCallerCheck, target, content string) (*pb.IssueReply_Written, error) {
	if len(content) > store.MaxIssueBodyBytes {
		return nil, fmt.Errorf("%w: rendered Markdown exceeds the 256 KiB output limit", store.ErrInvalid)
	}
	result, err := s.issueFile(ctx, check, target, &content)
	if err != nil {
		return nil, err
	}
	w := result.GetWritten()
	if w == nil || int(w.ByteCount) != len(content) {
		return nil, fmt.Errorf("%w: device returned an invalid file write byte count", store.ErrInvalid)
	}
	return &pb.IssueReply_Written{Path: target, ByteCount: w.ByteCount}, nil
}

func issueCommentsMarkdown(comments *pb.IssueReply_CommentsResult) string {
	var out strings.Builder
	out.WriteString("## Comments\n")
	for _, c := range comments.Comments {
		fmt.Fprintf(&out, "\n### Comment %s by %s\n\n%s\n", c.Id, c.AuthorSessionName, c.Body)
	}
	return out.String()
}
