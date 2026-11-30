//go:build !windows

package main

func loadLegacyDeviceKey(_ string) string {
	return ""
}
