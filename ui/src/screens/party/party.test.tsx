import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ApiError } from "../../api/client";
import { player } from "../../audio/player";
import { audio } from "../../test/audio";
import { FakeWorld, type FakeApi } from "../../test/fakeApi";
import { renderApp } from "../../test/render";

// host opens /host on a paired device: the room is K7Q4, the stage shows the lobby
async function hostRoom(world: FakeWorld) {
  world.codes = ["K7Q4"];
  const stageApi = world.device("p-jan", "iPad");
  const stage = renderApp("/host", stageApi);
  const s = within(stage.container);
  expect(await s.findByLabelText("Room code")).toHaveTextContent("K7Q4");
  expect(stage.path()).toBe("/room/K7Q4");
  return { stageApi, stage, s };
}

async function joinPad(world: FakeWorld, name: string, avatar = "Woofer") {
  const padApi = world.device();
  const pad = renderApp("/join/K7Q4", padApi);
  const p = within(pad.container);
  // the pad asks the server for this phone's player first
  fireEvent.change(await p.findByLabelText("Your name"), {
    target: { value: name },
  });
  fireEvent.click(p.getByRole("radio", { name: avatar }));
  fireEvent.click(p.getByRole("button", { name: "Join game" }));
  expect(await p.findByText("You're in!")).toBeInTheDocument();
  return { padApi, pad, p, id: (padApi as FakeApi).playerId("K7Q4")! };
}

// stage and pad render each state on their own, after the world changed it: a button can be
// on screen and still disabled, and a click on it is lost. Wait for it enabled.
function enabled(c: ReturnType<typeof within>, name: string | RegExp) {
  return waitFor(() => {
    const b = c.getByRole("button", { name });
    expect(b).toBeEnabled();
    return b;
  });
}

// buzzerRoom starts a buzzer game with Mia on a pad and Luca driven through the world
async function buzzerRoom() {
  const world = new FakeWorld();
  const { s, stage } = await hostRoom(world);
  fireEvent.click(s.getByRole("button", { name: "Buzzer" }));
  await waitFor(() => expect(world.room("K7Q4").state.mode).toBe("buzzer"));
  const { p } = await joinPad(world, "Mia");
  const luca = world.addPlayer("K7Q4", "Luca", "guitar");
  fireEvent.click(await enabled(s, /Start game/));
  return { world, s, stage, p, luca };
}

