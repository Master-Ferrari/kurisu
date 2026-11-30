//go:build !windows && !darwin

package main

import "errors"

func openPathInFileManager(_ string) error {
	return errors.New("открытие проводника не поддерживается на этой ОС")
}
