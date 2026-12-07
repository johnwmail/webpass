package main

import (
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func TestLoadJWTSecret(t *testing.T) {
	t.Run("unset generates ephemeral key", func(t *testing.T) {
		key, err := loadJWTSecret("")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(key) != minJWTSecretBytes {
			t.Fatalf("expected %d-byte key, got %d", minJWTSecretBytes, len(key))
		}
	})

	t.Run("too short is rejected", func(t *testing.T) {
		if _, err := loadJWTSecret("short-secret"); err == nil {
			t.Fatal("expected short secret to be rejected")
		}
	})

	t.Run("placeholder is rejected", func(t *testing.T) {
		for _, v := range []string{
			"change-me-to-random-32-byte-hex",
			"change-me-to-a-random-32-byte-hex",
			"your-random-32-byte-hex-string-here",
			"CHANGE-ME-please-use-a-real-secret-value",
			"replace-me-with-openssl-rand-hex-32-output",
		} {
			if _, err := loadJWTSecret(v); err == nil {
				t.Fatalf("expected placeholder %q to be rejected", v)
			}
		}
	})

	t.Run("shipped example env files are rejected", func(t *testing.T) {
		for _, file := range []string{"../../.env.example", "../../openbsd/webpass.env.example"} {
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatalf("read %s: %v", file, err)
			}
			for _, line := range strings.Split(string(data), "\n") {
				value, ok := strings.CutPrefix(strings.TrimSpace(line), "JWT_SECRET=")
				if !ok || value == "" {
					continue
				}
				if _, err := loadJWTSecret(value); err == nil {
					t.Errorf("%s: example JWT_SECRET %q must be rejected", file, value)
				}
			}
		}
	})

	t.Run("valid secret is accepted", func(t *testing.T) {
		secret := "0123456789abcdef0123456789abcdef"
		key, err := loadJWTSecret(secret)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if string(key) != secret {
			t.Fatalf("expected key %q, got %q", secret, string(key))
		}
	})

	t.Run("surrounding whitespace is trimmed", func(t *testing.T) {
		secret := "0123456789abcdef0123456789abcdef"
		key, err := loadJWTSecret("  " + secret + "\n")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if string(key) != secret {
			t.Fatalf("expected trimmed key, got %q", string(key))
		}
	})
}

func TestNewHTTPServerTimeouts(t *testing.T) {
	srv := newHTTPServer(":0", http.NewServeMux())
	if srv.ReadHeaderTimeout <= 0 {
		t.Error("ReadHeaderTimeout must be set (Slowloris protection)")
	}
	if srv.ReadTimeout <= 0 {
		t.Error("ReadTimeout must be set")
	}
	if srv.WriteTimeout <= 0 {
		t.Error("WriteTimeout must be set")
	}
	if srv.IdleTimeout <= 0 {
		t.Error("IdleTimeout must be set")
	}
	if srv.MaxHeaderBytes <= 0 || srv.MaxHeaderBytes > 1<<20 {
		t.Errorf("unexpected MaxHeaderBytes: %d", srv.MaxHeaderBytes)
	}
	if srv.ReadHeaderTimeout > 30*time.Second {
		t.Errorf("ReadHeaderTimeout too generous: %v", srv.ReadHeaderTimeout)
	}
}

func TestResolveListenAddr(t *testing.T) {
	cases := []struct {
		name      string
		flagValue string
		listen    string
		port      string
		want      string
		wantErr   bool
	}{
		{name: "flag default", flagValue: ":8080", want: ":8080"},
		{name: "PORT listens on all interfaces", flagValue: ":8080", port: "18080", want: ":18080"},
		{name: "LISTEN_ADDR wins over PORT", flagValue: ":8080", listen: "127.0.0.1:18081", port: "18080", want: "127.0.0.1:18081"},
		{name: "IPv6 loopback", flagValue: ":8080", listen: "[::1]:18082", want: "[::1]:18082"},
		{name: "empty host", flagValue: ":8080", listen: ":18083", want: ":18083"},
		{name: "missing port", flagValue: ":8080", listen: "127.0.0.1", wantErr: true},
		{name: "non-numeric port", flagValue: ":8080", listen: "127.0.0.1:http", wantErr: true},
		{name: "port out of range", flagValue: ":8080", listen: "127.0.0.1:70000", wantErr: true},
		{name: "unbracketed IPv6", flagValue: ":8080", listen: "::1:18084", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("LISTEN_ADDR", tc.listen)
			t.Setenv("PORT", tc.port)

			got, err := resolveListenAddr(tc.flagValue)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected an error, got %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("resolveListenAddr() = %q, want %q", got, tc.want)
			}
		})
	}
}