describe("party: lobby and join", () => {
  it("hosts a room, a phone joins with name and avatar, the lobby lists it", async () => {
    const world = new FakeWorld();
    const { s, stage } = await hostRoom(world);
    expect(s.getByText("Players · 0")).toBeInTheDocument();
    expect(s.getByRole("button", { name: /Start game/ })).toBeDisabled();
    expect(stage.container.querySelector("[data-qr]")).toHaveAttribute(
      "data-qr",
      `${window.location.origin}/join/K7Q4`,
    );

    const { p } = await joinPad(world, "Mia");
    expect(await s.findByText("Players · 1")).toBeInTheDocument();
    expect(s.getByText("Mia")).toBeInTheDocument();
    expect(p.getByText(/Waiting for the host/)).toHaveTextContent("1 player");
    expect(JSON.parse(localStorage.getItem("reworm.guest")!)).toEqual({
      name: "Mia",
      avatar: "speaker",
    });
  });

  it("types a code on /join, reports an unknown one, then joins and lands on /join/CODE", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const padApi = world.device();
    const pad = renderApp("/join", padApi);
    const p = within(pad.container);
    // the form is a centered block on a wide screen, the pad is not
    expect(pad.container.querySelector(".scroll")).toHaveClass("form");
    fireEvent.change(p.getByLabelText("Room code"), {
      target: { value: "zz-zz" },
    });
    fireEvent.change(p.getByLabelText("Your name"), {
      target: { value: "Tom" },
    });
    fireEvent.click(p.getByRole("button", { name: "Join game" }));
    expect(await p.findByRole("alert")).toHaveTextContent(
      "No game with the code ZZZZ",
    );
    fireEvent.change(p.getByLabelText("Room code"), {
      target: { value: "k7q4" },
    });
    fireEvent.keyDown(p.getByLabelText("Room code"), { key: "Enter" });
    expect(await p.findByText("You're in!")).toBeInTheDocument();
    expect(pad.path()).toBe("/join/K7Q4");
    expect(pad.container.querySelector(".scroll")).not.toHaveClass("form");
    // the new player is handed to /join/K7Q4: no second ask
    expect(padApi.calls).not.toContain("roomMe");
  });

  it("says why a join was refused, by the server's code", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const api = world.device();
    const refusals: [ApiError, string][] = [
      [new ApiError(409, "room_full", "x"), "This game is full"],
      [
        new ApiError(400, "invalid_name", "a name is 1 to 24 characters"),
        "a name is 1 to 24 characters",
      ],
      [new ApiError(400, "odd", "Something odd"), "Something odd"],
    ];
    let next = 0;
    api.joinRoom = () => Promise.reject(refusals[next++][0]);
    const pad = renderApp("/join/K7Q4", api);
    const p = within(pad.container);
    fireEvent.change(await p.findByLabelText("Your name"), {
      target: { value: "Mia" },
    });
    for (const [, text] of refusals) {
      fireEvent.click(p.getByRole("button", { name: "Join game" }));
      expect(await p.findByText(new RegExp(text))).toBeInTheDocument();
    }
  });

  it("keeps the lobby to mode and songs, the rest behind More options with a summary", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    // the host's screen is the stage, not a player
    expect(
      s.getByText(
        "This screen plays the music. Everyone answers on their phone, you too.",
      ),
    ).toBeInTheDocument();
    expect(s.queryByText("The host's device starts the game.")).toBeNull();
    const more = s.getByRole("button", { name: /More options/ });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(
      within(more).getByText("First to 10 · 20 s · Chorus · Medium"),
    ).toBeInTheDocument();
    for (const name of ["First to", "Clip length", "Clip start", "Difficulty"])
      expect(s.queryByRole("group", { name })).toBeNull();
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(more).toHaveTextContent("Done");
    expect(more).not.toHaveTextContent("First to 10");
    for (const name of ["First to", "Clip length", "Clip start", "Difficulty"])
      expect(s.getByRole("group", { name })).toBeInTheDocument();
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(s.queryByRole("group", { name: "First to" })).toBeNull();
  });

  it("shows another device viewing the lobby neither settings nor the stage line", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    // the host's own profile on another browser: the room's host is the browser that opened it
    const g = within(renderApp("/room/K7Q4", world.device("p-jan")).container);
    expect(
      await g.findByText("The host's device starts the game."),
    ).toBeInTheDocument();
    expect(g.queryByText(/This screen plays the music/)).toBeNull();
    expect(g.queryByRole("button", { name: /More options/ })).toBeNull();
  });

  it("changes the game settings in the lobby and kicks a player", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const { p } = await joinPad(world, "Mia");
    await s.findByText("Players · 1");
    fireEvent.click(s.getByRole("button", { name: "Buzzer" }));
    await waitFor(() => expect(world.room("K7Q4").state.mode).toBe("buzzer"));
    const more = s.getByRole("button", { name: /More options/ });
    // difficulty only plays in years mode: neither in the summary nor among the options
    expect(within(more).getByText("First to 10 · 20 s · Chorus")).toBeVisible();
    fireEvent.click(more);
    expect(s.queryByRole("group", { name: "Difficulty" })).toBeNull();
    fireEvent.click(s.getByRole("button", { name: "15" }));
    fireEvent.click(s.getByRole("button", { name: "30 s" }));
    fireEvent.click(s.getByRole("button", { name: "Random" }));
    await waitFor(() =>
      expect(world.room("K7Q4").state.settings.clip).toEqual({
        length: 30,
        start: "random",
      }),
    );
    expect(world.room("K7Q4").state.toWin).toBe(15);
    fireEvent.click(more);
    expect(within(more).getByText("First to 15 · 30 s · Random")).toBeVisible();
    fireEvent.click(s.getByRole("button", { name: "Change" }));
    fireEvent.click(await s.findByRole("button", { name: /Mega Mix/ }));
    await waitFor(() =>
      expect(world.room("K7Q4").state.settings.deck.sets).toEqual([
        "essentials",
        "megamix",
      ]),
    );
    fireEvent.click(s.getByRole("button", { name: "Earlier / Later" }));
    // a change shows in the summary at once, before the server echoes it
    expect(
      within(more).getByText("First to 15 · 30 s · Random · Medium"),
    ).toBeVisible();
    fireEvent.click(more);
    fireEvent.click(await s.findByRole("button", { name: "Hard" }));
    await waitFor(() =>
      expect(world.room("K7Q4").state.settings.difficulty).toBe("hard"),
    );
    expect(JSON.parse(localStorage.getItem("reworm.room")!).difficulty).toBe(
      "hard",
    );
    fireEvent.click(more);
    expect(
      within(more).getByText("First to 15 · 30 s · Random · Hard"),
    ).toBeVisible();

    fireEvent.click(s.getByRole("button", { name: "Remove Mia" }));
    expect(await s.findByText("Players · 0")).toBeInTheDocument();
    // the pad finds itself gone and offers to join again
    expect(await p.findByText(/not in this game any more/)).toBeInTheDocument();
    fireEvent.click(p.getByRole("button", { name: "Join game" }));
    expect(
      await p.findByText("The host removed you from this game."),
    ).toBeInTheDocument();
  });

  it("says why a player could not be removed", async () => {
    const world = new FakeWorld();
    const { s, stageApi } = await hostRoom(world);
    act(() => void world.addPlayer("K7Q4", "Luca", "guitar"));
    stageApi.kick = () =>
      Promise.reject(new ApiError(503, "down", "kick down"));
    fireEvent.click(await s.findByRole("button", { name: "Remove Luca" }));
    expect(await s.findByRole("alert")).toHaveTextContent("kick down");
    expect(s.getByText("Players · 1")).toBeInTheDocument();
  });

  it("does not open a second room when the hosted one can't be read, and retries", async () => {
    const world = new FakeWorld();
    const { stage, stageApi } = await hostRoom(world);
    stage.unmount();
    const real = stageApi.room;
    let down = true;
    stageApi.room = (code: string) =>
      down
        ? Promise.reject(new ApiError(500, "boom", "server error"))
        : real(code);
    const again = renderApp("/host", stageApi);
    const a = within(again.container);
    expect(await a.findByText("server error")).toBeInTheDocument();
    expect(world.rooms.size).toBe(1);
    down = false;
    fireEvent.click(a.getByRole("button", { name: "Try again" }));
    await a.findByLabelText("Room code");
    expect(again.path()).toBe("/room/K7Q4");
    expect(world.rooms.size).toBe(1);
  });

  it("asks the server for this phone's player on every open (rooms/{code}/me)", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const { pad, padApi, id } = await joinPad(world, "Mia");
    expect(localStorage.getItem("reworm.player.K7Q4")).toBe(JSON.stringify(id));
    pad.unmount();
    localStorage.clear();
    padApi.calls = [];
    const again = renderApp("/join/K7Q4", padApi);
    const a = within(again.container);
    expect(await a.findByText("You're in!")).toBeInTheDocument();
    expect(padApi.calls).toContain("roomMe");
    expect(padApi.calls).not.toContain("join");
    // the server's answer is stored for the next reload
    expect(localStorage.getItem("reworm.player.K7Q4")).toBe(JSON.stringify(id));
    again.unmount();

    // kicked meanwhile: reopened, the pad says so instead of a blank form
    fireEvent.click(await s.findByRole("button", { name: "Remove Mia" }));
    await s.findByText("Players · 0");
    const kicked = within(renderApp("/join/K7Q4", padApi).container);
    expect(
      await kicked.findByText("The host removed you from this game."),
    ).toBeInTheDocument();
  });

  it("shows the pad at once from the stored player while the server confirms it", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const { pad, padApi } = await joinPad(world, "Mia");
    pad.unmount();
    let answer: (id: string | null) => void = () => {};
    const real = padApi.roomMe;
    padApi.roomMe = () => new Promise((r) => (answer = r));
    const again = within(renderApp("/join/K7Q4", padApi).container);
    // the server has not answered yet: the stored id plays
    expect(await again.findByText("You're in!")).toBeInTheDocument();
    answer(await real("K7Q4"));
    expect(await again.findByText("You're in!")).toBeInTheDocument();
  });

  it("corrects a stored player the room does not know by the server's answer", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const { pad, padApi, id } = await joinPad(world, "Mia");
    pad.unmount();
    localStorage.setItem("reworm.player.K7Q4", JSON.stringify("pl-other"));
    const again = within(renderApp("/join/K7Q4", padApi).container);
    expect(await again.findByText("You're in!")).toBeInTheDocument();
    await waitFor(() =>
      expect(localStorage.getItem("reworm.player.K7Q4")).toBe(
        JSON.stringify(id),
      ),
    );
    expect(again.queryByText(/not in this game any more/)).toBeNull();
  });

  it("keeps the pad and asks again with a backoff while the server fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const world = new FakeWorld();
      await hostRoom(world);
      const { pad, padApi } = await joinPad(world, "Mia");
      pad.unmount();
      const real = padApi.roomMe;
      let fails = 2;
      let asks = 0;
      padApi.roomMe = (c: string) => {
        asks++;
        return fails-- > 0
          ? Promise.reject(new ApiError(503, "unavailable", "down"))
          : real(c);
      };
      const again = within(renderApp("/join/K7Q4", padApi).container);
      expect(await again.findByText("You're in!")).toBeInTheDocument();
      // 1 s, then 2 s later: the third ask gets through
      await act(() => vi.advanceTimersByTimeAsync(3_100));
      expect(asks).toBe(3);
      expect(again.getByText("You're in!")).toBeInTheDocument();
      expect(again.queryByRole("button", { name: "Join game" })).toBeNull();

      // nothing stored: no form while failing, the problem and a wait instead
      fails = 1;
      localStorage.clear();
      const fresh = within(renderApp("/join/K7Q4", padApi).container);
      expect(await fresh.findByText("down")).toBeInTheDocument();
      expect(fresh.queryByRole("button", { name: "Join game" })).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1_100));
      expect(await fresh.findByText("You're in!")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the form on a refusal that is no hiccup, keeping the stored player", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const { pad, padApi, id } = await joinPad(world, "Mia");
    pad.unmount();
    let asks = 0;
    padApi.roomMe = () => {
      asks++;
      return Promise.reject(new ApiError(409, "odd", "Something odd"));
    };
    const again = within(renderApp("/join/K7Q4", padApi).container);
    expect(await again.findByRole("alert")).toHaveTextContent("Something odd");
    expect(
      again.getByRole("button", { name: "Join game" }),
    ).toBeInTheDocument();
    expect(asks).toBe(1);
    expect(localStorage.getItem("reworm.player.K7Q4")).toBe(JSON.stringify(id));
  });

  it("forgets a stored player the room has no player for", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    localStorage.setItem("reworm.player.K7Q4", JSON.stringify("pl-gone"));
    const fresh = world.device();
    const p = within(renderApp("/join/K7Q4", fresh).container);
    expect(
      await p.findByRole("button", { name: "Join game" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(localStorage.getItem("reworm.player.K7Q4")).toBeNull(),
    );
  });

  it("shows a room that is gone even after it was showing", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    // the room expires while the lobby shows: a reconnect's snapshot answers 404
    act(() => world.close("K7Q4"));
    expect(await s.findByText("Room K7Q4 is gone")).toBeInTheDocument();
    expect(s.queryByLabelText("Room code")).toBeNull();
  });

  it("opens a new room when the saved one is no longer this browser's", async () => {
    const world = new FakeWorld();
    const { stage } = await hostRoom(world);
    stage.unmount();
    // the saved room code stays, but this browser lost its host cookie: the server says it hosts nothing
    const other = renderApp("/host", world.device());
    await waitFor(() => expect(other.path()).not.toBe("/host"));
    expect(other.path()).not.toBe("/room/K7Q4");
    expect(world.rooms.size).toBe(2);
    expect(
      await within(other.container).findByRole("button", {
        name: /Start game/,
      }),
    ).toBeInTheDocument();
  });

  it("hosts without a profile straight into the lobby, and reports a gone room", async () => {
    const world = new FakeWorld();
    const r = renderApp("/host", world.device());
    expect(await screen.findByLabelText("Room code")).toBeInTheDocument();
    expect(r.path()).toMatch(/^\/room\/[A-Z0-9]{4}$/);
    expect(screen.queryByText(/profile/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Start game/ })).toBeDisabled();
    r.unmount();
    // a fresh install hosts too
    const f = renderApp("/host", new FakeWorld({ seed: false }).device());
    expect(await screen.findByLabelText("Room code")).toBeInTheDocument();
    f.unmount();
    const g = renderApp("/room/GONE", world.device("p-jan"));
    expect(await screen.findByText("Room GONE is gone")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Host a new game" }));
    expect(g.path()).toBe("/host");
  });
});

