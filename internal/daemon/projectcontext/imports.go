package projectcontext

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/textutil"
	"github.com/EricWvi/circus/internal/wire"
)

const (
	contextLimit = 256 << 10
	maxPathBytes = 4096
	// Four import hops allow five files including the top-level CLAUDE.md.
	maxImportHops = 4
)

type contextFiles struct {
	ctx         context.Context
	home, cwd   string
	seen        map[string]bool
	files       []*circusv1.ProjectContextResult_ContextFile
	remaining   int
	stopped     bool
	memoryIndex bool
}

func collectContextFiles(ctx context.Context, home, cwd string, memoryIndex bool) []*circusv1.ProjectContextResult_ContextFile {
	realCwd, _ := filepath.EvalSymlinks(cwd)
	c := contextFiles{ctx: ctx, home: home, cwd: realCwd, seen: make(map[string]bool), remaining: contextLimit, memoryIndex: memoryIndex}
	if home != "" {
		c.file(filepath.Join(home, ".claude", "CLAUDE.md"), "", circusv1.ProjectContextResult_ContextFile_SCOPE_USER, 0)
	}
	if !forbiddenPath(cwd) {
		c.file(filepath.Join(cwd, "CLAUDE.md"), "", circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT, 0)
	}
	return c.files
}

func (c *contextFiles) file(path, parent string, scope circusv1.ProjectContextResult_ContextFile_Scope, hops int) {
	if c.stopped || c.ctx.Err() != nil || forbiddenPath(path) {
		return
	}
	top := parent == ""
	entry := &circusv1.ProjectContextResult_ContextFile{Path: path, ImportedBy: parent, Scope: scope}
	maxFiles := wire.MaxProjectContextFiles
	if c.memoryIndex {
		// Reserve one node in the device replay acknowledgment.
		maxFiles--
	}
	atFileLimit := len(c.files) >= maxFiles
	recordError := func(err error) {
		if top && !errors.Is(err, os.ErrNotExist) && c.ctx.Err() == nil {
			if atFileLimit {
				c.truncate()
			} else {
				entry.Error = err.Error()
				c.files = append(c.files, entry)
			}
		}
	}

	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		recordError(err)
		return
	}
	if forbiddenPath(real) || c.seen[real] {
		return
	}
	if !top && (!textImport(path) || !textImport(real)) {
		return
	}
	// Project files, the top CLAUDE.md included, stay inside the real cwd:
	// a committed symlink must not pull in a file from elsewhere on the
	// device.
	root := ""
	if scope == circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT {
		if !within(c.cwd, real) {
			return
		}
		root = c.cwd
	}
	entry.Path = real
	remaining := c.remaining
	if atFileLimit {
		remaining = 0
	}
	raw, overflow, err := readContextPrefix(c.ctx, real, root, remaining)
	if err != nil {
		recordError(err)
		return
	}
	c.seen[real] = true
	if atFileLimit || remaining == 0 && overflow {
		c.truncate()
		return
	}
	raw = strings.TrimPrefix(raw, textutil.UTF8BOM)
	memory := scanMemory(c.ctx, raw, c.remaining, hops < maxImportHops)
	if c.ctx.Err() != nil {
		return
	}
	c.files = append(c.files, entry)
	content := memory.content.String()
	if overflow || len(content) > c.remaining {
		end := min(len(content), c.remaining)
		if end > 0 && end < len(content) && content[end-1] == '\r' && content[end] == '\n' {
			end--
		}
		entry.Content = strings.Clone(content[:strings.LastIndexAny(content[:end], "\r\n")+1])
		c.truncate()
		return
	}
	entry.Content = content
	c.remaining -= len(content)
	for _, name := range memory.imports {
		if c.stopped || c.ctx.Err() != nil {
			break
		}
		if resolved := c.importPath(real, name); resolved != "" {
			c.file(resolved, real, scope, hops+1)
		}
	}
}

func (c *contextFiles) truncate() {
	c.stopped = true
	c.files[len(c.files)-1].Truncated = true
}

