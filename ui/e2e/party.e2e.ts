// Party mode end to end: the admin's iPad hosts, phones join by the QR's URL and play (D11, D14, D15).
import { expect, test, type Page, type Request } from "@playwright/test";
import type { RoomState } from "../src/api/types";
import {
  clip,
  closeDevices,
  device,
  expectPlaying,
  hostRoom,
  joinPhone,
  LABEL,
  party,
  round,
  roomState,
  settings,
  shot,
  waitPhase,
  type Pad,
} from "./helpers";

test.afterEach(closeDevices);

const PLAYERS: [string, string][] = [
  ["Mia", "Mic Drop"],
  ["Luca", "Strummy"],
  ["Sarah", "Disco Dot"],
];

// strip is a player's tile in the stage's player strip.
const strip = (stage: Page, name: string) =>
  stage.locator(".strip .p").filter({ hasText: name });

const score = (pad: Pad, pt: number) =>
  expect(pad.page.getByText(new RegExp(`^${pt} pt · #\\d$`))).toBeVisible();

test("years: locked out, fastest right answer, photo finish, standings, podium, rematch", async ({
  browser,
}) => {
  const { stage, code, pads } = await party(browser, PLAYERS);
  const [mia, luca, sarah] = pads;
  await settings(stage, code, { toWin: 3 });
  for (const p of pads)
    await expect(p.page.getByText(/· first to 3$/)).toBeVisible();
  // the stage keeps the rest behind More options, summed up in one line
  await expect(stage.getByText(/^First to 3 · \d+ s · /)).toBeVisible();
  await expect(stage.getByText(/^This screen plays the music\./)).toBeVisible();
  await shot(stage, "years-lobby");
  await shot(mia.page, "pad-lobby");

  await stage.getByRole("button", { name: "Start game · 3 players" }).click();
  // 3, 2, 1 on the stage and every phone before the clip, no answer buttons yet: all checked at once, the
  // countdown is 3 s
  const counting = (page: Page) =>
    expect(
      page.getByRole("timer", { name: /^Round 1 starts in [123]$/ }),
    ).toBeVisible();
  await Promise.all([
    counting(stage),
    ...pads.map((p) => counting(p.page)),
    expect(mia.page.getByRole("button", { name: "Later" })).toHaveCount(0),
  ]);
  await Promise.all([
    shot(stage, "stage-countdown"),
    shot(mia.page, "pad-countdown"),
  ]);
  await expect(
    stage.getByText("Earlier · Spot on · Later — answer on your phone"),
  ).toBeVisible();
  let s = await waitPhase(stage, code, "playing");
  let r = round(s);
  expect(s.round!.n).toBe(1);
  // the stage plays the round's clip and spins the record
  await expect(stage.getByTestId("vinyl")).toHaveClass(/spin/);
  await expectPlaying(stage, r.song.id);
  await expect(mia.page.locator(".pad-year")).toHaveText(
    String(s.round!.proposedYear),
  );

  // a wrong answer: that phone is out, the stage shows ✕ and never what was answered
  await mia.page.getByRole("button", { name: LABEL[r.wrong] }).click();
  await expect(mia.page.getByText("Locked out")).toBeVisible();
  await expect(strip(stage, "Mia").getByLabel("locked out")).toBeVisible();
  await expect(stage.getByText("1 locked out")).toBeVisible();
  await expect(stage.locator(".strip")).not.toContainText(
    /earlier|later|spot on/i,
  );
  await shot(stage, "years-locked-out");
  await shot(mia.page, "pad-locked-out");

  // two right answers at once: the first takes the round, the other is in the photo finish (the server's 1 s
  // window). Luca taps (his request is on its way once the tap is dispatched); Sarah's phone sends the same
  // press straight from its session right after, since Luca's result may replace her buttons before a second
  // tap lands. Either may arrive first.
  const button = luca.page.getByRole("button", { name: LABEL[r.right] });
  await expect(button).toBeEnabled();
  await button.dispatchEvent("click");
  const press = await sarah.page.request.post(`api/rooms/${code}/answer`, {
    data: { round: 1, choice: r.right },
  });
  expect(press.ok()).toBe(true);
  // first to 3: one round (at most 2 points) never ends the game, every check below runs on every run
  s = await waitPhase(stage, code, "result");
  const res = s.round!.result!;
  const points = r.right === "exact" ? 2 : 1;
  expect(res.points).toBe(points);
  expect(res.song).toMatchObject({ title: r.song.title, year: r.song.year });
  const winner = pads.find(
    (p) => s.players.find((x) => x.id === res.winnerId)?.name === p.name,
  )!;
  const second = winner === luca ? sarah : luca;
  expect(res.photoFinish).toHaveLength(1);
  await expect(stage.getByText("Round 1 goes to")).toBeVisible();
  await expect(stage.getByText(`${winner.name} +${points}`)).toBeVisible();
  await expect(stage.locator(".photo")).toContainText(second.name);
  await expect(stage.getByText(r.song.title).first()).toBeVisible();
  // standings: the winner on top with the round's points, marked
  const top = stage.locator(".set-row").first();
  await expect(top).toContainText(winner.name);
  await expect(top).toContainText(`${points} ▲`);
  await shot(stage, "years-result-photo-finish");
  await expect(winner.page.getByText("You got it!")).toBeVisible();
  await expect(
    second.page.getByText(`${winner.name} was faster`),
  ).toBeVisible();
  await expect(
    second.page.getByText(
      /Photo finish! You were right behind\.|You were \d\.\d\d s behind/,
    ),
  ).toBeVisible();
  await expect(mia.page.getByText(`${winner.name} was faster`)).toBeVisible();
  await score(winner, points);
  await shot(winner.page, "pad-won");
  await shot(second.page, "pad-photo-finish");

  // the round's winner plays on alone until first to 3
  for (let n = 2; s.phase !== "over"; n++) {
    expect(n).toBeLessThan(8);
    await stage.getByRole("button", { name: "Next round ›" }).click();
    s = await waitPhase(stage, code, "playing");
    expect(s.round!.n).toBe(n);
    r = round(s);
    await winner.page.getByRole("button", { name: LABEL[r.right] }).click();
    s = await waitPhase(stage, code, ["result", "over"]);
  }

  // game over: the podium on the stage, the rank on each phone
  await expect(stage.getByText(`${winner.name} wins!`)).toBeVisible();
  await expect(stage.locator('.podium [data-place="1"]')).toContainText(
    winner.name,
  );
  await expect(winner.page.getByText("You win!")).toBeVisible();
  await expect(mia.page.getByText("Game over")).toBeVisible();
  await shot(stage, "years-podium");
  await shot(winner.page, "pad-game-over");

  // rematch: back to the lobby, scores 0, rounds count from 1 again and every phone may answer
  await stage.getByRole("button", { name: "Rematch" }).click();
  await expect(
    stage.getByRole("button", { name: "Start game · 3 players" }),
  ).toBeVisible();
  for (const p of pads) await score(p, 0);
  await stage.getByRole("button", { name: "Start game · 3 players" }).click();
  s = await waitPhase(stage, code, "playing");
  expect(s.round!.n).toBe(1);
  r = round(s);
  // the winner pressed in the last game's round 1 too: a new round 1 is a new round
  const again = winner.page.getByRole("button", { name: LABEL[r.right] });
  await expect(again).toBeEnabled();
  await again.click();
  // scores from 0 again: a right "spot on" is 2 points, earlier/later 1
  s = await waitPhase(stage, code, "result");
  expect(s.round!.result).toMatchObject({
    winnerId: res.winnerId,
    points: r.right === "exact" ? 2 : 1,
  });
  await expect(winner.page.getByText("You got it!")).toBeVisible();
});