describe("party: years mode", () => {
  it("plays the clip on the stage; a wrong answer locks the pad out; the right one takes the round", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const { p, id: mia } = await joinPad(world, "Mia");
    const luca = world.addPlayer("K7Q4", "Luca", "guitar");
    fireEvent.click(
      await s.findByRole("button", { name: "Start game · 2 players" }),
    );

    // the stage plays round 1's clip and preloads round 2's
    expect(
      await s.findByText("Earlier · Spot on · Later — answer on your phone"),
    ).toBeInTheDocument();
    const r = world.room("K7Q4").state.round!;
    expect(
      audio.audios.some((a) => a.src === r.clip.previewUrl && !a.paused),
    ).toBe(true);
    expect(
      audio.audios.some(
        (a) => a.src === world.room("K7Q4").state.nextClip!.previewUrl,
      ),
    ).toBe(true);
    expect(s.getByText(String(r.proposedYear))).toBeInTheDocument();

    // the pad: the year, three buttons
    expect(await p.findByText(String(r.proposedYear))).toBeInTheDocument();
    const right = world.correct("K7Q4");
    const wrong = right === "later" ? "Earlier" : "Later";
    fireEvent.click(p.getByRole("button", { name: wrong }));
    expect(await p.findByText("Locked out")).toBeInTheDocument();
    expect(await s.findByText("1 locked out")).toBeInTheDocument();
    expect(s.getByLabelText("locked out")).toBeInTheDocument();
    expect(
      world.room("K7Q4").state.players.find((x) => x.id === mia)!.state,
    ).toBe("out");

    await world.answerAs("K7Q4", luca, 1, right);
    expect(await s.findByText("Round 1 goes to")).toBeInTheDocument();
    // the winner's time comes from the server (winnerMs)
    expect(
      s.getByText(/said (later|earlier) in \d+\.\d s|spot on/),
    ).toBeInTheDocument();
    expect(await p.findByText("Luca was faster")).toBeInTheDocument();
    expect(p.getByText(world.song("K7Q4")!.title)).toBeInTheDocument();

    // next round: the stage plays the next clip
    fireEvent.click(s.getByRole("button", { name: "Next round ›" }));
    await waitFor(() => expect(world.room("K7Q4").state.round!.n).toBe(2));
    expect(await p.findByRole("button", { name: "Earlier" })).toBeEnabled();
    expect(
      audio.audios.some(
        (a) =>
          a.src === world.room("K7Q4").state.round!.clip.previewUrl &&
          !a.paused,
      ),
    ).toBe(true);
  });

  it("counts 3, 2, 1 on the stage and the pad, and the stage plays the clip at the end of it", async () => {
    // the player is shared: an earlier test's clip may still be fading out, and round 1 is the same song
    player().dispose();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const world = new FakeWorld({ timers: true });
      const { s } = await hostRoom(world);
      const { p } = await joinPad(world, "Mia");
      fireEvent.click(
        await s.findByRole("button", { name: "Start game · 1 player" }),
      );
      const stageTimer = await s.findByRole("timer", {
        name: "Round 1 starts in 3",
      });
      expect(
        await p.findByRole("timer", { name: "Round 1 starts in 3" }),
      ).toBeInTheDocument();
      // both are drawn: from here only the test moves the clock
      vi.setTimerTickMode("manual");
      const url = world.room("K7Q4").state.round!.clip.previewUrl;
      const playing = () =>
        audio.audios.some((a) => a.src === url && !a.paused);
      expect(playing()).toBe(false);
      expect(p.queryByRole("button", { name: "Later" })).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(stageTimer).toHaveAccessibleName("Round 1 starts in 2");
      expect(playing()).toBe(false);

      await act(() => vi.advanceTimersByTimeAsync(2100));
      expect(playing()).toBe(true);
      expect(world.room("K7Q4").state.phase).toBe("playing");
      expect(p.getByRole("button", { name: "Later" })).toBeEnabled();
      expect(s.queryByRole("timer", { name: /starts in/ })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows you got it, the photo finish, pause, nobody, game over and rematch", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const { p, id: mia } = await joinPad(world, "Mia");
    const luca = world.addPlayer("K7Q4", "Luca", "guitar");
    fireEvent.click(await enabled(s, "Start game · 2 players"));
    await p.findByRole("button", { name: "Earlier" });
    const label = {
      later: "Later",
      earlier: "Earlier",
      exact: "Spot on",
    } as const;
    // pause and resume from the stage
    fireEvent.click(await enabled(s, "Pause"));
    expect(await s.findByText("Paused")).toBeInTheDocument();
    expect(await p.findByText("Paused by the host")).toBeInTheDocument();
    fireEvent.click(s.getAllByRole("button", { name: "Resume" })[0]);
    await waitFor(() => expect(world.room("K7Q4").state.phase).toBe("playing"));
    fireEvent.click(await enabled(p, label[world.correct("K7Q4")]));
    expect(await p.findByText("You got it!")).toBeInTheDocument();
    world.set("K7Q4", {
      round: {
        ...world.room("K7Q4").state.round!,
        result: {
          ...world.room("K7Q4").state.round!.result!,
          photoFinish: [{ playerId: luca, deltaMs: 30 }],
        },
      },
    });
    expect(await s.findByText("Photo finish!")).toBeInTheDocument();
    expect(s.getByText(/Luca photo finish/)).toBeInTheDocument();

    // nobody: all out
    fireEvent.click(s.getByRole("button", { name: "Next round ›" }));
    await waitFor(() => expect(world.room("K7Q4").state.round!.n).toBe(2));
    const wrong = world.correct("K7Q4") === "later" ? "earlier" : "later";
    await world.answerAs("K7Q4", mia, 2, wrong);
    await world.answerAs("K7Q4", luca, 2, wrong);
    expect(await s.findByText("Nobody got it")).toBeInTheDocument();
    expect(await p.findByText("Nobody got it")).toBeInTheDocument();
    // only a running round can be paused: the stage offers no Pause
    expect(s.queryByRole("button", { name: "Pause" })).toBeNull();

    // someone faster by a hair, as seen on the pad
    world.set("K7Q4", {
      round: {
        ...world.room("K7Q4").state.round!,
        result: {
          ...world.room("K7Q4").state.round!.result!,
          winnerId: luca,
          points: 1,
          photoFinish: [{ playerId: mia, deltaMs: 180 }],
        },
      },
    });
    expect(await p.findByText("You were 0.18 s behind")).toBeInTheDocument();

    // game over
    world.room("K7Q4").state.players.find((x) => x.id === luca)!.score = 10;
    world.set("K7Q4", { phase: "over" });
    expect(await s.findByText("Luca wins!")).toBeInTheDocument();
    expect(await p.findByText("You finished 2nd")).toBeInTheDocument();
    fireEvent.click(s.getByRole("button", { name: "Rematch" }));
    await waitFor(() => expect(world.room("K7Q4").state.phase).toBe("playing"));
    expect(world.room("K7Q4").state.players.every((x) => x.score === 0)).toBe(
      true,
    );
    // the rematch's round 1 is a new round: this pad answered a round 1 before, its buttons are live
    fireEvent.click(await enabled(p, "Earlier"));
    await waitFor(() =>
      expect(
        world.room("K7Q4").state.players.find((x) => x.id === mia)!.state,
      ).not.toBe("thinking"),
    );
  });
});

