package codextunnel

import (
	"os"
	"testing"

	"github.com/EricWvi/circus/internal/execguard"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 3 && os.Args[1] == "internal" && os.Args[2] == "exec-guard" {
		os.Exit(execguard.Run(os.Args[3:], os.Stderr))
	}
	os.Exit(m.Run())
}
