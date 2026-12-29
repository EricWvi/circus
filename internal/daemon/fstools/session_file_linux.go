package fstools

import (
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

// O_PATH pins the inode without opening a substituted FIFO or device for
// I/O. Reopen that same inode for reading only after checking its type.
func openSessionFile(root *os.Root, name string, before os.FileInfo) (*os.File, error) {
	pin, err := root.OpenFile(name, unix.O_PATH, 0)
	if err != nil {
		return nil, err
	}
	defer pin.Close()
	info, err := pin.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !os.SameFile(before, info) {
		return nil, errRawChanged
	}
	return os.OpenFile("/proc/self/fd/"+strconv.Itoa(int(pin.Fd())), os.O_RDONLY|unix.O_NONBLOCK, 0)
}