describe("party: ending a game", () => {
  it("lets the host end a running game after confirming, back to the lobby with scores 0", async () => {
    const world = new FakeWorld();
    const { s, stageApi } = await hostRoom(world);
    const { p } = await joinPad(world, "Mia");
    const luca = world.addPlayer("K7Q4", "Luca", "guitar");
    fireEvent.click(await enabled(s, "Start game · 2 players"));
    await p.findByRole("button", { name: "Earlier" });
    world.room("K7Q4").state.players.find((x) => x.id === luca)!.score = 3;

    // the question takes the focus and Escape closes it
    fireEvent.click(await enabled(s, "End game"));
    expect(
      await s.findByRole("button", { name: "Keep playing" }),
    ).toHaveFocus();
    // once: a room update does not take the focus back
    const end = within(s.getByRole("dialog")).getByRole("button", {
      name: "End game",
    });
    end.focus();
    act(() => world.set("K7Q4", { toWin: 15 }));
    await waitFor(() =>
      expect(s.getByText(/First to/)).toHaveTextContent("First to 15"),
    );
    expect(end).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(s.queryByRole("dialog")).toBeNull());

    // a failed call says so and keeps the question open
    vi.spyOn(stageApi, "host").mockRejectedValueOnce(
      new ApiError(503, "x", "down"),
    );
    fireEvent.click(await enabled(s, "End game"));
    const failing = within(await s.findByRole("dialog"));
    fireEvent.click(failing.getByRole("button", { name: "End game" }));
    expect(await failing.findByRole("alert")).toHaveTextContent(
      "The game could not be ended. Try again.",
    );
    expect(world.room("K7Q4").state.phase).toBe("playing");
    fireEvent.click(failing.getByRole("button", { name: "Keep playing" }));

    // another device viewing the stage cannot end it
    const g = within(renderApp("/room/K7Q4", world.device("p-jan")).container);
    await g.findByText(/First to/);
    expect(g.queryByRole("button", { name: "End game" })).toBeNull();

    // Keep playing closes the question, the game goes on
    fireEvent.click(await enabled(s, "End game"));
    const ask = within(
      await s.findByRole("dialog", { name: "End this game?" }),
    );
    fireEvent.click(ask.getByRole("button", { name: "Keep playing" }));
    expect(s.queryByRole("dialog")).toBeNull();
    expect(world.room("K7Q4").state.phase).toBe("playing");

    // from a pause too: the overlay offers it beside Resume
    fireEvent.click(await enabled(s, "Pause"));
    expect(await s.findByText("Paused")).toBeInTheDocument();
    const paused = s.getAllByRole("button", { name: "End game" });
    fireEvent.click(paused[paused.length - 1]);
    const sure = within(
      await s.findByRole("dialog", { name: "End this game?" }),
    );
    fireEvent.click(sure.getByRole("button", { name: "End game" }));
    await waitFor(() => expect(world.room("K7Q4").state.phase).toBe("lobby"));
    expect(world.room("K7Q4").state.players.every((x) => x.score === 0)).toBe(
      true,
    );
    expect(
      await s.findByRole("button", { name: "Start game · 2 players" }),
    ).toBeInTheDocument();
    expect(await p.findByText("You're in!")).toBeInTheDocument();
  });
});

