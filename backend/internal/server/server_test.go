package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/trick77/ship/kit/httpx"
	"github.com/trick77/ship/kit/sse"
	"github.com/trick77/ship/kit/version"
	"github.com/trick77/ship/kit/waittest"
)

var static = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("SPA")) })

func newHandler(checks ...httpx.Check) http.Handler {
	return New(Options{Static: static, Checks: checks})
}

func get(h http.Handler, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.RemoteAddr = "127.0.0.1:40000" // the probes answer loopback only
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestVersion(t *testing.T) {
	rec := get(newHandler(), "/api/version")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	var body versionResponse
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Version != version.String() {
		t.Errorf("version = %q, want %q", body.Version, version.String())
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("security headers missing: %v", rec.Header())
	}
}

func TestCSPAllowsPreviews(t *testing.T) {
	csp := get(newHandler(), "/").Header().Get("Content-Security-Policy")
	// Browsers honour only the first of a repeated directive: exactly one media-src, and it is ours.
	var media []string
	for d := range strings.SplitSeq(csp, ";") {
		if f := strings.Fields(d); len(f) > 0 && f[0] == "media-src" {
			media = append(media, strings.Join(f[1:], " "))
		}
	}
	if want := "'self' data: https://audio-ssl.itunes.apple.com"; len(media) != 1 || media[0] != want {
		t.Errorf("media-src = %q, want once %q (CSP %q)", media, want, csp)
	}
	if !strings.Contains(csp, "default-src 'self'") {
		t.Errorf("CSP %q lost kit's default-src", csp)
	}
}

func TestProbes(t *testing.T) {
	if rec := get(newHandler(), "/healthz"); rec.Code != http.StatusOK {
		t.Errorf("/healthz = %d, want 200", rec.Code)
	}
	down := httpx.Check{Name: "database", Run: func(context.Context) error { return errors.New("gone") }}
	if rec := get(newHandler(down), "/readyz"); rec.Code != http.StatusServiceUnavailable {
		t.Errorf("/readyz with a failing check = %d, want 503", rec.Code)
	}
}

func TestStaticGetsTheRest(t *testing.T) {
	if rec := get(newHandler(), "/party/K7Q4"); rec.Code != http.StatusOK || rec.Body.String() != "SPA" {
		t.Errorf("/party/K7Q4 = %d %q, want the SPA", rec.Code, rec.Body.String())
	}
}

func TestWrongMethodIs405(t *testing.T) {
	rec := httptest.NewRecorder()
	newHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/version", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST /api/version = %d, want 405", rec.Code)
	}
}

type pingRoutes struct{}

func (pingRoutes) Mount(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/ping", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("pong")) })
}

func TestAPIRoutesMounted(t *testing.T) {
	h := New(Options{Static: static, API: []Routes{pingRoutes{}}})
	if rec := get(h, "/api/ping"); rec.Code != http.StatusOK || rec.Body.String() != "pong" {
		t.Errorf("/api/ping = %d %q", rec.Code, rec.Body.String())
	}
}

type streamRoutes struct{}

func (streamRoutes) Mount(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/stream", func(w http.ResponseWriter, r *http.Request) {
		sw, err := sse.Open(w)
		if err != nil {
			return
		}
		defer sw.Close()
		_ = sw.Send("state", "{}")
		<-r.Context().Done()
	})
}

