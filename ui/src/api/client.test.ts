import {
  ApiError,
  backoff,
  BACKOFF_MS,
  browserEnv,
  HttpApi,
  LAG_MS,
  HOST_TIMEOUT_MS,
  POLL_TIMEOUT_MS,
  PROBE_MS,
  RESUME_MS,
  transient,
  WATCHDOG_MS,
  type EventSourceLike,
  type HttpEnv,
} from "./client";
import { secondsLeft, serverNow, syncServerClock } from "./clock";
import type { RoomState } from "./types";

type Call = {
  url: string;
  method: string;
  body?: unknown;
  headers?: Record<string, string>;
};

function fetchStub(reply: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const c: Call = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(init.body as string) : undefined,
      headers: init?.headers as Record<string, string> | undefined,
    };
    calls.push(c);
    return reply(c);
  });
  return { fetch, calls };
}

class FakeES implements EventSourceLike {
  static all: FakeES[] = [];
  url: string;
  closed = false;
  private ls = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(url: string) {
    this.url = url;
    FakeES.all.push(this);
  }
  addEventListener(type: string, f: (e: MessageEvent) => void) {
    this.ls.set(type, [...(this.ls.get(type) ?? []), f]);
  }
  close() {
    this.closed = true;
  }
  fire(type: string, data?: unknown) {
    const e = {
      data: typeof data === "string" ? data : JSON.stringify(data),
    } as MessageEvent;
    (this.ls.get(type) ?? []).forEach((f) => f(e));
  }
}

const apiWith = (fetch: HttpEnv["fetch"]) =>
  new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });

const state = (phase: RoomState["phase"], n = 0, seq = 1): RoomState => ({
  code: "K7Q4",
  seq,
  now: 0,
  mode: "years",
  phase,
  toWin: 10,
  settings: {
    deck: { sets: [], categories: [], genres: [], from: 1900, to: 2025 },
    clip: { length: 20, start: "chorus" },
    difficulty: "medium",
  },
  players: [],
  round: n
    ? {
        n,
        startedAt: 0,
        endsAt: 0,
        clip: { previewUrl: "u", from: 0, length: 20 },
        buzz: null,
        revealVotes: [],
        judgeVotes: {},
        judgeEndsAt: null,
        result: null,
      }
    : null,
  nextClip: null,
});

beforeEach(() => {
  FakeES.all = [];
});

