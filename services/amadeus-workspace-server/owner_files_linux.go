package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"path/filepath"
	"time"

	"golang.org/x/crypto/ssh"
)

// Forward only one bounded, signed request per connection. The desktop verifies
// the grant directly with the relay before returning any bytes.
func listenOwnerFiles(ctx context.Context, c ssh.Conn, dir string) (net.Listener, error) {
	listener, err := net.Listen("unix", filepath.Join(dir, "owner-files.sock"))
	if err != nil {
		return nil, err
	}
	go func() {
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			go func(local net.Conn) {
				defer local.Close()
				local.SetDeadline(time.Now().Add(14 * time.Second))
				line, err := bufio.NewReaderSize(local, 32768).ReadSlice('\n')
				if err != nil || ctx.Err() != nil {
					return
				}
				ch, requests, err := c.OpenChannel("amadeus-owner-files", line)
				if err != nil {
					return
				}
				defer ch.Close()
				go ssh.DiscardRequests(requests)
				timer := time.AfterFunc(12*time.Second, func() { ch.Close() })
				defer timer.Stop()
				_, _ = io.Copy(local, io.LimitReader(ch, 2<<20))
			}(client)
		}
	}()
	return listener, nil
}
