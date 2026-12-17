package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

// CheckDirectory resolves an agent's start directory without invoking Git.
type CheckDirectory struct{}

func (CheckDirectory) Name() string { return "check_directory" }
func (CheckDirectory) Run(_ context.Context, call *pb.DeviceCall) (*pb.DeviceResult, error) {
	req := call.GetCheckDirectory()
	path, err := resolveDirectory(req.GetStartDirectory(), req.GetCwd())
	result := &pb.CheckDirectoryResult{Path: path}
	if err != nil {
		result.Error = strings.ToValidUTF8(err.Error(), "\uFFFD")
	}
	return &pb.DeviceResult{Output: &pb.ToolOutput{IsError: err != nil}, Detail: &pb.DeviceResult_CheckDirectory{CheckDirectory: result}}, nil
}

func resolveDirectory(start, cwd string) (string, error) {
	if cwd == "" {
		return "", errors.New("directory is required")
	}
	if !filepath.IsAbs(cwd) {
		if !filepath.IsAbs(start) {
			return "", errors.New("missing absolute start directory")
		}
		// Keep .. until after symlinks have been followed.
		cwd = start + string(filepath.Separator) + cwd
	}
	path, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("not a directory")
	}
	if !utf8.ValidString(path) {
		return "", errors.New("directory path is not valid UTF-8")
	}
	return path, nil
}
