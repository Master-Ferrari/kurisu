package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sync"
	"time"
)

const pluginFrameLimit = 1 << 20

var pluginName = regexp.MustCompile("^[a-z0-9][a-z0-9_-]{1,39}$")

type nativePlugin struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	out   *bufio.Scanner
	calls sync.Mutex
	once  sync.Once
	seq   uint64
}

type pluginSessions struct {
	mu      sync.Mutex
	picking sync.Mutex
	live    map[string]*nativePlugin
	closed  bool
}

func (s *pluginSessions) start(cmd *exec.Cmd) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.live) >= 16 {
		return "", errors.New("нет свободных подключений")
	}
	var key [24]byte
	if _, err := rand.Read(key[:]); err != nil {
		return "", err
	}
	token := hex.EncodeToString(key[:])
	prepareMcpCommand(cmd)
	in, err := cmd.StdinPipe()
	if err != nil {
		return "", err
	}
	// Own the reader so Wait can reap idle children without truncating a reply.
	reader, writer, err := os.Pipe()
	if err != nil {
		in.Close()
		return "", err
	}
	cmd.Stdout = writer
	err = cmd.Start()
	writer.Close()
	if err != nil {
		in.Close()
		reader.Close()
		return "", err
	}
	p := &nativePlugin{cmd: cmd, in: in, out: bufio.NewScanner(reader)}
	p.out.Buffer(nil, pluginFrameLimit)
	if s.live == nil {
		s.live = make(map[string]*nativePlugin)
	}
	s.live[token] = p
	go func() {
		_ = cmd.Wait()
		s.mu.Lock()
		delete(s.live, token)
		s.mu.Unlock()
		p.calls.Lock()
		reader.Close()
		p.calls.Unlock()
	}()
	return token, nil
}

func (s *pluginSessions) stop(token string) {
	s.mu.Lock()
	p := s.live[token]
	delete(s.live, token)
	s.mu.Unlock()
	if p != nil {
		p.once.Do(func() { killMcpCommandTree(p.cmd) })
	}
}

func (s *pluginSessions) shutdown() {
	s.mu.Lock()
	s.closed = true
	var tokens []string
	for token := range s.live {
		tokens = append(tokens, token)
	}
	s.mu.Unlock()
	for _, token := range tokens {
		s.stop(token)
	}
}

func (a *App) PluginClose(token string) { a.plugins.stop(token) }

type pluginReply struct {
	V      int             `json:"v"`
	ID     uint64          `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

func (a *App) PluginCall(token, method, params string) (string, error) {
	s := &a.plugins
	s.mu.Lock()
	p := s.live[token]
	s.mu.Unlock()
	if p == nil || len(method) == 0 || len(method) > 128 || len(params) > pluginFrameLimit || !json.Valid([]byte(params)) {
		return "", errors.New("некорректный вызов IPC")
	}
	p.calls.Lock()
	defer p.calls.Unlock()
	p.seq++
	request, err := json.Marshal(map[string]any{"v": 1, "id": p.seq, "method": method, "params": json.RawMessage(params)})
	if err != nil || len(request) >= pluginFrameLimit {
		return "", errors.New("запрос IPC превышает 1 МИБ")
	}
	timer := time.AfterFunc(30*time.Second, func() { s.stop(token) })
	defer timer.Stop()
	var reply pluginReply
	if _, err := p.in.Write(append(request, '\n')); err != nil || !p.out.Scan() ||
		json.Unmarshal(p.out.Bytes(), &reply) != nil || reply.V != 1 || reply.ID != p.seq ||
		(reply.Error == "" && reply.Result == nil) {
		s.stop(token)
		return "", errors.New("программа не ответила или нарушила протокол IPC")
	}
	if reply.Error != "" {
		return "", errors.New(reply.Error)
	}
	return string(reply.Result), nil
}
