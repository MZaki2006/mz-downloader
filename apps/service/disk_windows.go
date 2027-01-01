//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

const (
	fsctlSetSparse = 0x000900C4
)

var (
	procGetDiskFreeSpaceExW = kernel32.NewProc("GetDiskFreeSpaceExW")
	procDeviceIoControl     = kernel32.NewProc("DeviceIoControl")
)

type fileSetSparseBuffer struct {
	SetSparse byte
}

// getFreeDiskSpace returns the free bytes available to the current user on the volume containing dirPath.
func getFreeDiskSpace(dirPath string) (uint64, error) {
	target := dirPath
	if target == "" {
		target = "."
	}
	if abs, err := filepath.Abs(target); err == nil {
		target = abs
	}
	// Walk up until an existing directory is found (in case DestinationDir hasn't been created yet)
	probe := target
	for {
		if st, err := os.Stat(probe); err == nil && st.IsDir() {
			break
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			break
		}
		probe = parent
	}
	ptr, err := syscall.UTF16PtrFromString(probe)
	if err != nil {
		return 0, err
	}
	var freeBytesAvail uint64
	var totalBytes uint64
	var totalFreeBytes uint64
	r1, _, callErr := procGetDiskFreeSpaceExW.Call(
		uintptr(unsafe.Pointer(ptr)),
		uintptr(unsafe.Pointer(&freeBytesAvail)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFreeBytes)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("GetDiskFreeSpaceExW(%s): %w", probe, callErr)
	}
	return freeBytesAvail, nil
}

// setFileSparse sets or clears the NTFS sparse file attribute via FSCTL_SET_SPARSE.
// On NTFS/ReFS this works without admin privileges and prevents Windows from synchronously
// zero-filling gigabytes of disk space when writing at high offsets (e.g. 28 GB) in a large file.
func setFileSparse(f *os.File, enable bool) error {
	if f == nil {
		return fmt.Errorf("nil file")
	}
	buf := fileSetSparseBuffer{SetSparse: 0}
	if enable {
		buf.SetSparse = 1
	}
	var bytesReturned uint32
	r1, _, callErr := procDeviceIoControl.Call(
		f.Fd(),
		uintptr(fsctlSetSparse),
		uintptr(unsafe.Pointer(&buf)),
		uintptr(unsafe.Sizeof(buf)),
		0,
		0,
		uintptr(unsafe.Pointer(&bytesReturned)),
		0,
	)
	if r1 == 0 {
		return fmt.Errorf("FSCTL_SET_SPARSE(%v): %w", enable, callErr)
	}
	return nil
}

// prepareSparsePartFile creates partPath as an NTFS sparse file sized to totalBytes without zero-filling.
// Returns (true, nil) if sparse preallocation succeeded; returns (false, nil) on filesystems without sparse support
// (e.g. FAT32/exFAT) without truncating, so the caller can fall back safely without freezing the disk.
func prepareSparsePartFile(partPath string, totalBytes int64) (bool, error) {
	f, err := os.OpenFile(partPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		return false, err
	}
	defer f.Close()

	if err := setFileSparse(f, true); err != nil {
		// Filesystem does not support sparse files; do NOT truncate to totalBytes (would trigger VDL zero-fill)
		return false, nil
	}
	if totalBytes > 0 {
		if err := f.Truncate(totalBytes); err != nil {
			return false, err
		}
	}
	return true, nil
}

// clearSparseAttribute clears the sparse flag on a completed file so it behaves as a normal file on disk.
func clearSparseAttribute(filePath string) {
	f, err := os.OpenFile(filePath, os.O_RDWR, 0o644)
	if err != nil {
		return
	}
	_ = setFileSparse(f, false)
	_ = f.Close()
}
