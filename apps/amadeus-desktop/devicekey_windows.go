//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

const credTypeGeneric = 1

type winCredential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

var (
	advapi32DLL = syscall.NewLazyDLL("advapi32.dll")
	procCredRd  = advapi32DLL.NewProc("CredReadW")
	procCredFr  = advapi32DLL.NewProc("CredFree")
)

// loadLegacyDeviceKey reads an already-paired 64-char hex device key stored by
// the previous KurisuConnect Windows client in Windows Credential Manager.
func loadLegacyDeviceKey(owner string) string {
	if owner == "" {
		return ""
	}
	target, err := syscall.UTF16PtrFromString("KurisuConnect/device/" + owner)
	if err != nil {
		return ""
	}
	var cred *winCredential
	r1, _, _ := procCredRd.Call(
		uintptr(unsafe.Pointer(target)),
		uintptr(credTypeGeneric),
		0,
		uintptr(unsafe.Pointer(&cred)),
	)
	if r1 == 0 || cred == nil {
		return ""
	}
	defer procCredFr.Call(uintptr(unsafe.Pointer(cred)))

	if cred.CredentialBlobSize != 64 || cred.CredentialBlob == nil {
		return ""
	}
	raw := unsafe.Slice(cred.CredentialBlob, 64)
	candidate := string(raw)
	if !deviceKeyRe.MatchString(candidate) {
		return ""
	}
	return candidate
}
