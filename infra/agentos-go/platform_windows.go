package main

import (
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

// POSIX FileMode has no useful permission bits on NTFS. Check ownership and the DACL
// on a handle to the same file, not localized icacls output. Unknown ACEs fail closed.
var advapi = syscall.NewLazyDLL("advapi32.dll")
var getSecurityInfo = advapi.NewProc("GetSecurityInfo")
var getAce = advapi.NewProc("GetAce")

type aclHeader struct {
	revision, padding     byte
	size, count, padding2 uint16
}

func safeMode(path string, fi os.FileInfo) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(fi, opened) {
		return false
	}
	user, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return false
	}
	defer user.Close()
	tu, err := user.GetTokenUser()
	if err != nil {
		return false
	}
	me, err := tu.User.Sid.String()
	if err != nil {
		return false
	}
	var owner *syscall.SID
	var acl *aclHeader
	var descriptor syscall.Handle
	// SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
	code, _, _ := getSecurityInfo.Call(f.Fd(), 1, 5, uintptr(unsafe.Pointer(&owner)), 0, uintptr(unsafe.Pointer(&acl)), 0, uintptr(unsafe.Pointer(&descriptor)))
	if code != 0 {
		return false
	}
	defer syscall.LocalFree(descriptor)
	if owner == nil || acl == nil {
		return false
	}
	o, err := owner.String()
	if err != nil || o != me {
		return false
	}
	for i := 0; i < int(acl.count); i++ {
		var ace unsafe.Pointer
		ok, _, _ := getAce.Call(uintptr(unsafe.Pointer(acl)), uintptr(i), uintptr(unsafe.Pointer(&ace)))
		if ok == 0 || ace == nil {
			return false
		}
		switch *(*byte)(ace) {
		case 1:
			continue // ACCESS_DENIED_ACE
		case 0: // ACCESS_ALLOWED_ACE: ACE_HEADER, ACCESS_MASK, then SID
			sid, err := (*syscall.SID)(unsafe.Add(ace, 8)).String()
			if err != nil || (sid != me && sid != "S-1-5-18" && sid != "S-1-5-32-544") {
				return false
			}
		default:
			return false
		}
	}
	runtime.KeepAlive(f)
	return true
}
func openPrivate(path string) (*os.File, error) { return os.Open(path) }
func terminal(*os.File) bool                    { return false }
