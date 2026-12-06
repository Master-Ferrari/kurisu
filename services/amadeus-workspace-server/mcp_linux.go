package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"regexp"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

var mcpServerNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// serveMcp accepts a single line containing the MCP server name on mcp.sock,
// opens an "amadeus-mcp" SSH channel to the desktop client, replies with "ok\n"
// or "err:<reason>\n", and then bridges raw JSON-RPC lines bidirectionally.
func serveMcp(ctx context.Context, transport ssh.Conn, local net.Conn) {
	defer local.Close()
	_ = local.SetReadDeadline(time.Now().Add(5 * time.Second))
	reader := bufio.NewReader(local)
	rawLine, err := reader.ReadString('\n')
	if err != nil {
		return
	}
	name := strings.TrimSpace(rawLine)
	if !mcpServerNameRe.MatchString(name) || name == "amadeus" || name == "pc" {
		_, _ = io.WriteString(local, "err:invalid mcp name\n")
		return
	}
	_ = local.SetReadDeadline(time.Time{})

	ch, requests, err := transport.OpenChannel("amadeus-mcp", []byte(name))
	if err != nil {
		reason := "mcp channel failed"
		var rejection *ssh.OpenChannelError
		if errors.As(err, &rejection) {
			if rejection.Reason == ssh.UnknownChannelType {
				reason = "desktop client does not support local MCP"
			} else if msg := strings.TrimSpace(strings.ReplaceAll(rejection.Message, "\n", " ")); msg != "" {
				reason = msg
			}
		}
		_, _ = io.WriteString(local, "err:"+reason+"\n")
		return
	}
	defer ch.Close()
	go ssh.DiscardRequests(requests)

	if _, err := io.WriteString(local, "ok\n"); err != nil {
		return
	}

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = local.Close()
			_ = ch.Close()
		case <-done:
		}
	}()

	go func() {
		_, _ = io.Copy(ch, reader)
		_ = ch.CloseWrite()
	}()
	_, _ = io.Copy(local, ch)
}