describe("party: leaving a game", () => {
  it("lets a player leave at any time after confirming, and join again as a new player", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const { pad, padApi, p } = await joinPad(world, "Mia");
    world.addPlayer("K7Q4", "Luca", "guitar");
    act(() => {
      world.hostAction("K7Q4", "start");
    });
    await p.findByRole("button", { name: "Earlier" });

    // Stay keeps the pad in the round
    fireEvent.click(p.getByRole("button", { name: "Leave game" }));
    fireEvent.click(await p.findByRole("button", { name: "Stay" }));
    expect(await p.findByRole("button", { name: "Earlier" })).toBeEnabled();

    // a failed call says so, the player is still in
    vi.spyOn(padApi, "leaveRoom").mockRejectedValueOnce(
      new ApiError(503, "x", "down"),
    );
    fireEvent.click(p.getByRole("button", { name: "Leave game" }));
    fireEvent.click(await p.findByRole("button", { name: "Leave" }));
    expect(await p.findByRole("alert")).toHaveTextContent(
      "Leaving didn't work. Try again.",
    );
    expect(world.room("K7Q4").state.players.map((x) => x.name)).toContain(
      "Mia",
    );

    // leaving: the room drops the player before the call answers, no "join again?" note meanwhile
    const real = padApi.leaveRoom;
    let answer = () => {};
    vi.spyOn(padApi, "leaveRoom").mockImplementationOnce(async (code) => {
      await real(code);
      await new Promise<void>((r) => (answer = r));
    });
    fireEvent.click(p.getByRole("button", { name: "Leave" }));
    expect(await p.findByRole("status")).toHaveTextContent("Loading…");
    expect(p.queryByText(/not in this game any more/)).toBeNull();
    expect(world.room("K7Q4").state.players.map((x) => x.name)).toEqual([
      "Luca",
    ]);
    // the answer: home
    answer();
    await waitFor(() => expect(pad.path()).toBe("/"));
    expect(localStorage.getItem("reworm.player.K7Q4")).toBeNull();

    // the same phone may join again (not a kick)
    const again = within(renderApp("/join/K7Q4", padApi).container);
    fireEvent.change(await again.findByLabelText("Your name"), {
      target: { value: "Mia" },
    });
    fireEvent.click(again.getByRole("radio", { name: "Woofer" }));
    fireEvent.click(again.getByRole("button", { name: "Join game" }));
    await waitFor(() =>
      expect(world.room("K7Q4").state.players.map((x) => x.name)).toContain(
        "Mia",
      ),
    );
  });
});

