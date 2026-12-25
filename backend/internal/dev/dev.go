// Package dev is the local test rig (e2e, a laptop without Apple Music): clips from a directory of audio files
// instead of Apple previews, and a fixture song list instead of the dataset. Dev mode only (BACKEND_DEV=1 with
// BACKEND_DEV_PREVIEWS / BACKEND_DEV_SONGS), refused with PUBLIC_FQDN (app.LoadConfig) and on a data dir holding
// real songs (CheckData): a dev clip URL names the song, so it must never reach a real party.
package dev

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"

	"github.com/trick77/reworm/internal/deck"
	"github.com/trick77/reworm/internal/preview"
	"github.com/trick77/reworm/internal/song"
	"github.com/trick77/reworm/internal/store"
)

// PreviewPath is where the dev clips are served.
const PreviewPath = "/api/dev/previews/"

// Previews is a preview.Source over a directory: song <id> plays <dir>/<id>.wav, a song without a file has no
// preview (the round skips it). It serves the files itself.
type Previews struct {
	files fs.FS
}

// NewPreviews serves the clips in dir.
func NewPreviews(dir string) (*Previews, error) {
	st, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("dev previews: %w", err)
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("dev previews: %s is not a directory", dir)
	}
	return &Previews{files: os.DirFS(dir)}, nil
}

// PreviewURL is the song's clip under PreviewPath. The id is in the URL on purpose: an e2e test reads the answer
// from it.
func (p *Previews) PreviewURL(_ context.Context, s deck.Song) (string, error) {
	name := s.ID + ".wav"
	if !p.has(name) {
		return "", preview.ErrNone
	}
	return PreviewPath + url.PathEscape(name), nil
}

// has reports whether name is a plain file directly in the directory.
func (p *Previews) has(name string) bool {
	if !fs.ValidPath(name) || path.Base(name) != name {
		return false
	}
	st, err := fs.Stat(p.files, name)
	return err == nil && st.Mode().IsRegular()
}

// Mount adds the clip route.
func (p *Previews) Mount(mux *http.ServeMux) {
	mux.HandleFunc("GET "+PreviewPath+"{file}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("file")
		if !p.has(name) {
			http.NotFound(w, r)
			return
		}
		http.ServeFileFS(w, r, p.files, name) //nolint:gosec // has: one plain file name in the directory, an fs.FS
	})
}

// FixturePrefix starts every fixture song id: it can never be a real song's (an MBID or an artist|title slug).
const FixturePrefix = "fixture-"

// CheckData refuses a database that holds real songs (any id but a fixture's): dev mode deactivates every song
// but the fixture's, and must never run on a real server's data dir.
func CheckData(ctx context.Context, db *sql.DB) error {
	var n int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM songs WHERE id NOT LIKE ?`, FixturePrefix+"%").
		Scan(&n); err != nil {
		return fmt.Errorf("dev mode: %w", err)
	}
	if n > 0 {
		return fmt.Errorf("dev mode: the data dir holds %d real songs; BACKEND_DEV=1 needs a data dir of its own", n)
	}
	return nil
}

// CheckDir is CheckData on the database file at path before anything opens it for writing, so a refused data dir
// is left exactly as it was. No file yet is a fresh dir, fine. The file is read as immutable (no lock, no -wal or
// -shm written), which misses what a write-ahead log still holds: a non-empty one is refused outright (a server
// runs on it, or one stopped without a checkpoint).
func CheckDir(ctx context.Context, path string) error {
	if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if st, err := os.Stat(path + "-wal"); err == nil && st.Size() > 0 {
		return fmt.Errorf("dev mode: %s has a write-ahead log, a server may be running on it; "+
			"BACKEND_DEV=1 needs a data dir of its own", path)
	}
	db, err := sql.Open("sqlite3", "file:"+(&url.URL{Path: path}).EscapedPath()+"?mode=ro&immutable=1")
	if err != nil {
		return fmt.Errorf("dev mode: %w", err)
	}
	defer func() { _ = db.Close() }()
	return CheckData(ctx, db)
}

// LoadSongs makes the fixture file (JSON Lines, as the dataset's) the active song list: every other song is
// deactivated (kept, as a dataset change keeps them), the fixture's are upserted. It returns how many it loaded.
func LoadSongs(ctx context.Context, db *sql.DB, file string) (int, error) {
	b, err := os.ReadFile(file) //nolint:gosec // the operator's own fixture path
	if err != nil {
		return 0, fmt.Errorf("dev songs: %w", err)
	}
	songs, err := song.Decode(b)
	if err != nil {
		return 0, fmt.Errorf("dev songs: %s: %w", file, err)
	}
	if len(songs) == 0 {
		return 0, errors.New("dev songs: " + file + " has no songs")
	}
	seen := map[string]bool{}
	for i, s := range songs {
		switch {
		case s.Year < 0:
			return 0, fmt.Errorf("dev songs: %s: id %s has year %d", file, s.ID, s.Year)
		case !strings.HasPrefix(s.ID, FixturePrefix):
			return 0, fmt.Errorf("dev songs: %s: id %s does not start with %s", file, s.ID, FixturePrefix)
		case seen[s.ID]:
			return 0, fmt.Errorf("dev songs: %s: id %s twice", file, s.ID)
		}
		seen[s.ID] = true
		songs[i].YearSource = "fixture"
	}
	if _, err := store.SyncSongs(ctx, db, songs); err != nil {
		return 0, fmt.Errorf("dev songs: %w", err)
	}
	return len(songs), nil
}