test("buzzer: buzz pauses, reveal by two, judging agrees or the room breaks the tie, nobody buzzes", async ({
  browser,
}) => {
  const { stage, code, pads } = await party(browser, PLAYERS);
  const [mia, luca, sarah] = pads;
  await stage.getByRole("button", { name: "Buzzer" }).click();
  for (const p of pads)
    await expect(
      p.page.getByText(/^Buzzer: say artist \+ title/),
    ).toBeVisible();
  await stage.getByRole("button", { name: "Start game · 3 players" }).click();
  await expect(stage.getByText("Know it? Buzz!")).toBeVisible();
  await expectPlaying(
    stage,
    round(await waitPhase(stage, code, "playing")).song.id,
  );
  // judge votes and waits until the server took it
  const judge = async (p: Pad, label: RegExp) => {
    const [answer] = await Promise.all([
      p.page.waitForResponse((r) => r.url().endsWith(`/rooms/${code}/judge`)),
      p.page
        .getByRole("group", { name: "Judge" })
        .getByRole("button", { name: label })
        .click(),
    ]);
    expect(answer.ok()).toBe(true);
  };

  // round 1: Mia buzzes, the stage stops the clip and asks her to say it
  await mia.page.getByRole("button", { name: "BUZZ" }).click();
  await expect(
    stage.getByText("Mia buzzed — say artist + title!"),
  ).toBeVisible();
  await expect(stage.getByTestId("vinyl")).not.toHaveClass(/spin/);
  await expect.poll(() => clip(stage)).toBeNull(); // faded out and paused
  await expect(mia.page.getByText("Say artist + title!")).toBeVisible();
  await expect(luca.page.getByText("Mia buzzed")).toBeVisible();
  let s = await roomState(stage, code);
  expect(s.phase).toBe("buzzed");
  expect(s.round!.result).toBeNull(); // the song stays secret until the reveal
  await shot(stage, "buzzer-buzzed");
  await shot(mia.page, "pad-say-it");

  // the buzzer and one other reveal: the song is out, judging starts
  await mia.page.getByRole("button", { name: "Reveal the song" }).click();
  await expect(stage.getByText("Reveal · 1 pressed")).toBeVisible();
  await luca.page.getByRole("button", { name: "Reveal the song" }).click();
  await expect(stage.getByText("Did Mia get it?")).toBeVisible();
  s = await roomState(stage, code);
  expect(s.phase).toBe("judging");
  const song1 = round(s).song;
  await expect(sarah.page.locator(".pad-song b").first()).toHaveText(
    song1.title,
  );
  await shot(stage, "buzzer-judging");
  await shot(sarah.page, "pad-judge");

  // buzzer + one other agree on 2
  await judge(mia, /artist \+ title/);
  await judge(luca, /artist \+ title/);
  s = await roomState(stage, code);
  expect(s.phase).toBe("result"); // at once: the judging window running out would give the same points
  expect(s.round!.result).toMatchObject({
    points: 2,
    winnerId: s.players[0].id,
  });
  await expect(stage.getByText("Mia +2")).toBeVisible();
  await expect(stage.getByText("knew artist + title")).toBeVisible();
  await expect(mia.page.getByText("You got it!")).toBeVisible();
  await shot(stage, "buzzer-result");

  // round 2: Luca buzzes, Luca says 2, Sarah 1: Mia's vote breaks the tie (lower median: 1)
  await stage.getByRole("button", { name: "Next round ›" }).click();
  await waitPhase(stage, code, "playing");
  await luca.page.getByRole("button", { name: "BUZZ" }).click();
  await luca.page.getByRole("button", { name: "Reveal the song" }).click();
  await sarah.page.getByRole("button", { name: "Reveal the song" }).click();
  await waitPhase(stage, code, "judging");
  await judge(luca, /artist \+ title/);
  await judge(sarah, /one of them/);
  await expect(stage.getByText("Luca: 2")).toBeVisible();
  await expect(stage.getByText("Sarah: 1")).toBeVisible();
  expect((await roomState(stage, code)).phase).toBe("judging");
  await judge(mia, /one of them/);
  s = await roomState(stage, code);
  expect(s.phase).toBe("result");
  expect(s.round!.result).toMatchObject({
    points: 1,
    winnerId: s.players[1].id,
  });
  await expect(stage.getByText("Luca +1")).toBeVisible();
  await expect(stage.getByText("knew one of them")).toBeVisible();
  await score(luca, 1);

  // round 3: nobody buzzes in 15 s: the reveal, no points
  await stage.getByRole("button", { name: "Next round ›" }).click();
  await waitPhase(stage, code, "playing");
  s = await waitPhase(stage, code, "result");
  expect(s.round!.result).toMatchObject({ points: 0, winnerId: null });
  await expect(stage.getByText("Nobody got it")).toBeVisible();
  await expect(sarah.page.getByText("Nobody got it")).toBeVisible();
  await score(mia, 2);
  await score(sarah, 0);
  await shot(stage, "buzzer-nobody");
});

