package dataset

import (
	"errors"
	"os"
	"testing"
	"testing/fstest"

	"github.com/trick77/reworm/internal/song"
)

func TestLoad(t *testing.T) {
	got, err := load(fstest.MapFS{"files/songs.jsonl": {Data: []byte(
		`{"id":"a","artist":"ABBA","title":"Waterloo","year":1974,"year_source":"card","sets":["essentials"]}` + "\n")}})
	if err != nil || len(got) != 1 || got[0].Sets[0] != "essentials" {
		t.Fatalf("%+v, %v", got, err)
	}
	if _, err := load(fstest.MapFS{}); !errors.Is(err, ErrMissing) {
		t.Errorf("missing: %v", err)
	}
	if _, err := load(fstest.MapFS{"files/songs.jsonl": {Data: []byte("{")}}); err == nil {
		t.Error("bad file: no error")
	}
	if _, err := load(fstest.MapFS{"files/songs.jsonl": {Mode: 0o20000000000}}); err == nil {
		t.Error("unreadable: no error")
	}
}

// The committed dataset is what a release embeds: a broken line there would stop the server at boot.
func TestCommittedDatasetDecodes(t *testing.T) {
	b, err := os.ReadFile("../../../data/songs.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	if songs, err := song.Decode(b); err != nil || len(songs) == 0 {
		t.Errorf("data/songs.jsonl: %d songs, %v", len(songs), err)
	}
}
