package dev

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/trick77/reworm/internal/deck"
	"github.com/trick77/reworm/internal/preview"
	"github.com/trick77/reworm/internal/store"
	"github.com/trick77/reworm/internal/store/storetest"
)

func TestPreviews(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "dq.wav"), []byte("RIFF\x00\x00\x00\x00WAVE"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "sub.wav"), 0o750); err != nil {
		t.Fatal(err)
	}
	p, err := NewPreviews(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if u, err := p.PreviewURL(ctx, deck.Song{ID: "dq"}); err != nil || u != "/api/dev/previews/dq.wav" {
		t.Errorf("PreviewURL(dq) = %q, %v", u, err)
	}
	// no file, a directory, a path out of the directory: no preview, so the round skips the song
	for _, id := range []string{"gone", "sub", "../dq", "x/../dq"} {
		if _, err := p.PreviewURL(ctx, deck.Song{ID: id}); !errors.Is(err, preview.ErrNone) {
			t.Errorf("PreviewURL(%q) = %v, want ErrNone", id, err)
		}
	}

	mux := http.NewServeMux()
	p.Mount(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dev/previews/dq.wav", nil))
	if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Body.String(), "RIFF") ||
		!strings.Contains(rec.Header().Get("Content-Type"), "wav") {
		t.Errorf("GET dq.wav = %d %q %.4q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	// media elements seek with ranges (WebKit needs them)
	req := httptest.NewRequest(http.MethodGet, "/api/dev/previews/dq.wav", nil)
	req.Header.Set("Range", "bytes=0-3")
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "RIFF" {
		t.Errorf("range = %d %q", rec.Code, rec.Body.String())
	}
	for _, path := range []string{"/api/dev/previews/gone.wav", "/api/dev/previews/sub.wav",
		"/api/dev/previews/..%2Fdq.wav"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, rec.Code)
		}
	}
}

func TestNewPreviews_needsADirectory(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "f")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{filepath.Join(dir, "missing"), file} {
		if _, err := NewPreviews(d); err == nil {
			t.Errorf("NewPreviews(%s): no error", d)
		}
	}
}