test("proxy: a phone whose stream a proxy buffers plays on through long polls", async ({
  browser,
}) => {
  const { stage, code, join } = await hostRoom(browser);
  const page = await device(browser, "phone");
  // a TLS-inspecting proxy that buffers: the stream's request never answers, not even its headers
  await page.route(/\/api\/rooms\/[^/]+\/events(\?|$)/, () => {});
  const waits: string[] = [];
  const sentAt = new Map<Request, number>();
  page.on("request", (r) => {
    if (!r.url().includes("/wait")) return;
    waits.push(r.url());
    sentAt.set(r, Date.now());
  });
  await page.goto(join);
  await page.getByLabel("Your name").fill("Mia");
  await page.getByRole("radio", { name: "Mic Drop" }).click();
  await page.getByRole("button", { name: "Join game" }).click();
  await expect(page.getByText("You're in!")).toBeVisible();
  // the stage sees the phone there: its polls are its connection
  const row = stage.locator(".set-row").filter({ hasText: "Mia" });
  await expect(row.getByText("ready")).toBeVisible();
  // the first poll names the stalled stream for the server to end
  expect(waits[0]).toMatch(/\/wait\?cut=[0-9a-f]{32}$/);

  await stage.getByRole("button", { name: "Start game · 1 player" }).click();
  const s = await waitPhase(stage, code, "playing");
  // how long the poll that brings the result was held
  const held = page
    .waitForResponse(
      async (r) =>
        sentAt.has(r.request()) &&
        r.ok() &&
        ((await r.json()) as RoomState).phase === "result",
    )
    .then((r) => Date.now() - sentAt.get(r.request())!);
  await page.getByRole("button", { name: LABEL[round(s).right] }).click();
  const done = await waitPhase(stage, code, "result");
  expect(done.round!.result!.winnerId).toBe(done.players[0].id);
  await expect(page.getByText("You got it!")).toBeVisible();
  // the result answered the poll: one that runs out is held 20 s, longer than a whole round (15 s)
  expect(await held).toBeLessThan(18_000);
  // a reload probes the stream again and falls back again
  const before = waits.length;
  await page.reload();
  await expect(page.getByText("You got it!")).toBeVisible();
  await expect.poll(() => waits.length).toBeGreaterThan(before);
});

