// Hosting: /host (creates or resumes this device's room, no profile needed) and /room/:code (the lobby, then the stage, on the host
// device). Home's Game night card leads here.
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { ApiError, backoff, transient, type Api } from "../../api/client";
import { appUrl, BASE } from "../../base";
import { toApiError, useApi, useAsync } from "../../api/context";
import type {
  ClipStart,
  Decks,
  Difficulty,
  RoomMode,
  RoomSettings,
  RoomState,
} from "../../api/types";
import { useRoom } from "../../api/useRoom";
import { unlockAudio } from "../../audio/unlock";
import { StageScale } from "../../components/AppShell";
import { Avatar } from "../../components/Avatar";
import { Button, Card, IconButton, Segmented } from "../../components/Controls";
import {
  allYears,
  defaultRoom,
  load,
  loadSettings,
  save,
} from "../../lib/prefs";
import {
  deckLabel,
  ErrorLine,
  Loading,
  Problem,
  QrCode,
  Screen,
  ScreenHead,
} from "../common";
import { DeckPicker } from "../DeckPicker";
import { Stage } from "./Stage";

// One room creation at a time: StrictMode's double effect and a double tap must not open two rooms.
let creating: Promise<{ code: string }> | null = null;

function openRoom(api: Api, decks: Decks): Promise<{ code: string }> {
  creating ??= (async () => {
    const hosting = load<string>("hosting");
    if (hosting) {
      try {
        const s = await api.room(hosting);
        // only a room the server still has this browser host (its host cookie) is resumed
        if (s.phase !== "over" && (await api.roomHost(s.code)))
          return { code: s.code };
      } catch (e) {
        // only a room that is gone gets replaced; any other failure must not open a second one
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
    }
    const first = decks.sets[0]?.id;
    const settings =
      loadSettings<RoomSettings>("room") ??
      defaultRoom(allYears({ sets: first ? [first] : [] }));
    const r = await api.createRoom(settings);
    save("hosting", r.code);
    return r;
  })().finally(() => {
    creating = null;
  });
  return creating;
}

export function Host() {
  const api = useApi();
  const [, go] = useLocation();
  const decks = useAsync("decks", () => api.decks());
  const [failed, setFailed] = useState<{ e: ApiError; try: number } | null>(
    null,
  );
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!decks.data) return;
    let live = true;
    openRoom(api, decks.data).then(
      (r) => live && go(`/room/${r.code}`, { replace: true }),
      (e: unknown) => live && setFailed({ e: toApiError(e), try: attempt }),
    );
    return () => {
      live = false;
    };
  }, [api, decks.data, go, attempt]);
  const error = decks.error ?? (failed?.try === attempt ? failed.e : null);
  const retry = () => {
    if (decks.error) decks.reload();
    else setAttempt((n) => n + 1);
  };
  return (
    <Screen>
      <ScreenHead back="/" title="Host a game" />
      {error ? <Problem error={error} retry={retry} /> : <Loading />}
    </Screen>
  );
}

const roomSettings = (s: RoomState): RoomSettings => ({
  mode: s.mode,
  toWin: s.toWin,
  deck: s.settings.deck,
  clip: s.settings.clip,
  difficulty: s.settings.difficulty,
});

// echoes: the server's settings hold every pending change.
const echoes = (server: RoomSettings, pending: Partial<RoomSettings>) =>
  (Object.keys(pending) as (keyof RoomSettings)[]).every(
    (k) => stable(server[k]) === stable(pending[k]),
  );

// stable: JSON with object keys sorted, so the server's key order doesn't matter.
const stable = (v: unknown): string =>
  JSON.stringify(v, (_, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : 1,
          ),
        )
      : x,
  );

const clipStarts: Record<ClipStart, string> = {
  chorus: "Chorus",
  random: "Random",
};
const difficulties: Record<Difficulty, string> = {
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
};
const options = <T extends string>(labels: Record<T, string>) =>
  (Object.keys(labels) as T[]).map((value) => ({
    value,
    label: labels[value],
  }));

// Hosting: whether this browser hosts the room. "asking": the first ask is out; "retrying": it failed.
type Hosting = "host" | "guest" | "asking" | "retrying";

