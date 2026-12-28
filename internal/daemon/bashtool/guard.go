package bashtool

import (
	_ "embed"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

//go:embed rm-guard.sh
var rmGuard string

//go:embed find-guard.sh
var findGuard string

const protectedPath = `Only this rm was refused, and none of its paths were removed: it named the home folder, a folder that holds it, or a system folder directly inside /. Don't remove that another way. If you meant another path, such as when a variable was empty, check what the path comes out as, and name the one you meant in full in an rm of its own. Otherwise tell the user what you were trying to do.`
const homeSweep = `Only this rm was refused, and none of its paths were removed: it named everything or nearly everything in the home folder, or every folder directly inside it. A file or folder that you or the user made and that you meant to remove can still go: name it by its full path in an rm of its own. Don't clear out the folder that holds these paths another way: tell the user what you were trying to do.`
const parseRefusal = `Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. This requires explicit approval. A command that deletes nothing can be sent again in plain syntax that bash and zsh both read, and that is not a workaround. A command that deletes anything, by rm or any other means, needs the user: do not send that part again.`
const controlRefusal = `<tool_use_error>InputValidationError: [
  {
    "code": "custom",
    "path": [
      "command"
    ],
    "message": "command contains control characters that would be hidden in the approval dialog"
  }
]</tool_use_error>`

// The private snapshot directory and its lease give the shim the same
// lifetime as the shell, including background jobs. Bash -p ignores
// imported functions, BASH_ENV and inherited shell options.
func installGuard(dir, home string) error {
	if strings.Contains(dir, ":") {
		return errors.New("cannot install rm guard in a PATH entry containing a colon")
	}
	script := "#!/bin/bash -p\nhome=" + quote(filepath.Clean(home)) + "\nprotected=" + quote(protectedPath) + "\nsweep=" + quote(homeSweep) + "\n" + rmGuard
	return writeGuard(filepath.Join(dir, "rm"), script)
}

func writeGuard(path, script string) error {
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		return err
	}
	return os.Chmod(path, 0700)
}

func usableSnapshot(path string) bool {
	if _, err := os.Stat(path); err != nil {
		return false
	}
	info, err := os.Lstat(filepath.Join(filepath.Dir(path), "rm"))
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm() == 0700
}

func commandRefusal(s string) string {
	for _, r := range s {
		if r < 32 && r != '\t' && r != '\n' || r == 127 {
			return controlRefusal
		}
	}
	// Check substitutions even inside double quotes. Literal single-quoted
	// strings and escaped characters cannot start a substitution.
	quoted, position := false, true
	var pending []heredoc
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
			if i < len(s) && s[i] != '\n' {
				position = false
			}
			continue
		case '\'':
			if !quoted {
				i = skipQuoted(s, i, i > 0 && s[i-1] == '$') - 1
			}
		case '"':
			quoted = !quoted
		case '#':
			if !quoted && (i == 0 || strings.ContainsRune(" \t\n;", rune(s[i-1]))) {
				end := strings.IndexByte(s[i:], '\n')
				if end < 0 {
					return ""
				}
				i += end - 1
				continue
			}
		case '<':
			if !quoted && strings.HasPrefix(s[i:], "<<<") {
				i += 2
			} else if !quoted && strings.HasPrefix(s[i:], "<<") {
				doc, end := readHeredoc(s, i)
				if doc.word != "" {
					pending = append(pending, doc)
				}
				i = end - 1
			}
		case '\n':
			if !quoted {
				for _, doc := range pending {
					i = skipHeredocBody(s, i+1, doc.word, doc.dash)
				}
				pending = nil
				position = true
				continue
			}
		case ' ', '\t':
			continue
		case ';', '|', '&':
			if !quoted {
				position = true
				continue
			}
		case '$', '(':
			substitution := strings.HasPrefix(s[i:], "$(")
			arithmetic := !quoted && position && strings.HasPrefix(s[i:], "((")
			if substitution || arithmetic {
				if substitution {
					i++
				}
				end, ok := checkedParens(s, i)
				if !ok {
					return parseRefusal
				}
				i = end - 1
			} else if !quoted && s[i] == '(' {
				position = true
				continue
			}
		}
		position = false
	}
	return ""
}