test("reconnect: a phone reloaded mid-round gets its player back from the server", async ({
  browser,
}) => {
  const { stage, code, pads } = await party(browser, PLAYERS.slice(0, 2));
  const [mia, luca] = pads;
  await stage.getByRole("button", { name: "Start game · 2 players" }).click();
  const s = await waitPhase(stage, code, "playing");
  const r = round(s);
  await luca.page.getByRole("button", { name: LABEL[r.wrong] }).click();
  await expect(luca.page.getByText("Locked out")).toBeVisible();

  // storage gone too: only the guest cookie and rooms/{code}/me know who this phone is
  for (const p of pads) {
    await p.page.evaluate(() => localStorage.clear());
    await p.page.reload();
    await expect(p.page.getByText(p.name, { exact: true })).toBeVisible();
  }
  await expect(luca.page.getByText("Locked out")).toBeVisible();
  await expect(mia.page.locator(".pad-year")).toHaveText(
    String(s.round!.proposedYear),
  );
  await expect(strip(stage, "Luca").getByLabel("locked out")).toBeVisible();
  await shot(mia.page, "pad-reconnected");
  await mia.page.getByRole("button", { name: LABEL[r.right] }).click();
  const done = await waitPhase(stage, code, "result");
  expect(done.round!.result!.winnerId).toBe(done.players[0].id);
  await expect(mia.page.getByText("You got it!")).toBeVisible();
  expect(done.players).toHaveLength(2);
});

test("end game: the host ends a running round, the stage falls silent, everyone is back in the lobby", async ({
  browser,
}) => {
  const { stage, code, pads } = await party(browser, PLAYERS.slice(0, 2));
  await stage.getByRole("button", { name: "Start game · 2 players" }).click();
  const s = await waitPhase(stage, code, "playing");
  await expectPlaying(stage, round(s).song.id);

  await stage.getByRole("button", { name: "End game" }).click();
  const ask = stage.getByRole("dialog", { name: "End this game?" });
  await expect(ask).toBeVisible();
  await shot(stage, "stage-end-game");
  // the round still runs: its own end would silence the stage too
  expect((await roomState(stage, code)).phase).toBe("playing");
  await ask.getByRole("button", { name: "End game" }).click();
  await waitPhase(stage, code, "lobby");
  await expect(
    stage.getByRole("button", { name: "Start game · 2 players" }),
  ).toBeVisible();
  await expect.poll(() => clip(stage)).toBeNull();
  // stopped early, not played out (a clip's own fade out ends within a second of its end)
  const stoppedAt = await stage.evaluate(
    (file) =>
      (window as unknown as { __media: HTMLMediaElement[] }).__media.find((e) =>
        e.currentSrc.endsWith(file),
      )?.currentTime,
    `/${round(s).song.id}.wav`,
  );
  const { from, length } = s.round!.clip;
  expect(stoppedAt).toBeLessThan(from + length - 1);
  for (const p of pads)
    await expect(p.page.getByText("You're in!")).toBeVisible();
  expect(
    (await roomState(stage, code)).players.every((p) => p.score === 0),
  ).toBe(true);
});