func TestLoadSongs(t *testing.T) {
	ctx := context.Background()
	db := storetest.Open(t)
	file := filepath.Join(t.TempDir(), "songs.jsonl")
	write := func(s string) {
		if err := os.WriteFile(file, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"id":"fixture-dq","artist":"ABBA","title":"Dancing Queen","year":1976,"sets":["essentials"],"genres":["pop"]}

{"id":"fixture-br","artist":"Queen","title":"Bohemian Rhapsody","year":1975,"sets":["essentials"],"categories":["number-ones"]}
`)
	if n, err := LoadSongs(ctx, db, file); err != nil || n != 2 {
		t.Fatalf("LoadSongs = %d, %v", n, err)
	}
	songs := deck.New(db)
	got, err := songs.Select(ctx, deck.Selector{Sets: []string{"essentials"}, From: 1900, To: 2100})
	if err != nil || len(got) != 2 || got[0].ID != "fixture-br" || got[1].ID != "fixture-dq" || got[1].Year != 1976 {
		t.Fatalf("active songs = %+v, %v", got, err)
	}
	d, err := songs.Decks(ctx)
	if err != nil || len(d.Sets) != 1 || d.Sets[0].Count != 2 || len(d.Categories) != 1 || len(d.Genres) != 2 {
		t.Errorf("decks = %+v, %v", d, err)
	}
	if err := CheckData(ctx, db); err != nil {
		t.Errorf("fixture songs only: %v", err)
	}

	// loading another fixture updates in place and deactivates what it left out (the row stays)
	write(`{"id":"fixture-dq","artist":"ABBA","title":"Dancing Queen","year":1977,"sets":["essentials"]}`)
	if n, err := LoadSongs(ctx, db, file); err != nil || n != 1 {
		t.Fatalf("reload = %d, %v", n, err)
	}
	got, err = songs.Select(ctx, deck.Selector{From: 1900, To: 2100})
	if err != nil || len(got) != 1 || got[0].Year != 1977 {
		t.Errorf("after reload = %+v, %v", got, err)
	}
	if s, err := songs.Get(ctx, "fixture-br"); err != nil || s.Title != "Bohemian Rhapsody" {
		t.Errorf("the left-out song's row is kept: %+v, %v", s, err)
	}
}

func TestCheckData_refusesRealSongs(t *testing.T) {
	ctx := context.Background()
	db := storetest.Open(t)
	if err := CheckData(ctx, db); err != nil {
		t.Errorf("empty data dir: %v", err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO songs (id, artist, title, year, year_source)
VALUES ('mbid-1', 'A', 'B', 1999, 'card')`); err != nil {
		t.Fatal(err)
	}
	if err := CheckData(ctx, db); err == nil || !strings.Contains(err.Error(), "1 real songs") {
		t.Errorf("a real song: %v", err)
	}
	// the id decides, not how the row says it was made
	if _, err := db.ExecContext(ctx, `UPDATE songs SET year_source = 'fixture'`); err != nil {
		t.Fatal(err)
	}
	if err := CheckData(ctx, db); err == nil {
		t.Error("a real id marked fixture: accepted")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := CheckData(ctx, db); err == nil {
		t.Error("closed database: no error")
	}
}

// snapshot is every file under dir with its bytes and modification time.
func snapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p) //nolint:gosec // the test's own temp dir
		if err != nil {
			return err
		}
		st, err := d.Info()
		if err != nil {
			return err
		}
		out[p] = st.ModTime().String() + string(b)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestCheckDir(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path := filepath.Join(dir, "reworm.db")
	if err := CheckDir(ctx, path); err != nil {
		t.Errorf("no database yet: %v", err)
	}
	db, err := store.Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO songs (id, artist, title, year, year_source)
VALUES ('mbid-1', 'A', 'B', 1999, 'card')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	before := snapshot(t, dir)
	if err := CheckDir(ctx, path); err == nil || !strings.Contains(err.Error(), "real songs") {
		t.Errorf("real songs: %v", err)
	}
	if after := snapshot(t, dir); !maps.Equal(before, after) {
		t.Errorf("the refused dir changed: %d files before, %d after", len(before), len(after))
	}
	// a live write-ahead log could hold songs the immutable read misses
	fresh := filepath.Join(t.TempDir(), "reworm.db")
	for _, f := range []string{fresh, fresh + "-wal"} {
		if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := CheckDir(ctx, fresh); err == nil || !strings.Contains(err.Error(), "write-ahead log") {
		t.Errorf("live WAL: %v", err)
	}
}

func TestLoadSongs_refusesABadFixture(t *testing.T) {
	ctx := context.Background()
	db := storetest.Open(t)
	dir := t.TempDir()
	good := filepath.Join(dir, "good")
	if err := os.WriteFile(good, []byte(`{"id":"fixture-good","artist":"A","title":"T","year":1990}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadSongs(ctx, db, good); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"garbled":       `{"id":`,
		"no year":       `{"id":"fixture-a","artist":"A","title":"T"}`,
		"negative year": `{"id":"fixture-a","artist":"A","title":"T","year":-1}`,
		"no prefix":     `{"id":"a","artist":"A","title":"T","year":1990}`,
		"prefix later": "{\"id\":\"fixture-a\",\"artist\":\"A\",\"title\":\"T\",\"year\":1990}\n" +
			"{\"id\":\"mbid-1\",\"artist\":\"A\",\"title\":\"T\",\"year\":1990}",
		"twice": "{\"id\":\"fixture-a\",\"artist\":\"A\",\"title\":\"T\",\"year\":1990}\n" +
			"{\"id\":\"fixture-a\",\"artist\":\"A\",\"title\":\"T\",\"year\":1990}",
		"empty": "\n\n",
	} {
		file := filepath.Join(dir, strings.ReplaceAll(name, " ", "-"))
		if err := os.WriteFile(file, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadSongs(ctx, db, file); err == nil || !strings.Contains(err.Error(), file) {
			t.Errorf("%s: %v, want an error naming the file", name, err)
		}
	}
	if _, err := LoadSongs(ctx, db, filepath.Join(dir, "missing")); err == nil {
		t.Error("missing file: no error")
	}
	// refused before any write: the song list is still the good fixture's
	got, err := deck.New(db).Select(ctx, deck.Selector{From: 1900, To: 2100})
	if err != nil || len(got) != 1 || got[0].ID != "fixture-good" {
		t.Errorf("after the refusals = %+v, %v", got, err)
	}
	if _, err := deck.New(db).Get(ctx, "fixture-a"); !errors.Is(err, deck.ErrNotFound) {
		t.Errorf("a refused fixture's song was written: %v", err)
	}
}

// The e2e run's own fixture: every song active, the columns it names filled, those it does not name NULL.
func TestLoadSongs_e2eFixture(t *testing.T) {
	ctx := context.Background()
	db := storetest.Open(t)
	n, err := LoadSongs(ctx, db, "../../../ui/e2e/fixtures/songs.jsonl")
	if err != nil || n == 0 {
		t.Fatalf("LoadSongs = %d, %v", n, err)
	}
	var rows int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM songs WHERE active = 1 AND year_source = 'fixture'
AND coalesce(mbid, isrc, apple_id, storefront, apple_album, cover_url, cover_source) IS NULL`).Scan(&rows); err != nil || rows != n {
		t.Errorf("rows as the fixture names them = %d of %d, %v", rows, n, err)
	}
	var artist, title, sets, cats, genres string
	var year int
	if err := db.QueryRowContext(ctx, `SELECT artist, title, year, sets, categories, genres FROM songs WHERE id = 'fixture-queen'`).
		Scan(&artist, &title, &year, &sets, &cats, &genres); err != nil {
		t.Fatal(err)
	}
	if artist != "ABBA" || title != "Dancing Queen" || year != 1976 || sets != `["essentials"]` || cats != `["number-ones"]` ||
		genres != `["pop"]` {
		t.Errorf("fixture-queen = %s, %s, %d, %s, %s, %s", artist, title, year, sets, cats, genres)
	}
	if err := db.QueryRowContext(ctx, `SELECT categories FROM songs WHERE id = 'fixture-twist'`).Scan(&cats); err != nil || cats != "[]" {
		t.Errorf("unnamed categories = %q, %v, want []", cats, err)
	}
}
