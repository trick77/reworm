// Package importer builds the song dataset offline: card snapshots and data/overrides.json in, data/songs.jsonl and
// data/import-report.md out. Run by hand on a dev machine; the output is committed and embedded in the server.
package importer

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/trick77/ship/kit/env"
	"github.com/trick77/ship/kit/fsx"
	"github.com/trick77/ship/kit/logging"
	"github.com/trick77/ship/kit/ratelimit"
	"github.com/trick77/ship/kit/version"
	"github.com/trick77/toolkit/applemusic"

	"github.com/trick77/reworm/internal/appletoken"
	"github.com/trick77/reworm/internal/cards"
	"github.com/trick77/reworm/internal/charts"
	"github.com/trick77/reworm/internal/httpcache"
	"github.com/trick77/reworm/internal/lastfm"
	"github.com/trick77/reworm/internal/musicbrainz"
	"github.com/trick77/reworm/internal/song"
)

const usage = `usage: import [-env file] [-data dir] [-workers n] [-offline] [-years YYYY-YYYY] cards|charts|songs

  cards   download the card lists (BACKEND_CARDS_BASE_URL, BACKEND_CARDS_FILES) into <data>/cards/<set>.csv
  charts  download the charts of -years (default 2023 to last year) from Wikipedia into <data>/charts/<year>.csv:
          Swiss, German, Austrian number ones and year-end top 10, Billboard Year-End Hot 100, UK top ten
  songs   resolve the card snapshots of the sets BACKEND_CARDS_FILES names and the chart snapshots against
          MusicBrainz, Apple Music and the Cover Art Archive, listeners and genres from Last.fm
          (BACKEND_LASTFM_API_KEY), into <data>/songs.jsonl and <data>/import-report.md; every answer is cached in
          <data>/cache. -offline answers from the cache only: a song that would need the network keeps its
          previous entry`

// Endpoints are the services' base URLs; tests point them at fixtures.
type Endpoints struct {
	MusicBrainz, AppleAPI, ApplePlayer, CoverArt, LastFM string
	// DeWiki and EnWiki are the MediaWiki APIs the charts come from.
	DeWiki, EnWiki string
	// MBEvery spaces MusicBrainz requests (1 s); AppleEvery Apple's, LastFMEvery Last.fm's (cache misses only, as
	// MusicBrainz); WikiEvery Wikipedia's. Above 0: kit's throttle refuses a zero gap (tests take 1 ns).
	MBEvery, AppleEvery, LastFMEvery, WikiEvery time.Duration
}

// maxQueue is how long a request may wait for its paced turn: never refused, the workers just queue.
const maxQueue = 24 * time.Hour

// appleTries is the import's attempts per Apple request: Apple cuts bodies off mid-transfer now and then.
const appleTries = 4

// DefaultEndpoints are the real services.
var DefaultEndpoints = Endpoints{
	MusicBrainz: musicbrainz.BaseURL, AppleAPI: applemusic.DefaultBaseURL, ApplePlayer: applemusic.PlayerURL, CoverArt: CAAURL,
	LastFM: lastfm.BaseURL, DeWiki: charts.DeWiki, EnWiki: charts.EnWiki,
	// Apple: the web player's API is unofficial with unpublished limits; 5 req/s caused a ~3.5 h block (2026-11-04),
	// so 20 req/min, the one rate Apple publishes (its iTunes Search API). Last.fm's terms: at most 5 req/s
	// averaged over 5 minutes. Wikipedia answered ten parse requests back to back with 429 (2026-11-22).
	MBEvery: time.Second, AppleEvery: 3 * time.Second, LastFMEvery: 250 * time.Millisecond, WikiEvery: 3 * time.Second,
}

// Main runs the command: args without the program name, getenv the process environment. It returns the exit code.
func Main(ctx context.Context, args []string, getenv func(string) string, stderr io.Writer, ep Endpoints) int {
	fs := flag.NewFlagSet("import", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() { _, _ = fmt.Fprintln(stderr, usage) }
	envFile := fs.String("env", "", "dotenv file (KEY=VALUE lines); the process environment wins")
	dataDir := fs.String("data", "data", "the repo's data directory")
	workers := fs.Int("workers", 4, "songs resolved at once (MusicBrainz stays at 1 req/s)")
	offline := fs.Bool("offline", false, "songs: answer from the cache only, no network")
	years := fs.String("years", fmt.Sprintf("%d-%d", firstChartYear, time.Now().Year()-1), "charts: the chart years")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 1 || !slices.Contains([]string{"cards", "charts", "songs"}, fs.Arg(0)) {
		fs.Usage()
		return 2
	}
	lookup := getenv
	if *envFile != "" {
		file, err := readEnvFile(*envFile)
		if err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return 1
		}
		lookup = lookupWith(file, getenv)
	}
	log := slog.New(slog.NewTextHandler(stderr, nil))
	var err error
	switch fs.Arg(0) {
	case "cards":
		err = runCards(ctx, lookup, *dataDir, log)
	case "charts":
		err = runCharts(ctx, *dataDir, *years, ep, log)
	default:
		err = runSongs(ctx, lookup, *dataDir, *workers, *offline, ep, log)
	}
	if err != nil {
		log.Error("import failed", logging.Err(err))
		return 1
	}
	return 0
}

