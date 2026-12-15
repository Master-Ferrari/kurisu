package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/crypto/ssh"
)

const mounts = "/run/amadeus-workspaces"

var deviceID = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
var shareIDRe = regexp.MustCompile("^(?:folder1|s_[a-f0-9]{8,24})$")
var relayHTTP = &http.Client{Timeout: 4 * time.Second}

func heartbeat(id, token string, ready bool) error {
	data, _ := json.Marshal(map[string]any{"device": id, "ready": ready})
	req, err := http.NewRequest("POST", "http://127.0.0.1:24781/device/workspace-heartbeat", strings.NewReader(string(data)))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := relayHTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return errors.New("device session closed")
	}
	return nil
}
func mounted(dir string) bool {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) > 5 && fields[4] == dir && strings.Contains(line, " - fuse.sshfs ") {
			return true
		}
	}
	return false
}

func serveCommand(ctx context.Context, transport ssh.Conn, local net.Conn) {
	defer local.Close()
	local.SetDeadline(time.Now().Add(135 * time.Second))
	var msg struct {
		Command string `json:"command"`
		Share   string `json:"share"`
	}
	if json.NewDecoder(io.LimitReader(local, 32769)).Decode(&msg) != nil || len(msg.Command) == 0 || len(msg.Command) > 8192 {
		return
	}
	chanType := "amadeus-powershell"
	extra := []byte(msg.Command)
	if msg.Share != "" {
		if !shareIDRe.MatchString(msg.Share) {
			return
		}
		chanType = "amadeus-powershell-v2"
		extra, _ = json.Marshal(struct {
			Share   string `json:"share"`
			Command string `json:"command"`
		}{Share: msg.Share, Command: msg.Command})
	}
	remote, requests, err := transport.OpenChannel(chanType, extra)
	if err != nil {
		return
	}
	defer remote.Close()
	go ssh.DiscardRequests(requests)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			remote.Close()
		case <-time.After(130 * time.Second):
			remote.Close()
		case <-done:
		}
	}()
	io.Copy(local, io.LimitReader(remote, 160*1024))
}

func workspace(ctx context.Context, c *ssh.ServerConn, id, token string, consoleOnly bool) error {
	dir := filepath.Join(mounts, id)
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	defer os.Remove(dir)
	if consoleOnly {
		return serveReady(ctx, c, id, token, dir, nil)
	}
	root := filepath.Join(dir, "project")
	if err := os.Mkdir(root, 0700); err != nil {
		return err
	}
	defer os.Remove(root)
	channel, requests, err := c.OpenChannel("amadeus-sftp", nil)
	if err != nil {
		return err
	}
	defer channel.Close()
	go ssh.DiscardRequests(requests)
	// Use OS pipes so a dead SSH channel cannot hold exec.Cmd.Wait hostage.
	stdin, w, err := os.Pipe()
	if err != nil {
		return err
	}
	defer w.Close()
	defer stdin.Close()
	r, stdout, err := os.Pipe()
	if err != nil {
		return err
	}
	defer r.Close()
	defer stdout.Close()
	cmd := exec.CommandContext(ctx, "/usr/bin/sshfs", "-f", ":/", root, "-o", "slave,direct_io,dir_cache=no,attr_timeout=0,entry_timeout=0,negative_timeout=0,noexec,nosuid,nodev")
	cmd.Stdin = stdin
	cmd.Stdout = stdout
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		return err
	}
	stdin.Close()
	stdout.Close()
	exited := make(chan struct{})
	go func() { cmd.Wait(); close(exited) }()
	go func() { io.Copy(w, channel); w.Close() }()
	go func() { io.Copy(channel, r); channel.CloseWrite() }()
	defer func() {
		channel.Close()
		w.Close()
		cmd.Process.Kill()
		<-exited
		if mounted(root) {
			exec.Command("/usr/bin/fusermount3", "-uz", root).Run()
		}
	}()
	for deadline := time.Now().Add(15 * time.Second); !mounted(root); {
		if time.Now().After(deadline) {
			return errors.New("SSHFS mount timed out")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-exited:
			return errors.New("SSHFS exited")
		case <-time.After(80 * time.Millisecond):
		}
	}
	sock, err := net.Listen("unix", filepath.Join(dir, "powershell.sock"))
	if err != nil {
		return err
	}
	defer sock.Close()
	go func() {
		for {
			local, err := sock.Accept()
			if err != nil {
				return
			}
			go serveCommand(ctx, c, local)
		}
	}()
	return serveReady(ctx, c, id, token, dir, exited)
}

func serveReady(ctx context.Context, c *ssh.ServerConn, id, token, dir string, exited <-chan struct{}) error {
	files, err := listenOwnerFiles(ctx, c, dir)
	if err != nil {
		return err
	}
	defer files.Close()
	consoleSocket, err := net.Listen("unix", filepath.Join(dir, "console.sock"))
	if err != nil {
		return err
	}
	defer consoleSocket.Close()
	go func() {
		for {
			local, err := consoleSocket.Accept()
			if err != nil {
				return
			}
			go serveConsole(ctx, c, local)
		}
	}()
	mcpSocket, err := net.Listen("unix", filepath.Join(dir, "mcp.sock"))
	if err != nil {
		return err
	}
	defer mcpSocket.Close()
	go func() {
		for {
			local, err := mcpSocket.Accept()
			if err != nil {
				return
			}
			go serveMcp(ctx, c, local)
		}
	}()
	if err = heartbeat(id, token, true); err != nil {
		return err
	}
	_, _, err = c.SendRequest("amadeus-ready", false, nil)
	if err != nil {
		return err
	}
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-exited:
			return errors.New("SSHFS closed")
		case <-tick.C:
			if err := heartbeat(id, token, true); err != nil {
				return err
			}
		}
	}
}
func main() {
	key, err := os.ReadFile("/etc/amadeus-workspace/host_key")
	if err != nil {
		log.Fatal(err)
	}
	host, err := ssh.ParsePrivateKey(key)
	if err != nil {
		log.Fatal(err)
	}
	http.HandleFunc("/device/next", func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Amadeus-Device")
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || !deviceID.MatchString(id) || len(token) != 32 || heartbeat(id, token, false) != nil {
			http.Error(w, "unauthorized", 403)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stream := websocket.NetConn(ctx, ws, websocket.MessageBinary)
		defer stream.Close()
		stream.SetDeadline(time.Now().Add(12 * time.Second))
		cfg := &ssh.ServerConfig{MaxAuthTries: 1, PasswordCallback: func(meta ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
			if meta.User() != id || subtle.ConstantTimeCompare(p, []byte(token)) != 1 {
				return nil, errors.New("unauthorized")
			}
			return nil, nil
		}}
		cfg.AddHostKey(host)
		c, ch, reqs, err := ssh.NewServerConn(stream, cfg)
		if err != nil {
			return
		}
		defer c.Close()
		stream.SetDeadline(time.Time{})
		go ssh.DiscardRequests(reqs)
		go func() {
			for request := range ch {
				request.Reject(ssh.UnknownChannelType, "unsupported")
			}
		}()
		go func() { c.Wait(); cancel() }()
		if err = workspace(ctx, c, id, token, r.Header.Get("X-Amadeus-Workspace-Mode") == "console-only"); err != nil && ctx.Err() == nil {
			log.Printf("device %s: %v", id, err)
		}
	})
	server := http.Server{Addr: "127.0.0.1:24784", ReadHeaderTimeout: 5 * time.Second}
	fmt.Fprintln(os.Stderr, "Amadeus SSHFS listener ready")
	log.Fatal(server.ListenAndServe())
}