// useHosting is the server's word on who hosts (its host cookie), never this device's storage. A transient failure
// is asked again with the backoff: one lost request must not take the host's controls until a reload.
function useHosting(code: string): Hosting {
  const api = useApi();
  const [is, setIs] = useState<{ code: string; hosting: Hosting } | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const ask = () =>
      api.roomHost(code).then(
        (host) => live && setIs({ code, hosting: host ? "host" : "guest" }),
        (e: unknown) => {
          if (!live) return;
          if (!transient(toApiError(e)))
            return setIs({ code, hosting: "guest" });
          setIs({ code, hosting: "retrying" });
          timer = setTimeout(() => void ask(), backoff(attempt++));
        },
      );
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, code]);
  return is?.code === code ? is.hosting : "asking";
}

function Lobby({ state, hosting }: { state: RoomState; hosting: Hosting }) {
  const host = hosting === "host";
  const api = useApi();
  const decks = useAsync(host ? "decks" : null, () => api.decks());
  const [error, setError] = useState<ApiError | null>(null);
  const [picking, setPicking] = useState(false);
  const [more, setMore] = useState(false);
  // pending: the user's changes not yet echoed by the server. They stay on top of every newer room
  // state (a player joining) until the server's settings carry them; a refused change drops them.
  const [pending, setPending] = useState<Partial<RoomSettings> | null>(null);
  const server = roomSettings(state);
  const open = pending != null && !echoes(server, pending);
  const cur = open ? { ...server, ...pending } : server;
  const change = (patch: Partial<RoomSettings>) => {
    const next = { ...cur, ...patch };
    const p = { ...(open ? pending : {}), ...patch };
    setPending(p);
    save("room", next);
    api.roomSettings(state.code, next).catch((e: unknown) => {
      setPending((cur) => (cur === p ? null : cur));
      setError(toApiError(e));
    });
  };
  const start = () => {
    unlockAudio(); // inside the tap: the stage plays every round's clip without another one
    setError(null);
    api
      .host(state.code, "start")
      .catch((e: unknown) => setError(toApiError(e)));
  };
  const n = state.players.length;
  const years = cur.mode === "years";
  // difficulty only plays in years mode
  const summary = [
    `First to ${cur.toWin}`,
    `${cur.clip.length} s`,
    clipStarts[cur.clip.start],
    ...(years ? [difficulties[cur.difficulty]] : []),
  ].join(" · ");
  return (
    <Screen
      footer={
        host && (
          <Button icon="play" disabled={n === 0} onClick={start}>
            Start game · {n} {n === 1 ? "player" : "players"}
          </Button>
        )
      }
    >
      <ScreenHead back="/" title="Host a game" />
      <div className="cols">
        <div className="col center">
          <div className="label center">Join on your phone</div>
          <QrCode value={appUrl(`/join/${state.code}`)} />
          <div className="sub" style={{ marginTop: 12 }}>
            or open <b className="paper">{window.location.host + BASE}</b> and
            type
          </div>
          <div className="num room-code" aria-label="Room code">
            {state.code}
          </div>
          {host && (
            <div className="sub" style={{ fontSize: 13, marginTop: 6 }}>
              This screen plays the music. Everyone answers on their phone, you
              too.
            </div>
          )}
        </div>
        <div className="col">
          <div className="label">Players · {n}</div>
          <Card style={{ padding: "6px 14px" }}>
            {state.players.map((p) => (
              <div className="set-row" key={p.id}>
                <div className="row">
                  <Avatar avatar={p.avatar} alt="" />
                  <b>{p.name}</b>
                </div>
                <div className="row" style={{ gap: 12 }}>
                  <span className="row sub" style={{ gap: 6, fontSize: 12 }}>
                    <i
                      className="ok-dot"
                      style={
                        p.connected ? undefined : { background: "var(--faint)" }
                      }
                    />
                    {p.connected ? "ready" : "away"}
                  </span>
                  {host && (
                    <IconButton
                      icon="x"
                      label={`Remove ${p.name}`}
                      style={{ width: 32, height: 32 }}
                      onClick={() => {
                        api
                          .kick(state.code, p.id)
                          .catch((e: unknown) => setError(toApiError(e)));
                      }}
                    />
                  )}
                </div>
              </div>
            ))}
            <div className="set-row sub" style={{ fontSize: 13 }}>
              {n >= 8 ? "Full" : "Waiting for more…"} <span>up to 8</span>
            </div>
          </Card>
          <ErrorLine message={error?.message} />
          {host && (
            <>
              <div className="label">Mode</div>
              <Segmented<RoomMode>
                label="Mode"
                value={cur.mode}
                onChange={(mode) => change({ mode })}
                options={[
                  { value: "years", label: "Earlier / Later" },
                  { value: "buzzer", label: "Buzzer" },
                ]}
              />
              <div className="sub" style={{ fontSize: 12.5, marginTop: 8 }}>
                {years
                  ? "A year is shown; the fastest right Earlier, Spot on or Later takes the round."
                  : "First buzz stops the clip; say artist + title, the room judges 2 / 1 / 0."}
              </div>
              <div className="label">Game</div>
              <Card style={{ padding: "4px 16px" }}>
                <div className="set-row">
                  <div style={{ minWidth: 0 }}>
                    <div>Songs</div>
                    <div className="m">{deckLabel(cur.deck, decks.data)}</div>
                  </div>
                  <button
                    type="button"
                    className="link"
                    onClick={() => setPicking((v) => !v)}
                  >
                    {picking ? "Done" : "Change"}
                  </button>
                </div>
                {picking && decks.data && (
                  <div style={{ padding: "4px 0 14px" }}>
                    <DeckPicker
                      decks={decks.data}
                      deck={cur.deck}
                      hints={false}
                      onChange={(deck) => change({ deck })}
                    />
                  </div>
                )}
                <button
                  type="button"
                  className="set-row more"
                  aria-expanded={more}
                  onClick={() => setMore((v) => !v)}
                >
                  <span style={{ minWidth: 0 }}>
                    More options
                    {!more && <span className="m">{summary}</span>}
                  </span>
                  <span className="link">{more ? "Done" : "Change"}</span>
                </button>
                {more && (
                  <>
                    <div className="set-row">
                      <div>First to</div>
                      <Segmented
                        label="First to"
                        value={String(cur.toWin)}
                        onChange={(v) => change({ toWin: +v })}
                        options={[5, 10, 15].map((v) => ({
                          value: String(v),
                          label: `${v}`,
                        }))}
                      />
                    </div>
                    <div className="set-row">
                      <div>Clip</div>
                      <Segmented
                        label="Clip length"
                        value={String(cur.clip.length)}
                        onChange={(v) =>
                          change({ clip: { ...cur.clip, length: +v } })
                        }
                        options={[10, 20, 30].map((v) => ({
                          value: String(v),
                          label: `${v} s`,
                        }))}
                      />
                    </div>
                    <div className="set-row">
                      <div>Clip start</div>
                      <Segmented
                        label="Clip start"
                        value={cur.clip.start}
                        onChange={(start) =>
                          change({ clip: { ...cur.clip, start } })
                        }
                        options={options(clipStarts)}
                      />
                    </div>
                    {years && (
                      <div className="set-row">
                        <div>Difficulty</div>
                        <Segmented
                          label="Difficulty"
                          value={cur.difficulty}
                          onChange={(difficulty) => change({ difficulty })}
                          options={options(difficulties)}
                        />
                      </div>
                    )}
                  </>
                )}
              </Card>
            </>
          )}
          {!host && (
            <div className="sub" style={{ marginTop: 12, fontSize: 13 }}>
              {hosting === "guest"
                ? "The host's device starts the game."
                : "Checking who hosts…"}
            </div>
          )}
        </div>
      </div>
    </Screen>
  );
}

export function Room({ code }: { code: string }) {
  const { state, error, live } = useRoom(code);
  const hosting = useHosting(code);
  const [, go] = useLocation();
  // a 404 ends the room even when a state was showing
  if (error && (error.status === 404 || !state))
    return (
      <Screen>
        <ScreenHead back="/" title="Host a game" />
        {error.status === 404 ? (
          <Card style={{ marginTop: 18 }} role="alert">
            <div style={{ fontWeight: 700 }}>Room {code} is gone</div>
            <div className="sub" style={{ fontSize: 13, margin: "4px 0 12px" }}>
              Rooms close after a while without play.
            </div>
            <Button
              small
              variant="sky"
              icon="party"
              onClick={() => {
                save("hosting", null);
                go("/host");
              }}
            >
              Host a new game
            </Button>
          </Card>
        ) : (
          <Problem error={error} />
        )}
      </Screen>
    );
  if (!state || hosting === "asking")
    return (
      <Screen>
        <Loading />
      </Screen>
    );
  if (state.phase === "lobby") return <Lobby state={state} hosting={hosting} />;
  return (
    <StageScale>
      <Stage state={state} host={hosting === "host"} live={live} />
    </StageScale>
  );
}