describe("HttpApi calls", () => {
  it("sends JSON and parses JSON", async () => {
    const { fetch, calls } = fetchStub(() => Response.json({ code: "K7Q4" }));
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    expect(await api.createRoom({} as never)).toEqual({ code: "K7Q4" });
    expect(calls[0]).toMatchObject({
      url: "/api/rooms",
      method: "POST",
      body: {},
    });
  });

  it("turns error bodies into ApiError with the server's code", async () => {
    const { fetch } = fetchStub(() =>
      Response.json(
        { error: "room_full", message: "room is full" },
        { status: 409 },
      ),
    );
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    const e = await api
      .joinRoom("K7Q4", { name: "Mia", avatar: "mic" })
      .catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({
      status: 409,
      code: "room_full",
      message: "room is full",
    });
  });

  it("words a rate limit, and turns a cut-off body into a network error", async () => {
    const { fetch } = fetchStub(() =>
      Response.json({ error: "rate limited" }, { status: 429 }),
    );
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    await expect(api.pair()).rejects.toMatchObject({
      status: 429,
      message: "Too many tries. Wait a moment and try again.",
    });
    const cut = {
      ok: true,
      status: 200,
      text: () => Promise.reject(new TypeError("aborted")),
    } as unknown as Response;
    const api2 = apiWith(() => Promise.resolve(cut));
    await expect(api2.decks()).rejects.toMatchObject({
      status: 0,
      code: "network",
    });
  });

  it("asks the room for this browser's player, null when it has none", async () => {
    let reply = Response.json({ playerId: "pl1" });
    const { fetch, calls } = fetchStub(() => reply);
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    expect(await api.roomMe("K7Q4")).toBe("pl1");
    expect(calls[0].url).toBe("/api/rooms/K7Q4/me");
    reply = Response.json({ error: "not_in_room" }, { status: 401 });
    expect(await api.roomMe("K7Q4")).toBeNull();
    reply = Response.json({ error: "unknown_room" }, { status: 404 });
    expect(await api.roomMe("K7Q4")).toBeNull();
    // an empty or non-JSON success body: no player, not a crash
    reply = new Response(null, { status: 200 });
    expect(await api.roomMe("K7Q4")).toBeNull();
    reply = new Response("<html>", { status: 200 });
    expect(await api.roomMe("K7Q4")).toBeNull();
    // kicked: the pad says why instead of offering the form as if nothing happened
    reply = Response.json({ error: "kicked" }, { status: 403 });
    await expect(api.roomMe("K7Q4")).rejects.toMatchObject({ code: "kicked" });
    reply = Response.json({ error: "boom" }, { status: 500 });
    await expect(api.roomMe("K7Q4")).rejects.toMatchObject({ status: 500 });
  });

  it("asks the room whether this browser hosts it", async () => {
    let reply = Response.json({ host: true });
    const { fetch, calls } = fetchStub(() => reply);
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    expect(await api.roomHost("K7Q4")).toBe(true);
    expect(calls[0].url).toBe("/api/rooms/K7Q4/host");
    reply = Response.json({ host: false });
    expect(await api.roomHost("K7Q4")).toBe(false);
    reply = new Response(null, { status: 200 });
    expect(await api.roomHost("K7Q4")).toBe(false);
  });

  it("names a non-JSON error by its status", async () => {
    const { fetch } = fetchStub(
      () => new Response("<html>bad gateway", { status: 502 }),
    );
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    await expect(api.me()).rejects.toMatchObject({
      status: 502,
      code: "http_502",
    });
  });

  it("reports an unreachable server as status 0", async () => {
    const fetch = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    await expect(api.decks()).rejects.toMatchObject({
      status: 0,
      code: "network",
    });
  });

  it("reads the version, and refuses a body without one", async () => {
    let body: unknown = { version: "1.2.3" };
    const { fetch } = fetchStub(() => Response.json(body));
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    expect(await api.version()).toBe("1.2.3");
    body = {};
    await expect(api.version()).rejects.toMatchObject({ code: "bad_response" });
  });

  it("maps every endpoint to the contract's path and method", async () => {
    const { fetch, calls } = fetchStub(
      () => new Response(null, { status: 204 }),
    );
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    await api.setup({ token: "t", name: "Jan", avatar: "vinyl" });
    await api.createProfile({ name: "Mia", avatar: "mic" });
    await api.updateMe({ avatar: "mic" });
    await api.devices();
    await api.removeDevice("d 1");
    await api.pair();
    await api.claimPair({ code: "H4K9QZ" });
    await api.room("K7Q4");
    await api.host("K7Q4", "next");
    await api.kick("K7Q4", "pl1");
    await api.roomSettings("K7Q4", {} as never);
    const r3 = { n: 3, startedAt: 1700 };
    await api.answer("K7Q4", r3, "later");
    await api.buzz("K7Q4", r3);
    await api.reveal("K7Q4", r3);
    await api.judge("K7Q4", r3, 2);
    await api.leaveRoom("K7Q4");
    await api.startTraining({} as never);
    await api.trainSession("t1");
    await api.trainAnswer("t1", { cardId: "c1", year: 1984 });
    await api.trainSummary("t1");
    await api.trainStats();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/setup",
      "POST /api/profiles",
      "PATCH /api/me",
      "GET /api/devices",
      "DELETE /api/devices/d%201",
      "POST /api/pair",
      "POST /api/pair/claim",
      "GET /api/rooms/K7Q4",
      "POST /api/rooms/K7Q4/next",
      "POST /api/rooms/K7Q4/kick",
      "POST /api/rooms/K7Q4/settings",
      "POST /api/rooms/K7Q4/answer",
      "POST /api/rooms/K7Q4/buzz",
      "POST /api/rooms/K7Q4/reveal",
      "POST /api/rooms/K7Q4/judge",
      "POST /api/rooms/K7Q4/leave",
      "POST /api/train/sessions",
      "GET /api/train/sessions/t1",
      "POST /api/train/sessions/t1/answer",
      "GET /api/train/sessions/t1/summary",
      "GET /api/train/stats",
    ]);
    expect(calls[1].body).toEqual({ name: "Mia", avatar: "mic" });
    expect(calls[5].body).toEqual({ kind: "device" });
    expect(calls[11].body).toEqual({
      round: 3,
      startedAt: 1700,
      choice: "later",
    });
    expect(calls[12].body).toEqual({ round: 3, startedAt: 1700 });
    expect(calls[14].body).toEqual({ round: 3, startedAt: 1700, points: 2 });
    // training calls carry the time zone, the others don't
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const c of calls.slice(16)) expect(c.headers?.["X-Timezone"]).toBe(tz);
    expect(calls[3].headers).toBeUndefined();
  });
});

