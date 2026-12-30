//go:build embed_rg

package ripgrep

import _ "embed"

//go:embed .tmp/darwin-arm64/rg
var binary []byte