func forbiddenPath(path string) bool {
	// Check filesystem-root components, including the root itself.
	root := filepath.VolumeName(path) + string(os.PathSeparator)
	written, _, _ := strings.Cut(strings.TrimLeft(filepath.ToSlash(path[len(filepath.VolumeName(path)):]), "/"), "/")
	for _, name := range []string{"proc", "sys", "dev"} {
		if written == name || within(filepath.Join(root, name), path) {
			return true
		}
	}
	return false
}

func within(dir, path string) bool {
	if dir == "" {
		return false
	}
	rel, err := filepath.Rel(dir, path)
	return err == nil && filepath.IsLocal(rel)
}

func (c *contextFiles) importPath(parent, name string) string {
	switch {
	case filepath.IsAbs(name):
		return name
	case strings.HasPrefix(name, "~/"):
		if c.home != "" {
			return filepath.Join(c.home, name[2:])
		}
		return ""
	default:
		return filepath.Join(filepath.Dir(parent), name)
	}
}

func textImport(path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	// Node's extname reports no extension for a bare dotfile.
	if ext == "" || ext == strings.ToLower(filepath.Base(path)) {
		return true
	}
	// Claude Code's memory loader accepts extensionless paths and this
	// allowlist from the CLI bundle.
	switch ext {
	case ".md", ".txt", ".text", ".json", ".yaml", ".yml", ".toml",
		".xml", ".csv", ".html", ".htm", ".css", ".scss", ".sass", ".less",
		".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
		".py", ".pyi", ".pyw", ".rb", ".erb", ".rake", ".go", ".rs",
		".java", ".kt", ".kts", ".scala", ".c", ".cpp", ".cc", ".cxx",
		".h", ".hpp", ".hxx", ".cs", ".swift", ".sh", ".bash", ".zsh", ".fish",
		".ps1", ".bat", ".cmd", ".env", ".ini", ".cfg", ".conf", ".config",
		".properties", ".sql", ".graphql", ".gql", ".proto", ".vue",
		".svelte", ".astro", ".ejs", ".hbs", ".pug", ".jade", ".php",
		".pl", ".pm", ".lua", ".r", ".dart", ".ex", ".exs", ".erl", ".hrl",
		".clj", ".cljs", ".cljc", ".edn", ".hs", ".lhs", ".elm", ".ml", ".mli",
		".f", ".f90", ".f95", ".for", ".cmake", ".make", ".makefile",
		".gradle", ".sbt", ".rst", ".adoc", ".asciidoc", ".org", ".tex",
		".latex", ".lock", ".log", ".diff", ".patch":
		return true
	default:
		return false
	}
}

// readContextPrefix bounds raw input as well as decoded output. The extra
// token-sized window permits a path on the boundary without scanning a long
// line or looking for a closing delimiter anywhere else on disk.
func readContextPrefix(ctx context.Context, path, root string, remaining int) (string, bool, error) {
	f, err := openContextFile(path, root)
	if err != nil {
		return "", false, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", false, err
	}
	if !info.Mode().IsRegular() {
		return "", false, fmt.Errorf("cannot read %s: expected a regular file", path)
	}
	if remaining == 0 {
		return "", info.Size() != 0, nil
	}
	limit := remaining + maxPathBytes
	data := make([]byte, 0, min(int64(limit), info.Size()))
	var chunk [8192]byte
	for len(data) < limit {
		if err := ctx.Err(); err != nil {
			return "", false, err
		}
		n, err := f.Read(chunk[:min(len(chunk), limit-len(data))])
		data = append(data, chunk[:n]...)
		if err == io.EOF {
			return textutil.NodeUTF8(data), false, nil
		}
		if err != nil {
			return "", false, err
		}
	}
	// A full buffer may end at EOF. Check the open file's size without
	// reading past the raw input bound.
	info, err = f.Stat()
	if err != nil {
		return "", false, err
	}
	return textutil.NodeUTF8(data), info.Size() > int64(limit), nil
}
