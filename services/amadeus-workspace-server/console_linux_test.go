package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type testConsoleChannel struct {
	net.Conn
	resizes chan []byte
}

func (c testConsoleChannel) CloseWrite() error     { return c.Close() }
func (c testConsoleChannel) Stderr() io.ReadWriter { return c }
func (c testConsoleChannel) SendRequest(name string, _ bool, payload []byte) (bool, error) {
	if name == "window-change" {
		c.resizes <- append([]byte(nil), payload...)
	}
	return true, nil
}

type testConsoleTransport struct {
	ssh.Conn
	channel  testConsoleChannel
	requests chan *ssh.Request
	opened   chan string
}

func (c testConsoleTransport) OpenChannel(name string, target []byte) (ssh.Channel, <-chan *ssh.Request, error) {
	c.opened <- name + "/" + string(target)
	return c.channel, c.requests, nil
}

func TestConsoleProxy(t *testing.T) {
	local, api := net.Pipe()
	ch, desktop := net.Pipe()
	defer desktop.Close()
	resizes := make(chan []byte, 1)
	requests := make(chan *ssh.Request)
	defer close(requests)
	opened := make(chan string, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		serveConsole(ctx, testConsoleTransport{nil, testConsoleChannel{ch, resizes}, requests, opened}, local)
	}()
	api.SetDeadline(time.Now().Add(4 * time.Second))
	desktop.SetDeadline(time.Now().Add(4 * time.Second))
	permit := strings.Repeat("a", 64)
	api.Write([]byte("h" + permit))
	if name := <-opened; name != "amadeus-console-v2/home:"+permit {
		t.Fatal(name)
	}
	go io.WriteString(desktop, "ready\n")
	if line, err := bufio.NewReader(api).ReadString('\n'); err != nil || line != "ready\n" {
		t.Fatal(line, err)
	}
	go api.Write([]byte{'I', 0, 0, 0, 2, 'a', 'b'})
	b := make([]byte, 2)
	if _, err := io.ReadFull(desktop, b); err != nil || string(b) != "ab" {
		t.Fatal(string(b), err)
	}
	api.Write([]byte{'R', 0, 0, 0, 8, 0, 0, 0, 80, 0, 0, 0, 24})
	select {
	case b := <-resizes:
		if len(b) != 8 || b[3] != 80 || b[7] != 24 {
			t.Fatal(b)
		}
	case <-ctx.Done():
		t.Fatal("resize timed out")
	}
	api.Close()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("orphaned channel")
	}
	if _, err := desktop.Read(b); err != io.EOF {
		t.Fatal(err)
	}
}
