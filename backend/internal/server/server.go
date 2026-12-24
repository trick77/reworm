// Package server is the HTTP surface: kit's probes, the API and the embedded SPA behind kit's middleware.
package server

import (
	"log/slog"
	"net/http"
	"regexp"
	"strings"

	"github.com/trick77/ship/kit/httpx"
	"github.com/trick77/ship/kit/version"

	"github.com/trick77/reworm/internal/preview"
)

// Options configures New.
type Options struct {
	// Static serves everything outside /api and the probes: the SPA.
	Static http.Handler
	// TrustedProxies is how many X-Forwarded-For entries from the right are the proxies' (BACKEND_TRUSTED_PROXIES).
	TrustedProxies int
	// Checks gate /readyz.
	Checks []httpx.Check
	// API are the route groups under /api (accounts, decks, covers, rooms, training).
	API []Routes
	// Base is the path prefix the app is served under (PUBLIC_PATH, "/reworm"), "" at the root. The app answers
	// only below it, with the prefix stripped; the probes stay at the root for the container healthcheck.
	Base string
}

// Routes is a group of API routes.
type Routes interface {
	Mount(mux *http.ServeMux)
}

// New returns the handler.
func New(o Options) http.Handler {
	app := http.NewServeMux()
	app.HandleFunc("GET /api/version", handleVersion)
	for _, r := range o.API {
		r.Mount(app)
	}
	// GET (HEAD included) only: a wrong method on an API route is a 405, not the SPA's 404.
	app.Handle("GET /", o.Static)
	root := app
	if o.Base != "" {
		// Anything outside the prefix is a 404; the bare prefix redirects to prefix/ (the mux does that itself).
		root = http.NewServeMux()
		root.Handle(o.Base+"/", http.StripPrefix(o.Base, app))
	}
	httpx.Health(root, slog.Default(), o.Checks...)
	// Access log outermost, so a panic's line and its 500 carry the request id; the security headers outside
	// Recover, so the 500 keeps them.
	return httpx.Chain(root,
		httpx.AccessLog(nil, httpx.AccessLogOptions{ClientIP: ClientIP(o.TrustedProxies), RoutineLevel: slog.LevelInfo,
			Path: logPath}),
		httpx.SecurityHeaders(csp),
		httpx.RecoverWith(nil, httpx.RecoverOptions{Path: logPath}),
		httpx.CrossOrigin,
	)
}

// secretPath finds what follows a setup or pair segment: the one-time token or pairing code of a link. At any depth
// (PUBLIC_PATH, /api, a link opened without its prefix) and in any case, as the UI's router matches.
var secretPath = regexp.MustCompile(`(?is)(/(?:setup|pair)/+)[^/].*`)

// logPath is the request path as the log may show it: whoever reads the log must not be able to pair a device.
func logPath(r *http.Request) string {
	p := r.URL.Path
	if strings.HasSuffix(p, "/api/pair/claim") {
		return p // a route, its code is in the body
	}
	return secretPath.ReplaceAllString(p, "${1}***")
}

// csp is kit's default plus the clips: the player streams Apple's previews straight from Apple's audio host, and its
// unlock plays a data: WAV. Without media-src, default-src 'self' blocks both and no clip makes a sound. kit's
// default has no media-src of its own (a second one would be ignored; the test checks there is one).
const csp = httpx.DefaultCSP + "; media-src 'self' data: https://" + preview.AudioHost

// ClientIP resolves the caller's address behind trustedProxies proxies, what the access log and rate limits key on.
func ClientIP(trustedProxies int) func(*http.Request) string {
	return func(r *http.Request) string { return httpx.ClientIP(r, trustedProxies) }
}

type versionResponse struct {
	Version string `json:"version"`
}

func handleVersion(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, versionResponse{Version: version.String()})
}
