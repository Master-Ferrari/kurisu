package main

import (
	"bytes"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"text/template"
)

func TestDarwinInfoPlistMicrophoneUsageDescription(t *testing.T) {
	type plistInfo struct {
		ProductName      string
		ProductVersion   string
		Comments         string
		Copyright        string
		FileAssociations []struct {
			Ext      string
			Name     string
			Role     string
			IconName string
		}
		Protocols []struct {
			Scheme string
			Role   string
		}
	}
	data := struct {
		Name           string
		OutputFilename string
		Info           plistInfo
	}{
		Name:           "KurisuConnect",
		OutputFilename: "Amadeus",
		Info: plistInfo{
			ProductName:    "Amadeus",
			ProductVersion: appVersion,
			Comments:       "",
			Copyright:      "Copyright 2026",
		},
	}

	for _, name := range []string{"Info.plist", "Info.dev.plist"} {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join("build", "darwin", name))
			if err != nil {
				t.Fatalf("read %s: %v", name, err)
			}
			tmpl, err := template.New(name).Parse(string(raw))
			if err != nil {
				t.Fatalf("parse template %s: %v", name, err)
			}
			var rendered bytes.Buffer
			if err := tmpl.Execute(&rendered, data); err != nil {
				t.Fatalf("execute template %s: %v", name, err)
			}

			dec := xml.NewDecoder(&rendered)
			dict := map[string]string{}
			var currentKey string
			inKey := false
			inString := false
			for {
				tok, err := dec.Token()
				if err == io.EOF {
					break
				}
				if err != nil {
					t.Fatalf("invalid XML in %s: %v", name, err)
				}
				switch v := tok.(type) {
				case xml.StartElement:
					if v.Name.Local == "key" {
						inKey = true
					} else if v.Name.Local == "string" {
						inString = true
					}
				case xml.EndElement:
					if v.Name.Local == "key" {
						inKey = false
					} else if v.Name.Local == "string" {
						inString = false
					}
				case xml.CharData:
					txt := strings.TrimSpace(string(v))
					if inKey {
						currentKey = txt
					} else if inString && currentKey != "" {
						dict[currentKey] = txt
						currentKey = ""
					}
				}
			}

			if got := dict["NSMicrophoneUsageDescription"]; got == "" {
				t.Errorf("%s: missing or empty NSMicrophoneUsageDescription", name)
			}
			if got := dict["CFBundleIdentifier"]; got != "com.wails.KurisuConnect" {
				t.Errorf("%s: CFBundleIdentifier = %q, want %q", name, got, "com.wails.KurisuConnect")
			}
			if got := dict["CFBundleExecutable"]; got != "Amadeus" {
				t.Errorf("%s: CFBundleExecutable = %q, want %q", name, got, "Amadeus")
			}
		})
	}
}
