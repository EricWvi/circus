package machineid

import "syscall"

func rawBootID() string {
	v, _ := syscall.Sysctl("kern.bootsessionuuid")
	return v
}
