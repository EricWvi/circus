//go:build !darwin

package machineid

import "os"

func rawBootID() string {
	b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return string(b)
}
