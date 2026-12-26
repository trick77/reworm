# Reworm HTTP API (v1) — shared by backend and UI

JSON over HTTP. Live party state over SSE (kit/sse). Every path here is app-relative: under `PUBLIC_PATH`
(`/reworm`) the server answers `/reworm/api/…`, and a root-relative path in a response (`coverUrl`, a dev
`previewUrl`, a path-only pair `url`) gets the same prefix from the client; absolute URLs are final. Only the probes
(`/healthz`, `/readyz`) stay at the host's root. Cookies: device session `reworm_device` (kit/auth Sessions, path
`<PUBLIC_PATH>/`, 1 year, claim = device id, checked against `devices` on every request, so a removed device is
signed out at once), room guest session `reworm_guest` (12 h, path `<PUBLIC_PATH>/api/rooms/`, claim = player id +
room code) and room host session `reworm_host` (12 h, renewed by every host call, path `<PUBLIC_PATH>/api/rooms`,
claim = host id + room code). All times are server
unix milliseconds. Errors: `{ "error": "<code>", "message": "<text>" }` with a proper status; kit's own refusals carry
`error` only: 400 `malformed request` (body does not parse), 413 `request body too large`, 429 `rate limited` (with
`Retry-After`).

## Profiles, devices, pairing
- `GET  /api/me` → `{ profile: {id,name,avatar,admin}, device: {id,label} }` | 401 `unauthorized` (not paired). Renews the
  device cookie (365 days): the UI asks on every start, so only a device unused for a year is signed out.
- Every paired-only route answers a device without a profile 401 `unauthorized`, or 401 `setup_pending` while no
  profile exists yet (the setup link below is unused; never carries the token).
- `POST /api/setup` `{token, name, avatar}` → 201 + `/api/me` body. First device of a fresh server: the one-time
  token is printed in the server log on boot (`/setup/<token>` link) while no profile exists. Sets the cookie; that
  profile is the admin. 403 `invalid_token`, 410 `setup_done` once a profile exists.
- `POST /api/profiles` `{name, avatar, leave?}` → 201 + `/api/me` body, sets the cookie: anyone makes their own
  profile (never admin). 401 `setup_pending` while no profile exists (only the setup link makes the first, the
  admin). A browser already paired drops its old device row (`leave` below). Own limit per client address: 10
  profiles made, then 10 an hour, and server-wide 30, then 30 an hour (an IPv6 caller rotates /64s); refusals do
  not count (a party behind one router makes its profiles at once).
  Profiles are private: no list of them, no switching between them; another device reaches one only with its
  device code.
- Leaving a profile (a new profile, or a code of another profile, on a paired browser): its last device leaving
  would strand it, so 409 `last_device` unless `leave: true`, which deletes that profile with its progress. The
  admin's last device never leaves: 409 `last_admin`.
- `PATCH /api/me` `{name?, avatar?}` → `/api/me` body. Names: 1–24 printable characters (400 `invalid_name`).
- `GET  /api/devices` → `[{id,label,lastSeen,current}]` (this profile's devices, last seen first; `lastSeen` is
  refreshed at most every 5 min); `DELETE /api/devices/{id}` → 204 (own profile's devices; the admin: any). Removing
  the current device clears its cookie. A profile's last device stays: 409 `last_device` (`last_admin` for the
  admin), removing it would strand the profile.