describe("party: game over on the pad", () => {
  it("names the place: 2nd, 3rd, 4th", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const { p } = await joinPad(world, "Mia");
    for (const place of ["2nd", "3rd", "4th"]) {
      const ahead = world.addPlayer("K7Q4", `Before ${place}`, "guitar");
      world.room("K7Q4").state.players.find((x) => x.id === ahead)!.score = 10;
      act(() => world.set("K7Q4", { phase: "over" }));
      expect(await p.findByText(`You finished ${place}`)).toBeInTheDocument();
    }
  });
});

describe("party: leaving after the game", () => {
  it("keeps the leaver on the podium; the last one leaving takes the room back to the lobby", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const { pad, p } = await joinPad(world, "Mia");
    world.room("K7Q4").state.players[0].score = 10;
    world.set("K7Q4", { phase: "over" });
    expect(await s.findByText("Mia wins!")).toBeInTheDocument();
    fireEvent.click(await p.findByRole("button", { name: "Leave game" }));
    fireEvent.click(await p.findByRole("button", { name: "Leave" }));
    await waitFor(() => expect(pad.path()).toBe("/"));
    expect(s.getByText("Mia wins!")).toBeInTheDocument();
  });
});

describe("party: leaving whose answer got lost", () => {
  it("takes not_in_room as left: the server dropped the player already", async () => {
    const world = new FakeWorld();
    await hostRoom(world);
    const { pad, padApi, p } = await joinPad(world, "Mia");
    // the room dropped the player, the answer to the first call never came: the retry hears not_in_room
    vi.spyOn(padApi, "leaveRoom").mockRejectedValueOnce(
      new ApiError(401, "not_in_room", "x"),
    );
    fireEvent.click(await p.findByRole("button", { name: "Leave game" }));
    fireEvent.click(await p.findByRole("button", { name: "Leave" }));
    await waitFor(() => expect(pad.path()).toBe("/"));
    expect(localStorage.getItem("reworm.player.K7Q4")).toBeNull();
  });
});

