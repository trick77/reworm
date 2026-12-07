import "@testing-library/jest-dom/vitest";
// vitest setupFiles entry (vite.config.ts `test.setupFiles`): jest-dom's matchers on vitest's `expect`.
import { cleanup, configure } from "@testing-library/react";

// A hang guard: findBy*/waitFor return once the state is there, a loaded machine only takes longer.
configure({ asyncUtilTimeout: 30_000 });

// The app's shared preview player plays on fake audio elements (jsdom has no media playback).
vi.mock("../audio/player", async (orig) => {
  const mod = await orig<typeof import("../audio/player")>();
  const { audio } = await import("./audio");
  let p: InstanceType<typeof mod.PreviewPlayer> | null = null;
  return {
    ...mod,
    player: () =>
      (p ??= new mod.PreviewPlayer({ engine: "webaudio", env: audio.env })),
  };
});

afterEach(() => {
  // unmount first: Testing Library's own hook was registered before this one (the import above), so runs after it
  cleanup();
  window.localStorage.clear();
});
