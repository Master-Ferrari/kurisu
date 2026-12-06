package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"io"
	"net"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

func newTestSSHLink(t *testing.T, onChannel func(ssh.NewChannel)) (ssh.Conn, func()) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	srvCfg := &ssh.ServerConfig{NoClientAuth: true}
	srvCfg.AddHostKey(signer)
	cliCfg := &ssh.ClientConfig{HostKeyCallback: ssh.InsecureIgnoreHostKey()}

	srvDone := make(chan *ssh.ServerConn, 1)
	go func() {
		c1, err := ln.Accept()
		if err != nil {
			srvDone <- nil
			return
		}
		sc, chans, reqs, err := ssh.NewServerConn(c1, srvCfg)
		if err != nil {
			_ = c1.Close()
			srvDone <- nil
			return
		}
		go ssh.DiscardRequests(reqs)
		go func() {
			for ch := range chans {
				_ = ch.Reject(ssh.UnknownChannelType, "unused")
			}
		}()
		srvDone <- sc
	}()

	c2, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	cc, chans, reqs, err := ssh.NewClientConn(c2, "test", cliCfg)
	if err != nil {
		t.Fatal(err)
	}
	go ssh.DiscardRequests(reqs)
	go func() {
		for ch := range chans {
			onChannel(ch)
		}
	}()
	sc := <-srvDone
	if sc == nil {
		t.Fatal("server ssh handshake failed")
	}
	return sc, func() {
		_ = sc.Close()
		_ = cc.Close()
	}
}

func TestServeMcpValidationAndBridge(t *testing.T) {
	srvConn, cleanup := newTestSSHLink(t, func(newCh ssh.NewChannel) {
		if newCh.ChannelType() != "amadeus-mcp" {
			_ = newCh.Reject(ssh.UnknownChannelType, "bad type")
			return
		}
		name := string(newCh.ExtraData())
		if name == "disabled" {
			_ = newCh.Reject(ssh.Prohibited, "server disabled")
			return
		}
		ch, reqs, err := newCh.Accept()
		if err != nil {
			return
		}
		go ssh.DiscardRequests(reqs)
		go func() {
			defer ch.Close()
			scanner := bufio.NewScanner(ch)
			for scanner.Scan() {
				_, _ = io.WriteString(ch, "echo:"+name+":"+scanner.Text()+"\n")
			}
		}()
	})
	defer cleanup()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. Reserved name rejected before touching SSH
	a, b := net.Pipe()
	go serveMcp(ctx, srvConn, a)
	_, _ = io.WriteString(b, "pc\n")
	line, _ := bufio.NewReader(b).ReadString('\n')
	_ = b.Close()
	if !strings.HasPrefix(line, "err:invalid") {
		t.Fatalf("expected invalid name error, got %q", line)
	}

	// 2. Rejected channel forwards rejection message
	a, b = net.Pipe()
	go serveMcp(ctx, srvConn, a)
	_, _ = io.WriteString(b, "disabled\n")
	line, _ = bufio.NewReader(b).ReadString('\n')
	_ = b.Close()
	if strings.TrimSpace(line) != "err:server disabled" {
		t.Fatalf("expected err:server disabled, got %q", line)
	}

	// 3. Valid MCP channel returns ok\n and bridges lines bidirectionally
	a, b = net.Pipe()
	go serveMcp(ctx, srvConn, a)
	_, _ = io.WriteString(b, "blender\n")
	br := bufio.NewReader(b)
	line, err := br.ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "ok" {
		t.Fatalf("expected ok, got %q (err=%v)", line, err)
	}
	_, _ = io.WriteString(b, "{\"jsonrpc\":\"2.0\",\"id\":1}\n")
	reply, err := br.ReadString('\n')
	_ = b.Close()
	if err != nil || strings.TrimSpace(reply) != `echo:blender:{"jsonrpc":"2.0","id":1}` {
		t.Fatalf("unexpected bridged reply: %q (err=%v)", reply, err)
	}
}
