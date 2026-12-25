import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { fakeEnv } from "../audio/fakes";
import Gallery from "./Gallery";

// The gallery's audio demo plays through the shared player; give it fakes instead of jsdom's media.
const fake = fakeEnv();
vi.mock("../audio/player", async (orig) => {
  const mod = await orig<typeof import("../audio/player")>();
  let p: InstanceType<typeof mod.PreviewPlayer> | null = null;
  return {
    ...mod,
    player: () =>
      (p ??= new mod.PreviewPlayer({ engine: "webaudio", env: fake.env })),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Gallery", () => {
  it("renders the component sections", () => {
    render(<Gallery />);
    for (const t of [
      "Buttons",
      "Avatars · 12",
      "Year card · answers",
      "Reveal · bullseye",
    ])
      expect(screen.getByText(t)).toBeInTheDocument();
  });

  it("drives the demos: tabs, chips, avatar, answers", () => {
    render(<Gallery />);
    fireEvent.click(screen.getByRole("button", { name: "Train" }));
    expect(screen.getByRole("button", { name: "Train" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    const mega = screen.getByRole("button", { name: /Mega Mix/ });
    fireEvent.click(mega);
    expect(mega).toHaveClass("on");
    fireEvent.click(mega);
    expect(mega).not.toHaveClass("on");
    fireEvent.click(screen.getByRole("button", { name: "Hard" }));
    expect(screen.getByRole("button", { name: "Hard" })).toHaveClass("on");
    fireEvent.click(screen.getByRole("radio", { name: "Woofer" }));
    expect(screen.getByRole("radio", { name: "Woofer" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.keyDown(window, { key: "ArrowRight" });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText("Answered: later")).toBeInTheDocument();
  });

  it("plays a preview, pauses, switches engine", async () => {
    render(<Gallery />);
    const card = screen.getByText("Next").closest(".card") as HTMLElement;
    const ctl = within(card);
    fireEvent.click(ctl.getByRole("button", { name: "Play" }));
    const el = fake.audios.at(-1)!;
    expect(el.src).toContain("audio-ssl.itunes.apple.com");
    expect(ctl.getByText(/Like a Prayer/)).toBeInTheDocument();
    fireEvent.click(ctl.getByRole("button", { name: "Pause" }));
    await act(() => vi.advanceTimersByTimeAsync(400));
    fireEvent.click(ctl.getByRole("button", { name: "Play" }));
    fireEvent.click(ctl.getByRole("button", { name: "Next" }));
    expect(ctl.getByText(/Dancing Queen/)).toBeInTheDocument();
    fireEvent.click(ctl.getByRole("button", { name: "Replay" }));
    fireEvent.click(ctl.getByRole("button", { name: "<audio>" }));
    expect(ctl.getByRole("button", { name: "<audio>" })).toHaveClass("on");
    expect(window.localStorage.getItem("reworm.audioEngine")).toBe("element");
  });
});