func runCards(ctx context.Context, lookup func(string) string, dataDir string, log *slog.Logger) error {
	r := env.New(lookup)
	base := r.Required("BACKEND_CARDS_BASE_URL")
	if err := r.Err(); err != nil {
		return err
	}
	srcs, err := configuredSources(lookup)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: time.Minute}
	for _, src := range srcs {
		cs, err := cards.Fetch(ctx, client, base, src)
		if err != nil {
			return err
		}
		if err := cards.WriteSnapshot(filepath.Join(dataDir, "cards"), src.Slug(), cs); err != nil {
			return err
		}
		log.Info("card set written", "set", src.Slug(), "cards", len(cs))
	}
	return nil
}

// firstChartYear is where the charts start: the card lists end 2021–2024, none reaches 2025 (2026-11-22).
const firstChartYear = 2023

// userAgent is how the import names itself to MusicBrainz and Wikipedia.
func userAgent() string {
	return "Reworm/" + version.String() + " ( https://github.com/trick77/reworm )"
}

func runCharts(ctx context.Context, dataDir, spec string, ep Endpoints, log *slog.Logger) error {
	years, err := charts.Years(spec)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: time.Minute,
		Transport: &httpcache.Paced{Throttle: ratelimit.NewThrottle(ep.WikiEvery, maxQueue)}}
	for _, y := range years {
		var all []charts.Entry
		for _, pg := range charts.Pages(y) {
			wiki := ep.DeWiki
			if pg.Wiki == charts.EnWiki {
				wiki = ep.EnWiki
			}
			text, err := charts.Fetch(ctx, client, userAgent(), wiki, pg.Title)
			if err != nil {
				return err
			}
			es := charts.Parse(pg.Source, text)
			if len(es) == 0 {
				return fmt.Errorf("charts %s: no hits found (page layout changed?)", pg.Title)
			}
			all = append(all, es...)
		}
		if err := charts.WriteYear(filepath.Join(dataDir, "charts"), y, all); err != nil {
			return err
		}
		log.Info("charts written", "year", y, "rows", len(all))
	}
	return nil
}

// configuredSources are the card sets BACKEND_CARDS_FILES names: the songs step reads exactly these snapshots.
func configuredSources(lookup func(string) string) ([]cards.Source, error) {
	r := env.New(lookup)
	spec := r.Required("BACKEND_CARDS_FILES")
	if err := r.Err(); err != nil {
		return nil, err
	}
	return cards.ParseSources(spec)
}

func runSongs(ctx context.Context, lookup func(string) string, dataDir string, workers int, offline bool, ep Endpoints,
	log *slog.Logger) error {
	srcs, err := configuredSources(lookup)
	if err != nil {
		return err
	}
	sets, strays, err := cards.ReadSnapshots(filepath.Join(dataDir, "cards"), srcs)
	if err != nil {
		return err
	}
	for _, f := range strays {
		log.Warn("card snapshot of a set no longer configured, left out (delete it)", "file", f)
	}
	chartRows, err := charts.ReadAll(filepath.Join(dataDir, "charts"))
	if err != nil {
		return err
	}
	ov, err := loadOverrides(filepath.Join(dataDir, "overrides.json"))
	if err != nil {
		return err
	}
	cfg := env.New(lookup)
	// Offline asks no one: the key is no part of a cached answer, none is needed.
	lastfmKey := cfg.String("BACKEND_LASTFM_API_KEY", "")
	if !offline {
		lastfmKey = cfg.Required("BACKEND_LASTFM_API_KEY")
	}
	if err := cfg.Err(); err != nil {
		return err
	}
	cacheDir := filepath.Join(dataDir, "cache")
	p := newPipeline(cacheDir, workers, offline, ep, lastfmKey, log)
	if offline {
		if p.Previous, err = previousSongs(filepath.Join(dataDir, "songs.jsonl")); err != nil {
			return err
		}
	}

	entries, stats, chartStats := collect(sets, chartRows)
	p.ChartFrom = firstChartYear
	for y := range chartStats {
		p.ChartFrom = min(p.ChartFrom, y)
	}
	log.Info("resolving songs", "sets", len(sets), "chart_rows", len(chartRows), "songs", len(entries), "offline", offline)
	rs, err := p.resolveAll(ctx, entries)
	if err != nil {
		return err
	}
	rs, merged, err := p.merge(ctx, rs)
	if err != nil {
		return err
	}
	rs, dropped := withoutDropped(rs)
	rs = withoutTwins(rs)
	log.Info("Last.fm listeners and genres", "songs", len(rs))
	if err := p.tagAll(ctx, rs, func(id string) bool { return ov[id].Exclude }); err != nil {
		return err
	}
	rs, filtered := placeCharts(rs, func(set string) bool { return stats[set] != nil })
	dropped = append(dropped, filtered...)
	kept, applied, unknown, err := p.applyOverrides(ctx, rs, ov)
	if err != nil {
		return err
	}
	categorize(kept)
	songs := make([]song.Song, len(kept))
	for i, r := range kept {
		songs[i] = r.Song
	}
	jsonl, err := song.Encode(songs)
	if err != nil {
		return err
	}
	if err := fsx.WriteFileAtomic(filepath.Join(dataDir, "songs.jsonl"), jsonl, 0o644); err != nil {
		return err
	}
	// The report shows the dataset as written: every section from the songs kept, overrides applied.
	rep := report{sets: stats, charts: chartStats, resolved: kept, dropped: dropped, merged: merged, applied: applied,
		unknown: unknown}
	if err := fsx.WriteFileAtomic(filepath.Join(dataDir, "import-report.md"), rep.markdown(), 0o644); err != nil {
		return err
	}
	log.Info("songs written", "songs", len(songs))
	return nil
}