describe("party: late join", () => {
  it("a phone joining mid-round sits it out, then plays the next one", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    world.addPlayer("K7Q4", "Luca", "guitar");
    fireEvent.click(await enabled(s, /Start game/));
    await s.findByText("0 locked out");
    const padApi = world.device();
    const pad = renderApp("/join/K7Q4", padApi);
    const p = within(pad.container);
    fireEvent.change(await p.findByLabelText("Your name"), {
      target: { value: "Zoe" },
    });
    fireEvent.click(p.getByRole("button", { name: "Join game" }));
    expect(
      await p.findByText("You're in from the next round"),
    ).toBeInTheDocument();
    world.endRound("K7Q4", null, 0);
    await world.hostAction("K7Q4", "next");
    expect(await p.findByRole("button", { name: "Earlier" })).toBeEnabled();
  });
});

describe("party: buzzer mode", () => {
  it("buzz, say it, reveal by two, judge by two, points to the buzzer", async () => {
    const { world, s, p, luca } = await buzzerRoom();
    expect(await s.findByText("Know it? Buzz!")).toBeInTheDocument();
    const silent = () => audio.audios.every((a) => a.paused || a.muted);
    await waitFor(() => expect(silent()).toBe(false));

    fireEvent.click(await p.findByRole("button", { name: "BUZZ" }));
    expect(await p.findByText("Say artist + title!")).toBeInTheDocument();
    expect(
      await s.findByText("Mia buzzed — say artist + title!"),
    ).toBeInTheDocument();
    // the clip fades out on the buzz
    await waitFor(() => expect(silent()).toBe(true));

    fireEvent.click(p.getByRole("button", { name: "Reveal the song" }));
    expect(
      await p.findByRole("button", { name: "Waiting for one more Reveal…" }),
    ).toBeDisabled();
    expect(await s.findByText("Reveal · 1 pressed")).toBeInTheDocument();
    await world.revealAs("K7Q4", luca, 1);
    expect(await s.findByText("Did Mia get it?")).toBeInTheDocument();
    expect(s.getByText(world.song("K7Q4")!.title)).toBeInTheDocument();
    expect(await p.findByText("How did you do?")).toBeInTheDocument();

    fireEvent.click(
      within(p.getByRole("group", { name: "Judge" })).getByRole("button", {
        name: /artist \+ title/,
      }),
    );
    expect(
      await p.findByText("Waiting for the others to judge…"),
    ).toBeInTheDocument();
    expect(await s.findByText("Mia: 2")).toBeInTheDocument();
    await world.judgeAs("K7Q4", luca, 1, 2);
    expect(await p.findByText("You got it!")).toBeInTheDocument();
    expect(p.getByText("+2")).toBeInTheDocument();
    expect(await s.findByText("knew artist + title")).toBeInTheDocument();
  });

  it("shows another player's buzz on the pad and judges it", async () => {
    const { world, s, p, luca } = await buzzerRoom();
    await p.findByRole("button", { name: "BUZZ" });
    await world.buzzAs("K7Q4", luca, 1);
    expect(await p.findByText("Luca buzzed")).toBeInTheDocument();
    await world.revealAs("K7Q4", luca, 1);
    fireEvent.click(p.getByRole("button", { name: "Reveal the song" }));
    expect(await p.findByText("How did Luca do?")).toBeInTheDocument();
    fireEvent.click(p.getByRole("button", { name: /neither/ }));
    await world.judgeAs("K7Q4", luca, 1, 0);
    expect(await p.findByText("Nobody got it")).toBeInTheDocument();
    expect(await s.findByText("No points this round")).toBeInTheDocument();
    expect(s.queryByText(/Did Luca get it/)).toBeNull();
  });

  it("keeps the judging on screen through a pause, without a miss", async () => {
    const { world, s, stage, p, luca } = await buzzerRoom();
    await p.findByRole("button", { name: "BUZZ" });
    await world.buzzAs("K7Q4", luca, 1);
    await world.revealAs("K7Q4", luca, 1);
    fireEvent.click(await p.findByRole("button", { name: "Reveal the song" }));
    expect(await s.findByText("Did Luca get it?")).toBeInTheDocument();
    await world.hostAction("K7Q4", "pause");
    expect(await p.findByText("Paused by the host")).toBeInTheDocument();
    expect(s.getByText("Did Luca get it?")).toBeInTheDocument();
    expect(stage.container.querySelector(".verdict.bad")).toBeNull();
    expect(p.getByRole("group", { name: "Judge" })).toBeInTheDocument();
  });
});