describe("retries", () => {
  it("backs off 1, 2, 4 … s up to 10 s, and retries only what may pass next time", () => {
    expect([0, 1, 2, 3, 4, 9].map(backoff)).toEqual([
      1000, 2000, 4000, 8000, 10_000, 10_000,
    ]);
    const e = (status: number) => new ApiError(status, "x", "x");
    expect([0, 429, 500, 503].map((s) => transient(e(s)))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([400, 401, 403, 404, 409, 410].some((s) => transient(e(s)))).toBe(
      false,
    );
  });
});

describe("server clock", () => {
  it("counts down by the server's time once a state carried `now`", () => {
    const local = Date.now();
    expect(secondsLeft(local + 10_000, local)).toBe(10);
    syncServerClock(local + 5_000, local); // the server is 5 s ahead
    expect(secondsLeft(serverNow() + 10_000)).toBe(10);
    expect(secondsLeft(local + 10_000)).toBeLessThanOrEqual(5);
    syncServerClock(Date.now());
    expect(secondsLeft(local - 1_000)).toBe(0);
  });
});

describe("HttpApi.subscribeRoom", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    syncServerClock(Date.now()); // the states here say now: 0
  });

  it("takes the snapshot, follows state events, and reconnects with a fresh snapshot", async () => {
    let snap = state("lobby");
    const { fetch, calls } = fetchStub(() => Response.json(snap));
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    const seen: string[] = [];
    const live: boolean[] = [];
    const stop = api.subscribeRoom("K7Q4", {
      onState: (s) => seen.push(`${s.phase}${s.round?.n ?? ""}`),
      onLive: (l) => live.push(l),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["lobby"]);
    const es = FakeES.all[0];
    expect(es.url).toMatch(/^\/api\/rooms\/K7Q4\/events\?sid=[0-9a-f]{32}$/);
    es.fire("open");
    es.fire("state", state("playing", 1, 2));
    es.fire("state", "{garbled");
    expect(seen).toEqual(["lobby", "playing1"]);

    // the stream drops: closed at once, reopened after the backoff with a new snapshot
    snap = state("result", 1, 3);
    es.fire("error");
    expect(es.closed).toBe(true);
    expect(live).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(BACKOFF_MS - 1);
    expect(FakeES.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeES.all).toHaveLength(2);
    expect(calls.filter((c) => c.url === "/api/rooms/K7Q4")).toHaveLength(2);
    expect(seen.at(-1)).toBe("result1");

    // a second drop without an event in between waits twice as long
    FakeES.all[1].fire("error");
    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    expect(FakeES.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    expect(FakeES.all).toHaveLength(3);

    stop();
    expect(FakeES.all[2].closed).toBe(true);
    FakeES.all[2].fire("error");
    FakeES.all[2].fire("state", state("over", 1, 9));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeES.all).toHaveLength(3);
    expect(seen.at(-1)).toBe("result1");
  });

  it("ends on a room that is gone: no reconnects, the stream closed", async () => {
    let gone = false;
    const { fetch, calls } = fetchStub(() =>
      gone
        ? Response.json({ error: "unknown_room" }, { status: 404 })
        : Response.json(state("playing", 1)),
    );
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    const onError = vi.fn();
    const onState = vi.fn();
    const stop = api.subscribeRoom("K7Q4", { onState, onError });
    await vi.advanceTimersByTimeAsync(0);
    expect(onState).toHaveBeenCalledTimes(1);
    gone = true;
    FakeES.all[0].fire("error");
    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 404 }),
    );
    expect(FakeES.all[1].closed).toBe(true);
    FakeES.all[1].fire("error");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeES.all).toHaveLength(2);
    expect(calls).toHaveLength(2);
    stop();
  });

  it("drops a state older than the last applied one", async () => {
    // the reconnect's snapshot (seq 5) lands after the stream's seq 6 and is dropped
    let snap: RoomState = { ...state("lobby"), seq: 1 };
    let release: () => void = () => {};
    const { fetch } = fetchStub(async () => {
      const s = snap;
      if (s.seq === 5) await new Promise<void>((r) => (release = r));
      return Response.json(s);
    });
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    const seen: string[] = [];
    const stop = api.subscribeRoom("K7Q4", {
      onState: (s) => seen.push(`${s.phase}${s.seq}`),
    });
    await vi.advanceTimersByTimeAsync(0);
    FakeES.all[0].fire("state", { ...state("playing", 1), seq: 3 });
    FakeES.all[0].fire("state", { ...state("lobby"), seq: 2 });
    snap = { ...state("playing", 1), seq: 5 };
    FakeES.all[0].fire("error");
    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    FakeES.all[1].fire("state", { ...state("result", 1), seq: 6 });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["lobby1", "playing3", "result6"]);
    stop();
  });

  it("takes the clock from a same-seq state without applying it again", async () => {
    const { fetch } = fetchStub(() => Response.json(state("lobby", 0, 4)));
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    const onState = vi.fn();
    const stop = api.subscribeRoom("K7Q4", { onState });
    await vi.advanceTimersByTimeAsync(0);
    expect(onState).toHaveBeenCalledTimes(1);
    const now = Date.now();
    FakeES.all[0].fire("state", { ...state("lobby", 0, 4), now: now + 7_000 });
    expect(onState).toHaveBeenCalledTimes(1);
    expect(serverNow() - Date.now()).toBeGreaterThan(6_900);
    // an older one sets nothing at all
    FakeES.all[0].fire("state", { ...state("lobby", 0, 3), now: now });
    expect(serverNow() - Date.now()).toBeGreaterThan(6_900);
    syncServerClock(Date.now());
    stop();
  });

  it("drops the first snapshot when a newer event beat it", async () => {
    let release: () => void = () => {};
    let first = true;
    const { fetch } = fetchStub(async () => {
      if (first) {
        first = false;
        await new Promise<void>((r) => (release = r));
      }
      return Response.json(state("lobby", 0, 1));
    });
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    const seen: string[] = [];
    const stop = api.subscribeRoom("K7Q4", {
      onState: (s) => seen.push(s.phase),
    });
    await vi.advanceTimersByTimeAsync(0);
    FakeES.all[0].fire("state", state("playing", 1, 2));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["playing"]);
    stop();
  });
});

