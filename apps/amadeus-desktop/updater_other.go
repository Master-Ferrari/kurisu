//go:build !windows && !darwin

package main

import (
	"context"
	"errors"
)

func (a *App) performPlatformSelfUpdate(ctx context.Context, plat string) error {
	return errors.New("автообновление недоступно для этой платформы")
}

func maybeRunApplyUpdate(args []string) bool {
	return false
}

func cleanupStaleUpdateFiles() {}
