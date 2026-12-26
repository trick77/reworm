import { useEffect, useEffectEvent } from "react";

// useKeydown: `on` of the latest render hears every key pressed in the window while `enabled`.
export function useKeydown(on: (e: KeyboardEvent) => void, enabled = true) {
  const latest = useEffectEvent(on);
  useEffect(() => {
    if (!enabled) return;
    const h = (e: KeyboardEvent) => latest(e);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [enabled]);
}

// Keys on a focused control belong to it: Space and Enter press a button, arrows move through a radio group or a
// slider.
export const CONTROLS = "button, a[href], input";
// Enter only presses these; a slider has no use for it.
export const PRESSABLE = "button, a[href]";

export const focusIn = (t: EventTarget | null, selector: string) =>
  t instanceof Element && t.closest(selector) != null;