// The room streams pass the whole middleware chain: every layer must flush through.
func TestStreamsFlushThroughTheChain(t *testing.T) {
	srv := httptest.NewServer(New(Options{Static: static, API: []Routes{streamRoutes{}}}))
	defer srv.Close()
	req, _ := http.NewRequestWithContext(waittest.Context(t), http.MethodGet, srv.URL+"/api/stream", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	line, err := bufio.NewReader(resp.Body).ReadString('\n')
	if err != nil || line != "event: state\n" {
		t.Errorf("first line = %q, %v", line, err)
	}
}

// Under a base path the app answers only below it; the probes stay at the root, where the container healthcheck
// asks for them.
func TestBasePath(t *testing.T) {
	h := New(Options{Static: static, Base: "/reworm", API: []Routes{pingRoutes{}}})
	for path, want := range map[string]int{
		"/reworm/api/version": http.StatusOK, "/reworm/api/ping": http.StatusOK, "/reworm/": http.StatusOK,
		"/reworm/room/K7Q4": http.StatusOK, "/healthz": http.StatusOK,
		"/api/version": http.StatusNotFound, "/": http.StatusNotFound, "/room/K7Q4": http.StatusNotFound,
		"/rewormx": http.StatusNotFound,
	} {
		if rec := get(h, path); rec.Code != want {
			t.Errorf("%s = %d, want %d", path, rec.Code, want)
		}
	}
	rec := get(h, "/reworm")
	if rec.Code/100 != 3 || rec.Header().Get("Location") != "/reworm/" {
		t.Errorf("/reworm = %d → %q, want a redirect to /reworm/", rec.Code, rec.Header().Get("Location"))
	}
	if rec := get(h, "/reworm/room/K7Q4"); rec.Header().Get("Content-Security-Policy") == "" {
		t.Error("prefixed routes lost the security headers")
	}
}

func TestLogPath(t *testing.T) {
	for in, want := range map[string]string{
		"/setup/s3cret":            "/setup/***",
		"/pair/H4K9QZ":             "/pair/***",
		"/reworm/setup/s3cret":     "/reworm/setup/***",
		"/reworm/pair/H4K9QZ/":     "/reworm/pair/***",
		"/reworm/api/setup/s3cret": "/reworm/api/setup/***",
		"/api/pair/H4K9QZ":         "/api/pair/***",
		"/Setup//s3cret/x":         "/Setup//***",
		"/setup%2Fs3cret":          "/setup/***",
		"/pair/a%0As3cret":         "/pair/***",
		// nothing secret in these
		"/reworm/api/pair/claim": "/reworm/api/pair/claim",
		"/api/setup":             "/api/setup",
		"/pair/":                 "/pair/",
		"/room/K7Q4":             "/room/K7Q4",
		"/repair/x":              "/repair/x",
	} {
		if got := logPath(httptest.NewRequest(http.MethodGet, in, nil)); got != want {
			t.Errorf("logPath(%s) = %q, want %q", in, got, want)
		}
	}
}

// A one-time link opened in the browser leaves no token in the log: not in the access line, not in a panic's.
func TestLinkSecretsNotLogged(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	broken := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("broken") })
	for _, base := range []string{"", "/reworm"} {
		for _, link := range []string{"/setup/", "/pair/"} {
			for h, lines := range map[*Options]int{{Static: static, Base: base}: 1, {Static: broken, Base: base}: 2} {
				buf.Reset()
				req := httptest.NewRequest(http.MethodGet, base+link+"S3CRET?token=S3CRET", nil)
				req.Header.Set("Referer", "https://games.example"+base+link+"S3CRET")
				New(*h).ServeHTTP(httptest.NewRecorder(), req)
				if got := strings.Count(buf.String(), "path="+base+link+"***"); got != lines {
					t.Errorf("%s%s: %d masked lines, want %d:\n%s", base, link, got, lines, buf.String())
				}
				if strings.Contains(buf.String(), "S3CRET") {
					t.Errorf("%s%s: the secret is in the log:\n%s", base, link, buf.String())
				}
			}
		}
	}
}

func TestClientIP(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "172.18.0.2:40000" // Traefik
	req.Header.Set("X-Forwarded-For", "6.6.6.6, 203.0.113.7")
	// Reached directly: the header is the caller's to forge, only the TCP peer counts.
	if got := ClientIP(0)(req); got != "172.18.0.2" {
		t.Errorf("ClientIP(0) = %q, want the TCP peer", got)
	}
	// Behind one Traefik: the entry it appended, never the forgeable leftmost.
	if got := ClientIP(1)(req); got != "203.0.113.7" {
		t.Errorf("ClientIP(1) = %q, want the entry Traefik appended", got)
	}
}

func TestCrossOriginMutationRefused(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/version", nil)
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	rec := httptest.NewRecorder()
	newHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Errorf("cross-site POST = %d, want 403", rec.Code)
	}
}
