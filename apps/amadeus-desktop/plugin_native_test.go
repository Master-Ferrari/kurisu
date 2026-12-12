package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"testing"
)

func TestPluginPeer(t *testing.T) {
	if os.Getenv("AMADEUS_TEST_PEER") != "1" {
		return
	}
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		fmt.Println(in.Text()[:len(in.Text())-1] + `,"result":42}`)
	}
	os.Exit(0)
}

func TestPluginSession(t *testing.T) {
	a := &App{}
	defer a.plugins.shutdown()
	if _, err := a.PluginConnect("../bad", 1); err == nil {
		t.Fatal("invalid id")
	}
	if _, err := a.PluginConnect("demo", 2); err == nil {
		t.Fatal("unsupported version")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestPluginPeer$")
	cmd.Env = append(os.Environ(), "AMADEUS_TEST_PEER=1")
	key, err := a.plugins.start(cmd)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		got, err := a.PluginCall(key, "ping", "{}")
		if err != nil || got != "42" {
			t.Fatalf("reply %q, error %v", got, err)
		}
	}
	a.PluginClose(key)
	if _, err := a.PluginCall(key, "ping", "{}"); err == nil {
		t.Fatal("stale session")
	}
}