// previousSongs reads the dataset an offline run falls back to, keyed by card key (song.Key of artist and title);
// none when there is no file yet.
func previousSongs(path string) (map[string]song.Song, error) {
	b, err := os.ReadFile(path) //nolint:gosec // the repo's own dataset
	if errors.Is(err, os.ErrNotExist) {
		return map[string]song.Song{}, nil
	}
	if err != nil {
		return nil, err
	}
	songs, err := song.Decode(b)
	if err != nil {
		return nil, fmt.Errorf("previous dataset: %w", err)
	}
	out := make(map[string]song.Song, len(songs))
	for _, s := range songs {
		out[song.Key(s.Artist, s.Title)] = s
	}
	return out, nil
}

// playerToken is the web player's developer token, kept at path across runs.
func playerToken(path string, ep Endpoints, log *slog.Logger) *applemusic.Source {
	tokens := &applemusic.Source{BaseURL: ep.ApplePlayer, HTTP: &http.Client{Timeout: time.Minute},
		OnNew: func(t applemusic.Token) {
			if err := appletoken.Save(path, t); err != nil {
				log.Warn("apple token not kept", logging.Err(err))
			}
		}}
	if t, ok := appletoken.Load(path, time.Now()); ok {
		tokens.Seed(t)
	}
	return tokens
}

// offlineToken stands in for the developer token offline: the client wants one before it asks the cache, whose
// answers do not depend on it, and an expired one cannot be renewed.
type offlineToken struct{}

func (offlineToken) Token(context.Context) (string, error) { return "offline", nil }
func (offlineToken) Invalidate(string)                     {}

// newPipeline wires the clients: every answer through the disk cache; MusicBrainz and Apple paced below it (kit's
// throttle, one turn at a time for all workers), so only misses wait; the Apple token kept in the cache dir (its
// page and bundle are not cached: a cached bundle would hand out an expired token forever). Offline, every miss is
// httpcache.ErrOffline instead of a request.
func newPipeline(cacheDir string, workers int, offline bool, ep Endpoints, lastfmKey string, log *slog.Logger) *Pipeline {
	// One cache dir for all; clients evict what they cannot decode (any Transport on the dir does). Last.fm's key is
	// no part of a cached answer (Redact): it never sits in data/cache, a new key keeps the cache.
	redact := []string{lastfm.KeyParam}
	cache := &httpcache.Transport{Dir: filepath.Join(cacheDir, "http"), Redact: redact}
	var net http.RoundTripper // nil: the default transport
	if offline {
		net = httpcache.Offline{}
	}
	cached := func(gap time.Duration) *http.Client {
		next := net
		if gap > 0 && !offline {
			next = &httpcache.Paced{Throttle: ratelimit.NewThrottle(gap, maxQueue)}
		}
		return &http.Client{Timeout: time.Minute, Transport: &httpcache.Transport{Dir: cache.Dir, Next: next, Redact: redact}}
	}
	var tokens applemusic.TokenSource = offlineToken{}
	if !offline {
		tokens = playerToken(filepath.Join(cacheDir, "apple-token.json"), ep, log)
	}
	caa := cached(0)
	caa.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Pipeline{
		MB: &musicbrainz.Client{BaseURL: ep.MusicBrainz,
			HTTP:      cached(ep.MBEvery),
			UserAgent: userAgent(),
			Evict:     cache.Evict},
		LastFM: &lastfm.Client{BaseURL: ep.LastFM, Key: lastfmKey, HTTP: cached(ep.LastFMEvery), UserAgent: userAgent(),
			Evict: cache.Evict},
		// A batch: four tries on a cut body or a network blip, none on an offline miss (no retry fills the
		// cache), and a 429 stops the run (applemusic.ErrRateLimited).
		Apple: &applemusic.Client{BaseURL: ep.AppleAPI, HTTP: cached(ep.AppleEvery), Dev: tokens, Tries: appleTries,
			Retryable: func(err error) bool { return !errors.Is(err, httpcache.ErrOffline) },
			Evict:     cache.Evict},
		Covers:  &CoverArt{BaseURL: ep.CoverArt, HTTP: caa},
		Workers: workers,
		Log:     log,
	}
}
