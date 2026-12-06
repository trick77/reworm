# reworm

Self-hosted music party game: Go backend + embedded React SPA. UI spec: `docs/mock/index.html`.
Party mode is the product, training a side feature on the same round engine.

## Working conventions
- Docs, specs, code comments English only. TDD. YAML is `.yaml`, container builds `Containerfile`.
- One branch per change, never commit to `master`.
- Commit subjects + PR titles: Go style `area: what` (`import: …`, `engine: …`, `party: …`, `train: …`, `api: …`, `ui: …`, `store: …`, `apple: …`, `auth: …`, `docs: …`), gated by ship; release notes list them by area.
- Fresh clone: `make hooks` before the first push (no Makefile: `go run github.com/trick77/ship@master hooks`; check, conform and init install it too); without the pre-push hook a push skips the gate.
- Gate: `make check` (`ship check`): conform, lint, tests, floors 75 (Go, UI), patch 75. Raise tests, never a floor.
- kit first (`github.com/trick77/ship/kit`): env, logging, run, httpx (probes, middleware), spa, sqlitex, migrate,
  auth, ratelimit, secret, sse, fsx, version. Never hand-roll what kit or ship provide; a gap → raise it for kit, no
  local copy. Lint config is ship's.

## Config and secrets
- Env prefix is `BACKEND_`, never `REWORM_` (as loom): `BACKEND_ADDR` (`:8080`), `BACKEND_DATA_DIR`
  (`/data`), `BACKEND_LOG_LEVEL`, via kit/env (empty = unset). Where it lives is plain `PUBLIC_FQDN` +
  `PUBLIC_PATH` only (prod: `games.trick77.com` + `/reworm`, a host shared with other games): the Traefik rule reads
  them too, so app and router never disagree. No strip middleware: the app mounts itself below the prefix, cookies
  and links need it. Probes stay at the root (container healthcheck).
- One bundle for any prefix: Vite `base: "./"`, the server rewrites the shell's `./` refs + `base-path` meta
  (`web/embed.go`); `<base href>` is out, kit's CSP has `base-uri 'none'`. UI paths stay app-relative (`go("/x")`,
  `/api/…`); `src/base.ts` adds the prefix at the router, API client, player, cover, avatars and links.
- Prod is on the `*.trick77.com` wildcard cert: the router never sets a `certresolver` (that gives a self-signed
  cert there, see ../traefik).
- Secrets only via env / `.env.local` (import: `BACKEND_LASTFM_API_KEY`, `BACKEND_CARDS_BASE_URL`,
  `BACKEND_CARDS_FILES` = `file=Set Name;…`), never committed.
- Dev mode (`BACKEND_DEV=1` + `BACKEND_DEV_PREVIEWS`/`_SONGS`, e2e): clip URLs name the song and every non-fixture
  song is deactivated, so it refuses `PUBLIC_FQDN`, a non-loopback `BACKEND_ADDR` and (read-only, before any
  write) a data dir with any id not `fixture-*`. A boot-time dataset upsert must skip in dev mode.
- Container runs as uid/gid 65532 (distroless nonroot), never 1000: 1000 is the host's first real user.

## Database
- Read `docs/schema.md` first: every table, FK, index, check and the `model.go` type per table. `TestSchemaDoc`
  (kit/schemadoc golden) fails on drift in the migrated schema, `model.go` type lines (`Table:`, first doc
  paragraph) and fields of `Table: -` types. Fields of table-bound types are not in the doc: unchecked, nothing ties
  a field to a column. Regenerate in `backend/` (header names the command).

## Song data
- Year = the song's INITIAL release year, never a re-release, remaster or compilation date. No trustworthy year
  → song dropped. Pre-1950 without a card: earliest MusicBrainz recording.
- Card lists end 2021–2024 (none 2025), so chart songs fill the recent years (`data/charts/`, de/en.wikipedia
  number-one, year-end and UK top-ten pages; hitparade.ch is behind a Cloudflare challenge; Wikipedia 429s ten
  requests back to back). A chart year only bounds the search: year = MusicBrainz first release, Apple agreeing
  within a year, else dropped; a card always wins.
- Original covers only: Apple artwork only when the match is the original album, else Cover Art Archive of the
  first release group, else none (UI draws a record).
- Song id is stable across re-imports (earliest recording MBID, else `artist|title` slug); progress and history
  reference it. Never edit an applied migration; next free `store/migrations/NNNN_*.sql`.
- Rebuild needing FKs off: first line `-- migrate:no-transaction`, then `PRAGMA foreign_keys = OFF; BEGIN; …
  COMMIT; PRAGMA foreign_keys = ON;` (SQLite ignores the pragma inside a transaction, kit runs each file in one).
- MusicBrainz: 1 req/s, User-Agent `Reworm/<version> ( https://github.com/trick77/reworm )`. Every import HTTP
  response cached on disk (`data/cache/`, ignored); a cold full import runs ~1 h, a rerun minutes.
- Hand fixes: `data/overrides.json`, not YAML: go-yaml has 543 stars (2026-11), under the dependency bar.
- Apple `songs?filter[isrc]` answers max 25 per ISRC, no next/offset (2026-11-03): a hit's original album drowns in
  compilations, so the import also searches the MusicBrainz album by name. Apple back-dates compilation tracks to
  the original year: the album name decides "original", not the date.
- Runtime talks to Apple Music only (previews, covers); Last.fm, MusicBrainz, chart sites are import-only.

## Apple Music
- Access is unofficial: the web player's bearer token scraped from its JS bundle, renewed before expiry. Can break
  any time; previews are 90 s AAC starting near the chorus. Client and token source are github.com/trick77/toolkit's
  applemusic, shared with loom's tunewire: a change there goes to toolkit, not a copy here.
