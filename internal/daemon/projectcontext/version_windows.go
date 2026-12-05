package projectcontext

import (
	"fmt"

	"golang.org/x/sys/windows"
)

func osVersion() string {
	version := windows.RtlGetVersion()
	return fmt.Sprintf("Windows_NT %d.%d.%d", version.MajorVersion, version.MinorVersion, version.BuildNumber)
}