- `POST /api/pair` `{kind: "device"}` → 201 `{code: "H4K9QZ", url: "https://<host><path>/pair/H4K9QZ", expiresAt}`
  (5 min, single use; alphabet without 0/O/1/I; rate-limited per client address). `url` is absolute only when the
  server has `PUBLIC_FQDN`; otherwise it is the path `/pair/<code>` and the client prefixes its origin and base (never
  built from the request's Host header).
- `POST /api/pair/claim` `{code, leave?}` → 201 + `/api/me` body, sets the cookie: adds this device to the code's
  profile. A browser already paired drops its old device row (`leave` above; a refusal leaves the code usable). 404
  `invalid_code` (wrong, used or expired). Rate-limited.
- avatar = one of: vinyl cassette boombox mic worm disco guitar drum note keys speaker jukebox (400 `invalid_avatar`)
- Device label is guessed from the User-Agent: iPhone, iPad, Android, Mac, Windows, Chromebook, Linux, Browser.

## Decks
- `GET /api/decks` → `{ sets: [{id,name,count,from,to}], categories: [{id,name,count}], genres: [{id,name,count}] }`
  (active songs only). Ids are the import's slugs (`essentials`, `mega-mix`, `number-ones`, `pop`, …); names and
  order come from the backend's list, unknown slugs title-cased after them.
- deck selector object used below: `{ sets: [ids], categories: [ids], genres: [ids], from: 1900, to: 2025 }` — songs in
  any listed set ∪ category ∪ genre (all three empty = every song), with a year in [from, to] (defaults 1900 and the
  current year; at most 100 ids). The genre `general` stands for every song: alone it selects them all, beside other
  ids it is ignored.
- `GET /api/covers/{songId}?v={version}` → image (server fetches the stored cover_url on first use — Apple `{w}x{h}`
  at 600x600, or the CAA URL, redirects followed — caches it under `BACKEND_DATA_DIR/covers/`); 404 → UI draws
  the placeholder (no cover, or the fetch failed). Use the `coverUrl` a reveal sends, never build one: `version`
  names the cover (hash of the URL fetched), so a cover a re-import changes is a new link. With the current version
  `Cache-Control: public, max-age=31536000, immutable`; an old or missing one gets `no-cache`. `ETag` is the
  version; `If-None-Match` with it → 304. Covers no song names any more are removed at boot.

## Party rooms (main feature)
- `POST /api/rooms` (anyone, no profile) `{mode: "years"|"buzzer", deck, toWin: 10, clip: {length: 20, start:
  "chorus"|"random"}, difficulty: "easy"|"medium"|"hard"}` → 201 `{code: "K7Q4"}` + host cookie (`reworm_host`,
  12 h, path `/api/rooms`: the host id and the room code). Every field optional (defaults as shown; toWin 1–50, clip
  length 5–60 s). 400 `invalid_settings`, 503 `too_many_rooms` past 200 open rooms. Own limit per client
  address: 30 rooms opened, then 30 an hour (429); refusals do not count.
  One room per host: a browser holding a host cookie keeps its host id, and its new room ends its earlier one,
  whatever its phase (its players get 404). A paired device's room orders the deck by that profile's played
  history (last 90 days at the back) and adds its rounds to it; without a profile no history is read or kept. The
  UI resumes its own room (`hosting`) before it creates one.
- Codes are 4 symbols, case-insensitive. A room expires after 2 h without any action. Every room route meters
  unknown codes per client address (20, then 10 a minute; 429), so codes cannot be guessed cheaply; a known room
  costs nothing there. Reads (`GET` state, events, me) are limited to 5/s per address (burst 60).
- `GET  /api/rooms/{code}` → `RoomState` (snapshot; also used after SSE reconnect) | 404 `unknown_room`
- `GET  /api/rooms/{code}/events` → SSE, event `state` with the full `RoomState` on every change, the current one
  first (small payload; simplest correct). Event `ping` (empty data) after 10 s of silence: a named event, not a
  comment, because the client watches the stream for silence and EventSource hides comments. 503
  `too_many_streams` past 64 per room or 12 per client address (a party shares one router). A browser that is
  neither paired nor holds a guest cookie for the room gets one with the stream; joining later on that cookie makes
  the open stream count as the player's connection (`connected`). `nextClip` is resolved in the background after
  start/next and arrives with a later `state` event.
  `?sid=` (≤ 64 chars, random) names the stream for a later `wait` to end.
- `GET  /api/rooms/{code}/wait?after={seq}&cut={sid}` → `RoomState`, the long poll a client falls back to when a
  proxy buffers the stream (TLS inspection: the 200 passes, events don't, or late). Answers at once when the room
  is past `after` (or `after` is missing), else on the next change, else unchanged after 20 s. `cut` ends the
  stream of that `sid` opened from the same address: the proxy holds it open on the server, a slot of the cap, and
  may have swallowed the guest cookie it carried. An answered poll counts as the connection for 30 s. Cookie and
  503 `too_many_streams` as `events`; its own limit, 20/s per address (burst 120): every change answers every held
  poll at once, and an office's NAT puts the whole party behind one address.
- `GET  /api/rooms/{code}/host` → `{host}`: whether this browser's host cookie hosts the room (renews it when it
  does). The UI shows host controls and resumes its saved room (`hosting`) only on its word.
- `GET  /api/rooms/{code}/me` → `{playerId}` the guest cookie or paired profile plays as | 401 `not_in_room` (no
  session for this room) | 403 `kicked`. The pad asks this instead of trusting its own storage.
- `POST /api/rooms/{code}/join` `{name, avatar}` → guest cookie, `{playerId}` (paired profiles join with their
  profile, body optional; max 8 players, 409 `room_full`). The same cookie or profile joining again gets the same
  player (reconnect). A player joining during a round is `late` and plays from the next round. A kicked player or
  profile cannot rejoin the room (403 `kicked`). Rate-limited.
- `POST /api/rooms/{code}/leave` → `{accepted: true}`: the guest cookie's or profile's player leaves, in any phase (a
  running round is settled as after a kick; after the game they stay in the final standings until the lobby). Not
  a kick: joining again plays as a new player (new id) with 0 points. A game nobody is left in (leave or kick) goes
  back to the lobby. 401 `not_in_room`, 403 `kicked`.
- host only (the host cookie of this room; 403 `not_host` otherwise), each answers the new `RoomState`:
  `POST …/start` (lobby; 409 `no_players`, 422 `deck_empty`), `…/next` (after a result; no song left → `over`),
  `…/pause` / `…/resume` (during a round; paused time extends every deadline), `…/rematch` (over → lobby, scores 0),
  `…/abort` (any phase but the lobby → lobby, same players, scores 0),
  `…/kick {playerId}` (for the room's lifetime; during a pause the round is settled on resume), `…/settings {…same
  as create}` (lobby only). Wrong phase → 409 `wrong_phase`.
- years mode: `POST …/answer {round, choice: "earlier"|"exact"|"later"}` → `{accepted: true}`; correctness only via state
- buzzer mode: `POST …/buzz {round}`, `POST …/reveal {round}`, `POST …/judge {round, points: 0|1|2}` → `{accepted: true}`
- Every press also takes `startedAt` (the round's, ms; 0 or missing = unchecked): round numbers restart with every
  game, so a late press from an ended game's round 1 must not take the next game's round 1.
- Player actions are rate-limited per client address (generous: a party shares one router). Refusals: 401
  `not_in_room` (no guest cookie / profile player for this room — never silent), 403 `kicked`, 409 `wrong_mode`,
  `wrong_round` (not the running round, another game's round of that number, or over), `already_answered`, `already_buzzed`, `late` (joined mid-round),
  `wrong_phase` (paused, or the countdown before the round).
- `start`, `next` and training need preview URLs: 503 `previews_unavailable` while no preview source is configured
  or when it fails (retry); a song the source has no preview for is skipped.

### RoomState
```
{ code, seq, now, mode, phase: "lobby"|"countdown"|"playing"|"buzzed"|"judging"|"result"|"paused"|"over",
  pausedFrom?: "playing"|"buzzed"|"judging",   // only while paused: the phase the pause froze
  toWin,
  settings: {deck, clip, difficulty},
  players: [{ id, name, avatar, score, connected, state: "thinking"|"out"|"late"|"buzzed"|"answered" }],
  round: null | {
    n, startedAt, endsAt,                    // clip + 15 s answer window from startedAt; paused time extends endsAt
    proposedYear,                            // years mode only
    clip: { previewUrl, from, length },      // the stage plays this; pads never play audio
    buzz: null | { playerId, at, answerEndsAt },        // buzzer mode: clip+timer paused, 10 s to say it
    revealVotes: [playerIds],                // buzzer: buzzer + one other must press Reveal
    judgeVotes: { [playerId]: 0|1|2 },       // buzzer: buzzer + one other must agree; tie → rest of room
    judgeEndsAt: null | ms,                  // buzzer: from the reveal on, when the votes so far decide (20 s)
    result: null | { song: {id, artist, title, year, coverUrl}, winnerId, winnerMs, points,
                     photoFinish: [{ playerId, deltaMs }] }   // later presses within 1 s
  },
  nextClip: null | { previewUrl, from, length } }  // prefetch for the stage
```
- `seq` grows by one with every change of the room: keep the state with the highest, drop older snapshots/events.
  `now` is the server clock (unix ms) when the state was written: clients derive their clock offset for countdowns.
- Every round opens with `countdown`: 3 s of 3, 2, 1 on every screen, `startedAt` still ahead. At `startedAt` the
  room turns `playing` and the stage starts the clip (by the server clock, not on that event). Answers, buzzes and
  pause answer `wrong_phase` during it; a player joining then plays the round.
- `winnerMs` is the winning press (years: the answer, buzzer: the buzz) in ms after `startedAt`, paused time left
  out; null without a winner.
- No host id: every player gets the state, and profiles are private. `connected` = the player has an event stream
  open or long-polled within 30 s. `clip.from` is seconds into
  the 90 s preview (0 for `chorus`). `coverUrl` is `/api/covers/{id}?v={version}` or null. `winnerId` is null when nobody scored.
  `nextClip` is null when the deck has nothing left. `round` stays after the result (and in `over`) until the next one.
- `answered` = gave a correct answer (years); `out` = wrong answer this round (years); `late` = joined mid-round,
  plays from the next round.

Rules: years mode — first CORRECT answer scores 1 (+1 if "exact" and right), wrong → that player "out"
for the round (stage shows ✕, never the choice), round ends on first correct / all out / timer. Buzzer — first buzz
pauses; buzzer + one other press Reveal (a room of one: the buzzer alone), or the 10 s answer window ends → phase
`judging`, and from here `round.result` already carries the song with `points: 0`, `winnerId: null`; buzzer + one other
judge 2/1/0 alike → that; else once everyone voted (or 20 s after the reveal) the lower median of the votes decides, so
the others break the tie (2 players disagreeing → the lower vote). 0 points → no winner. One buzz per round; nobody in
15 s → reveal, 0 points. Photo finish: server keeps a 1 s window after the decisive press, by arrival time on the
server; years: other correct answers only; buzzer: all buzzes; < 50 ms shown as "photo finish". First to `toWin` →
"over" (the last result stays in `round`). The song (artist/title/year) is never sent before `result` exists.

## Training (side feature)
- `POST /api/train/sessions` `{deck, mode: "years"|"pin", difficulty, clip, length, songIds?}` → 201 `{id, card}`
  (paired device; length 1–50, default 10). Filled to `length` with songs that have a preview; 422
  `deck_empty` only when none has. `songIds` (≤ 50, e.g. a summary's misses) drills those songs instead of the deck;
  length defaults to their count, unknown ids are skipped.
- `GET  /api/train/sessions/{id}` → `{id, index, total, card, stats, settings}` (resume; `card` null when done; `stats` =
  `{correct, answered, streak, learning}`; `settings` = the create body, defaults filled in; 404 `unknown_session`, also for another profile's)
- Training requests should carry `X-Timezone: <IANA zone>` (e.g. `Europe/Zurich`); the daily streak counts days in
  that zone, remembered on the profile (no or an invalid header: the stored zone, else UTC).
- Create tries at most 3 × length songs for previews (4 at a time).
- card = `{ id, retry, proposedYear?, clip: {previewUrl, from, length} }` (`proposedYear` in years mode only)
- `POST /api/train/sessions/{id}/answer` `{cardId, choice? | year?}` → `{correct, tier: "easy"|"clear"|"tight"|"exact",
  xp, song, next: card|null, nextError: null|"previews_unavailable"|"internal"}`. The answer is saved before
  the next card is readied: when that fails, `next` is null with `nextError` set — GET the session to retry. 409 `wrong_card` (not the current card), 409 `conflict` (answered twice at once).
  Pin mode: right within ±1 year; `tier` is how far the pin was. XP for a right answer: 30 exact, 20 within 2
  years (years mode: of the proposed year; pin: ±1), else 10. A first miss comes back 3 cards later with another year
  (`retry: true`, `total` grows).
- `GET  /api/train/sessions/{id}/summary` → `{correct, total, xp, bestStreak, byDecade: [{decade, ok, n}], misses:
  [{song, proposedYear, choice}]}` (`choice` the string in years mode, the pinned year (number) in pin mode, where
  `proposedYear` is null)
- `GET  /api/train/stats` → `{award: "bronze"|"silver"|"gold"|"platinum"|"diamond", xp, nextAt, mastered, learning,
  new, streakDays, decades: [{decade, accuracy}]}`. Awards at 0 / 250 / 750 / 1500 / 3000 XP; `nextAt` is the next
  one's XP, null at diamond. Mastered = three first-try hits in a row, each when the song was due (rests of 1, 3, 7,
  16, 35 days); a hit before it is due moves nothing; a miss sets a song back to learning, due at once. `streakDays` = consecutive days with an answer, 0 once a day was skipped. `accuracy` 0–1 over all answers.