describe("HttpApi.subscribeRoom behind a buffering proxy", () => {
  let hidden = false;
  beforeAll(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
  });
  afterAll(() => {
    delete (document as { hidden?: boolean }).hidden;
  });
  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
  });
  afterEach(() => {
    vi.useRealTimers();
    syncServerClock(Date.now());
  });
  const sidOf = (es: FakeES) =>
    new URL(es.url, "http://x").searchParams.get("sid")!;

  // wait answers /wait from a queue: each call takes the next state, or hangs until one is pushed.
  function waiter(snap: RoomState) {
    const queue: RoomState[] = [];
    let wake: (() => void) | null = null;
    const signals: AbortSignal[] = [];
    const { fetch, calls } = fetchStub(async (c) => {
      if (!c.url.includes("/wait")) return Response.json(snap);
      while (!queue.length) await new Promise<void>((r) => (wake = r));
      return Response.json(queue.shift());
    });
    const f = vi.fn((url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return fetch(url, init);
    });
    const push = (s: RoomState) => {
      queue.push(s);
      wake?.();
    };
    return { fetch: f, calls, push, signals };
  }
  const waits = (calls: Call[]) =>
    calls.filter((c) => c.url.includes("/wait")).map((c) => c.url);

  it("falls back to long polling when the first state misses the probe, also without `open`", async () => {
    const w = waiter(state("lobby", 0, 1));
    const api = apiWith(w.fetch);
    const seen: number[] = [];
    const live: boolean[] = [];
    const stop = api.subscribeRoom("K7Q4", {
      onState: (s) => seen.push(s.seq),
      onLive: (l) => live.push(l),
    });
    await vi.advanceTimersByTimeAsync(PROBE_MS - 1);
    expect(FakeES.all[0].closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeES.all[0].closed).toBe(true);
    // the first poll has no `after` (answered at once) and names the stalled stream for the server to end
    expect(waits(w.calls)).toEqual([
      `/api/rooms/K7Q4/wait?cut=${sidOf(FakeES.all[0])}`,
    ]);
    w.push(state("lobby", 0, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(live).toEqual([false, true]);
    expect(waits(w.calls).at(-1)).toBe("/api/rooms/K7Q4/wait?after=1");
    w.push(state("playing", 1, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([1, 2]);
    expect(waits(w.calls).at(-1)).toBe("/api/rooms/K7Q4/wait?after=2");
    // never back to the stream
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeES.all).toHaveLength(1);
    stop();
    expect(w.signals.at(-1)?.aborted).toBe(true);
  });

  it("only reconnects when the page slept: hidden, back a moment ago, or its timer fired late", async () => {
    const w = waiter(state("lobby", 0, 1));
    const api = apiWith(w.fetch);
    const stop = api.subscribeRoom("K7Q4", { onState: () => {} });
    FakeES.all[0].fire("state", state("lobby", 0, 1));
    // hidden: the watchdog runs out, the stream is reopened, no polling
    hidden = true;
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS + BACKOFF_MS);
    expect(FakeES.all).toHaveLength(2);
    // back again: the stream reopened on waking misses its probe within RESUME_MS: only reopened again
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(RESUME_MS).toBeGreaterThan(PROBE_MS);
    await vi.advanceTimersByTimeAsync(PROBE_MS + 2 * BACKOFF_MS);
    expect(FakeES.all).toHaveLength(3);
    // a timer that fires long after it was due: the page was frozen
    const es = FakeES.all[2];
    es.fire("state", state("lobby", 0, 1));
    await vi.advanceTimersByTimeAsync(RESUME_MS);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS - RESUME_MS);
    expect(es.closed).toBe(true);
    expect(waits(w.calls)).toHaveLength(0);
    stop();
  });

  it("does not count old states that arrive right after the page came back", async () => {
    const snap = { ...state("lobby", 0, 1), now: Date.now() };
    const w = waiter(snap);
    const api = apiWith(w.fetch);
    const stop = api.subscribeRoom("K7Q4", { onState: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    document.dispatchEvent(new Event("visibilitychange"));
    const es = FakeES.all[0];
    for (let i = 2; i < 6; i++)
      es.fire("state", { ...state("lobby", 0, i), now: Date.now() - 30_000 });
    expect(es.closed).toBe(false);
    stop();
  });

  it("keeps the stream while pings come, falls back when everything stops", async () => {
    const w = waiter(state("lobby", 0, 1));
    const api = apiWith(w.fetch);
    const stop = api.subscribeRoom("K7Q4", { onState: () => {} });
    const es = FakeES.all[0];
    es.fire("state", state("lobby", 0, 1));
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(WATCHDOG_MS - 1);
      es.fire("ping", "");
    }
    expect(es.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(es.closed).toBe(true);
    expect(waits(w.calls)).toHaveLength(1);
    stop();
  });

  it("falls back when states come late, and keeps the clock off them", async () => {
    const t = Date.now();
    const snap = { ...state("lobby", 0, 1), now: t };
    const w = waiter(snap);
    const api = apiWith(w.fetch);
    const seen: number[] = [];
    const stop = api.subscribeRoom("K7Q4", {
      onState: (s) => seen.push(s.seq),
    });
    await vi.advanceTimersByTimeAsync(0);
    const es = FakeES.all[0];
    // on time, then one late and one on time: a slow moment, not a buffer
    es.fire("state", { ...state("lobby", 0, 2), now: Date.now() });
    es.fire("state", { ...state("lobby", 0, 3), now: Date.now() - LAG_MS - 1 });
    es.fire("state", { ...state("lobby", 0, 4), now: Date.now() });
    expect(es.closed).toBe(false);
    const offset = serverNow() - Date.now();
    es.fire("state", { ...state("lobby", 0, 5), now: Date.now() - 4_000 });
    es.fire("state", { ...state("lobby", 0, 6), now: Date.now() - 4_000 });
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect(serverNow() - Date.now()).toBe(offset);
    expect(es.closed).toBe(true);
    expect(waits(w.calls)).toEqual([`/api/rooms/K7Q4/wait?cut=${sidOf(es)}`]);
    stop();
  });

  it("still reconnects a stream that drops", async () => {
    const w = waiter(state("lobby", 0, 1));
    const api = apiWith(w.fetch);
    const stop = api.subscribeRoom("K7Q4", { onState: () => {} });
    FakeES.all[0].fire("error");
    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    expect(FakeES.all).toHaveLength(2);
    expect(sidOf(FakeES.all[1])).not.toBe(sidOf(FakeES.all[0]));
    expect(waits(w.calls)).toHaveLength(0);
    stop();
  });

  it("fails a host action that is never answered", async () => {
    const fetch = vi.fn(
      (_: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          const s = init?.signal;
          s?.addEventListener("abort", () => reject(s.reason as Error));
        }),
    );
    const failed = vi.fn();
    apiWith(fetch).host("K7Q4", "next").catch(failed);
    await vi.advanceTimersByTimeAsync(HOST_TIMEOUT_MS - 1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledWith(
      new ApiError(0, "network", "the server did not answer"),
    );
  });

  it("gives up on a poll that never comes back, and is live again with the next answer", async () => {
    let dead = false;
    let seq = 1;
    const { fetch: reply, calls } = fetchStub(() =>
      Response.json(state("lobby", 0, seq++)),
    );
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      const answer = reply(url, init);
      // a held poll on a connection that died: no answer, no error, only the abort ends it
      if (!url.includes("/wait?after") || !dead) {
        dead = true;
        return answer;
      }
      dead = false;
      return new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    });
    const live: boolean[] = [];
    const stop = apiWith(fetch).subscribeRoom("K7Q4", {
      onState: () => {},
      onLive: (l) => live.push(l),
    });
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(live).toEqual([false, true]);
    expect(waits(calls)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS - 1);
    expect(live).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(live).toEqual([false, true, false]);
    await vi.advanceTimersByTimeAsync(BACKOFF_MS);
    expect(live.at(-1)).toBe(true);
    // asked without `after`: answered at once, not held in a quiet room
    expect(waits(calls)[2]).toBe("/api/rooms/K7Q4/wait");
    stop();
  });

  it("backs off a failing poll, reports a refusal once per run, ends on a room that is gone", async () => {
    const replies = [503, 403, 403, 0, 404];
    const { fetch, calls } = fetchStub((c) => {
      if (!c.url.includes("/wait")) return Response.json(state("lobby", 0, 1));
      const st = replies.shift()!;
      return st
        ? Response.json({ error: `e${st}` }, { status: st })
        : Response.json(state("lobby", 0, 2));
    });
    const onError = vi.fn();
    const live: boolean[] = [];
    const api = new HttpApi({ fetch, eventSource: (u) => new FakeES(u) });
    api.subscribeRoom("K7Q4", {
      onState: () => {},
      onError,
      onLive: (l) => live.push(l),
    });
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    await vi.advanceTimersByTimeAsync(
      BACKOFF_MS + 2 * BACKOFF_MS + 4 * BACKOFF_MS,
    );
    expect(waits(calls)).toHaveLength(5);
    expect(waits(calls)[0]).toMatch(/\/wait\?cut=/);
    expect(onError.mock.calls.map(([e]) => e.status)).toEqual([403, 404]);
    expect(live).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(waits(calls)).toHaveLength(5);
  });
});

describe("browserEnv", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("puts every call and the room stream under the base path", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    const sources: string[] = [];
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal(
      "EventSource",
      class {
        constructor(url: string) {
          sources.push(url);
        }
      },
    );
    const env = browserEnv("/reworm");
    await env.fetch("/api/me");
    env.eventSource("/api/rooms/K7Q4/events");
    expect(fetch).toHaveBeenCalledWith("/reworm/api/me", undefined);
    expect(sources).toEqual(["/reworm/api/rooms/K7Q4/events"]);
  });
});
