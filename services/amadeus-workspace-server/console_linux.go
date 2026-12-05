package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"time"

	"golang.org/x/crypto/ssh"
)

// The API supplies a target selector and bounded input/resize frames. Output after
// the desktop's one-line consent result is an uninterpreted terminal byte stream.
func serveConsole(ctx context.Context, transport ssh.Conn, local net.Conn) {
	defer local.Close()
	local.SetReadDeadline(time.Now().Add(5 * time.Second))
	input := bufio.NewReader(local)
	selector, err := input.ReadByte()
	if err != nil || (selector != 'p' && selector != 'h') {
		return
	}
	target := "project"
	if selector == 'h' {
		target = "home"
	}
	local.SetDeadline(time.Now().Add(time.Hour))
	var permit [64]byte
	if _, err := io.ReadFull(input, permit[:]); err != nil {
		return
	}
	if _, err := hex.DecodeString(string(permit[:])); err != nil {
		return
	}
	ch, requests, err := transport.OpenChannel("amadeus-console-v2", []byte(target+":"+string(permit[:])))
	if err != nil {
		status := "disconnected"
		var rejection *ssh.OpenChannelError
		if errors.As(err, &rejection) {
			switch rejection.Reason {
			case ssh.UnknownChannelType:
				status = "unsupported"
			case ssh.ResourceShortage:
				status = "busy"
			case ssh.Prohibited:
				status = "denied"
			}
		}
		io.WriteString(local, status+"\n")
		return
	}
	defer ch.Close()
	go ssh.DiscardRequests(requests)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			local.Close()
			ch.Close()
		case <-done:
		}
	}()
	go func() {
		io.Copy(local, ch)
		local.Close()
	}()
	var header [5]byte
	for {
		if _, err := io.ReadFull(input, header[:]); err != nil {
			return
		}
		length := binary.BigEndian.Uint32(header[1:])
		switch header[0] {
		case 'I':
			if length == 0 || length > 65536 {
				return
			}
			if _, err := io.CopyN(ch, input, int64(length)); err != nil {
				return
			}
		case 'R':
			if length != 8 {
				return
			}
			var size [8]byte
			if _, err := io.ReadFull(input, size[:]); err != nil {
				return
			}
			if _, err := ch.SendRequest("window-change", false, size[:]); err != nil {
				return
			}
		default:
			return
		}
	}
}