test("leave: a phone leaves mid-round, the round goes on without it, it may join again", async ({
  browser,
}) => {
  const { stage, code, join, pads } = await party(browser, PLAYERS.slice(0, 2));
  const [mia] = pads;
  await stage.getByRole("button", { name: "Start game · 2 players" }).click();
  await waitPhase(stage, code, "playing");
  await expect(strip(stage, "Mia")).toBeVisible();

  await mia.page.getByRole("button", { name: "Leave game" }).click();
  await shot(mia.page, "pad-leave");
  await mia.page.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(mia.page).toHaveURL(/\/reworm\/$/);
  await expect(strip(stage, "Mia")).toHaveCount(0);
  expect((await roomState(stage, code)).players.map((p) => p.name)).toEqual([
    "Luca",
  ]);

  // not a kick: the same phone joins again, as a new player for the next round
  await mia.page.goto(join);
  await mia.page.getByLabel("Your name").fill("Mia");
  await mia.page.getByRole("radio", { name: "Mic Drop" }).click();
  await mia.page.getByRole("button", { name: "Join game" }).click();
  await expect
    .poll(async () =>
      (await roomState(stage, code)).players.map((p) => [p.name, p.score]),
    )
    .toEqual([
      ["Luca", 0],
      ["Mia", 0],
    ]);
});

test("kick: a removed phone is told so and cannot rejoin", async ({
  browser,
}) => {
  const { stage, code, pads } = await party(browser, PLAYERS.slice(0, 2));
  const luca = pads[1];
  await stage.getByRole("button", { name: "Remove Luca" }).click();
  await expect(stage.getByText("Players · 1")).toBeVisible();
  await expect(
    luca.page.getByText("You're not in this game any more. Join again?"),
  ).toBeVisible();
  await luca.page.getByRole("button", { name: "Join game" }).click();
  await expect(luca.page.getByRole("alert")).toHaveText(
    "The host removed you from this game.",
  );
  await luca.page.reload();
  await expect(luca.page.getByRole("alert")).toHaveText(
    "The host removed you from this game.",
  );
  await shot(luca.page, "pad-kicked");
  expect((await roomState(stage, code)).players.map((p) => p.name)).toEqual([
    "Mia",
  ]);
});

test("songs: a category replaces the preselected set, it does not add to it", async ({
  browser,
}) => {
  const { stage, code } = await hostRoom(browser);
  await expect(stage.getByText("Essentials", { exact: true })).toBeVisible();
  await stage.getByRole("button", { name: "Change", exact: true }).click();
  await stage.getByRole("button", { name: "Categories" }).click();
  await stage.getByRole("button", { name: /Number ones/ }).click();
  await expect
    .poll(async () => (await roomState(stage, code)).settings.deck)
    .toMatchObject({ sets: [], categories: ["number-ones"], genres: [] });
  await expect(stage.getByText("Number ones", { exact: true })).toBeVisible();
  await shot(stage, "lobby-deck-category");
});

test("anyone hosts: an iPad without a profile opens and runs the room, only it is the host", async ({
  browser,
}) => {
  const { stage, code, join } = await hostRoom(browser, { admin: false });
  await expect(stage.getByText(/profile/i)).toHaveCount(0);
  const mia = await joinPhone(browser, join, "Mia", "Mic Drop");
  await expect(stage.getByText("Players · 1")).toBeVisible();
  await shot(stage, "host-without-profile");
  const r = await mia.page.request.post(`api/rooms/${code}/start`);
  expect(r.status()).toBe(403);
  await stage.getByRole("button", { name: "Start game · 1 player" }).click();
  await waitPhase(stage, code, "playing");
});
