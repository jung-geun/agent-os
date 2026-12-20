//go:build darwin || linux

package main

import (
	"os"
	"syscall"
	"unsafe"
)

func safeMode(_ string, fi os.FileInfo) bool {
	s, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(s.Uid) == os.Getuid() && fi.Mode().Perm()&0077 == 0
}
func openPrivate(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
func terminal(f *os.File) bool {
	var size [4]uint16
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), syscall.TIOCGWINSZ, uintptr(unsafe.Pointer(&size)))
	return e == 0
}
