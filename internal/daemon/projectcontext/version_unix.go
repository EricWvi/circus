//go:build unix

package projectcontext

import (
	"runtime"

	"golang.org/x/sys/unix"
)

func osVersion() string {
	var uname unix.Utsname
	if err := unix.Uname(&uname); err != nil {
		return runtime.GOOS
	}
	return unix.ByteSliceToString(uname.Sysname[:]) + " " + unix.ByteSliceToString(uname.Release[:])
}
