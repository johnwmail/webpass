package srv

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/fstest"
)

func TestStaticFilesDoNotFallbackToIndex(t *testing.T) {
	staticFS := fstest.MapFS{
		"index.html":    &fstest.MapFile{Data: []byte(testIndexHTML)},
		"assets/app.js": &fstest.MapFile{Data: []byte("console.log(1)\n")},
		"_headers":      &fstest.MapFile{Data: []byte("/*\n  X-Test: 1\n")},
		".gitkeep":      &fstest.MapFile{},
	}
	s := &Server{StaticFS: staticFS, Version: "v0.7.1", Commit: "abc1234", BuildTime: "2026-11-09T00:00:00Z", PGPKeyTimeoutSeconds: 30}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)

	t.Run("root serves index", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
			t.Fatalf("Content-Type = %q, want text/html", ct)
		}
		if !strings.Contains(string(body), `content="v0.7.1"`) {
			t.Fatalf("index missing injected version:\n%s", body)
		}
	})

	t.Run("real asset is served", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/assets/app.js")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		if string(body) != "console.log(1)\n" {
			t.Fatalf("body = %q", body)
		}
		if strings.Contains(resp.Header.Get("Content-Type"), "text/html") {
			t.Fatalf("asset served as HTML: %s", resp.Header.Get("Content-Type"))
		}
	})

	for _, path := range []string{"/wp-admin/css", "/assets/missing.js", "/assets", "/assets/", "/index.html/", "/_headers", "/.gitkeep"} {
		t.Run("missing "+path, func(t *testing.T) {
			resp, err := http.Get(ts.URL + path)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusNotFound {
				t.Fatalf("status = %d, want 404; body=%q", resp.StatusCode, body)
			}
			if strings.Contains(string(body), "<html") || strings.Contains(string(body), "build-version") {
				t.Fatalf("missing path served index.html:\n%s", body)
			}
		})
	}

	t.Run("unknown api is json 404", func(t *testing.T) {
		// A single path segment is GET /api/{fingerprint} (user lookup). Use a
		// path that matches no API route.
		resp, err := http.Get(ts.URL + "/api/foo/not-a-route")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("status = %d, want 404; body=%q", resp.StatusCode, body)
		}
		if !strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
			t.Fatalf("Content-Type = %q, want json", resp.Header.Get("Content-Type"))
		}
		if !strings.Contains(string(body), `"error"`) {
			t.Fatalf("body = %q", body)
		}
	})

	t.Run("get api root is json 404", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusNotFound {
			body, _ := io.ReadAll(resp.Body)
			t.Fatalf("status = %d, want 404; body=%q", resp.StatusCode, body)
		}
	})

	t.Run("health stays available", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api/health")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
	})
}

func TestSecurityTxtAndFontPolicy(t *testing.T) {
	staticFS := fstest.MapFS{
		"index.html":               &fstest.MapFile{Data: []byte(testIndexHTML)},
		".well-known/security.txt": &fstest.MapFile{Data: []byte("Contact: https://example.com/security\nExpires: 2099-01-01T00:00:00.000Z\n")},
	}
	s := &Server{StaticFS: staticFS, Version: "v0", Commit: "c", BuildTime: "t", PGPKeyTimeoutSeconds: 30}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)

	resp, err := http.Get(ts.URL + "/.well-known/security.txt")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("security.txt status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Fatalf("security.txt Content-Type = %q, want text/plain", ct)
	}
	if !strings.Contains(string(body), "Contact:") {
		t.Fatalf("security.txt body = %q", body)
	}
	if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", got)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	for _, banned := range []string{"googleapis", "gstatic", "https:"} {
		if strings.Contains(csp, banned) {
			t.Fatalf("CSP must not reference %q (fonts are self-hosted): %s", banned, csp)
		}
	}
	if !strings.Contains(csp, "font-src 'self';") {
		t.Fatalf("CSP font-src must be 'self' only: %s", csp)
	}
}

// The Cloudflare Pages _headers file must stay aligned with the Go server's
// headers (the only intended difference is connect-src).
func TestPagesHeadersMatchServerHeaders(t *testing.T) {
	raw, err := os.ReadFile("../frontend/public/_headers")
	if err != nil {
		t.Skipf("frontend/public/_headers not available: %v", err)
	}
	pages := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if k, v, ok := strings.Cut(line, ": "); ok {
			pages[k] = v
		}
	}
	s := &Server{PGPKeyTimeoutSeconds: 30}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	resp, err := http.Get(ts.URL + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()

	for _, h := range []string{"Referrer-Policy", "X-Frame-Options", "X-Content-Type-Options", "Permissions-Policy", "Cross-Origin-Opener-Policy"} {
		if got, want := pages[h], resp.Header.Get(h); got != want {
			t.Errorf("%s: _headers=%q server=%q", h, got, want)
		}
	}
	strip := func(csp string) string {
		var out []string
		for _, d := range strings.Split(csp, ";") {
			d = strings.TrimSpace(d)
			if d != "" && !strings.HasPrefix(d, "connect-src") {
				out = append(out, d)
			}
		}
		return strings.Join(out, "; ")
	}
	if got, want := strip(pages["Content-Security-Policy"]), strip(resp.Header.Get("Content-Security-Policy")); got != want {
		t.Errorf("CSP differs (ignoring connect-src):\n_headers=%s\nserver  =%s", got, want)
	}
}