describe("party: requests that fail", () => {
  it("says why the next round did not start, until it does", async () => {
    const world = new FakeWorld();
    const { s, stageApi } = await hostRoom(world);
    const { id: mia } = await joinPad(world, "Mia");
    fireEvent.click(await enabled(s, /Start game/));
    await s.findByRole("button", { name: "Pause" });
    const real = stageApi.host;
    let fail: ApiError | null = new ApiError(0, "network", "offline");
    stageApi.host = (...a) => (fail ? Promise.reject(fail) : real(...a));
    fireEvent.click(await enabled(s, "Pause"));
    expect(await s.findByRole("alert")).toHaveTextContent("offline");
    await act(() => world.answerAs("K7Q4", mia, 1, world.correct("K7Q4")));
    const next = await enabled(s, "Next round ›");
    // the pause that failed is no news any more
    expect(s.queryByRole("alert")).toBeNull();
    fail = new ApiError(503, "previews_unavailable", "no clip now");
    fireEvent.click(next);
    expect(await s.findByRole("alert")).toHaveTextContent("no clip now");
    // the room moved on meanwhile: nothing to report
    fail = new ApiError(409, "wrong_phase", "wrong phase");
    fireEvent.click(await enabled(s, "Next round ›"));
    await waitFor(() => expect(s.queryByRole("alert")).toBeNull());
    fail = null;
    fireEvent.click(await enabled(s, "Next round ›"));
    await waitFor(() => expect(world.room("K7Q4").state.round!.n).toBe(2));
  });

  it("asks again who hosts when that failed, and gives the host its controls", async () => {
    const world = new FakeWorld();
    const { stage, stageApi } = await hostRoom(world);
    stage.unmount();
    const real = stageApi.roomHost;
    let asks = 0;
    stageApi.roomHost = (code) =>
      asks++ ? real(code) : Promise.reject(new ApiError(502, "bad", "bad"));
    const s = within(renderApp("/room/K7Q4", stageApi).container);
    expect(await s.findByText("Checking who hosts…")).toBeInTheDocument();
    expect(s.queryByText("The host's device starts the game.")).toBeNull();
    expect(
      await s.findByRole("button", { name: /Start game/ }),
    ).toBeInTheDocument();
    expect(asks).toBe(2);
  });

  it("joins a paired phone as its profile, without a name to type", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const p = within(renderApp("/join/K7Q4", world.device("p-jan")).container);
    expect(await p.findByText("You play as Jan")).toBeInTheDocument();
    expect(p.queryByLabelText("Your name")).toBeNull();
    expect(p.queryByRole("radio")).toBeNull();
    fireEvent.click(p.getByRole("button", { name: "Join game" }));
    expect(await p.findByText("You're in!")).toBeInTheDocument();
    expect(await s.findByText("Jan")).toBeInTheDocument();
    expect(localStorage.getItem("reworm.guest")).toBeNull();
  });

  it("frees a press that failed in transit; a refusal stands", async () => {
    const world = new FakeWorld();
    const { s } = await hostRoom(world);
    const { p, padApi } = await joinPad(world, "Mia");
    fireEvent.click(await enabled(s, /Start game/));
    const real = padApi.answer;
    let fail: ApiError | null = new ApiError(0, "network", "offline");
    padApi.answer = (...a) => (fail ? Promise.reject(fail) : real(...a));
    fireEvent.click(await p.findByRole("button", { name: "Earlier" }));
    // the request never arrived: the buttons come back
    await waitFor(() =>
      expect(p.getByRole("button", { name: "Earlier" })).toBeEnabled(),
    );
    fail = new ApiError(409, "too_late", "too late");
    fireEvent.click(p.getByRole("button", { name: "Earlier" }));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(p.getByRole("button", { name: "Earlier" })).toBeDisabled();
  });

  it("keeps a lobby change on screen through other room updates until the server echoes it", async () => {
    const world = new FakeWorld();
    const { s, stageApi } = await hostRoom(world);
    const real = stageApi.roomSettings;
    let release: () => void = () => {};
    stageApi.roomSettings = (code, st) =>
      new Promise<void>((r) => (release = r)).then(() => real(code, st));
    fireEvent.click(s.getByRole("button", { name: "Buzzer" }));
    expect(s.getByRole("button", { name: "Buzzer" })).toHaveClass("on");
    // a player joins meanwhile: a new room state, still the old settings
    act(() => void world.addPlayer("K7Q4", "Luca", "guitar"));
    expect(await s.findByText("Players · 1")).toBeInTheDocument();
    expect(s.getByRole("button", { name: "Buzzer" })).toHaveClass("on");
    // a second change builds on the first
    fireEvent.click(s.getByRole("button", { name: /More options/ }));
    fireEvent.click(s.getByRole("button", { name: "15" }));
    expect(s.getByRole("button", { name: "Buzzer" })).toHaveClass("on");
    release();
    await waitFor(() => expect(world.room("K7Q4").state.toWin).toBe(15));
    expect(world.room("K7Q4").state.mode).toBe("buzzer");
    expect(s.getByRole("button", { name: "15" })).toHaveClass("on");
  });
});
