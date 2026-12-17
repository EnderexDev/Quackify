import { useEffect } from "react";
import { usePlayerSelect } from "./player";
import { cinemaAuto } from "./prefs";
import { setCinema } from "./windows";

/** Without touching the app for this long while music plays, the cinema mode opens by itself. */
const AUTO_MS = 5 * 60 * 1000;

/**
 * With the setting on, the cinema mode opens by itself after 5 minutes without touching the
 * app while music plays here in front of you (the window shown and focused).
 */
export function useCinemaAuto(open: boolean) {
  // Only whether it plays: this runs in the shell, which must not re-render on every player change.
  const playing = usePlayerSelect((p) => p.playing);
  const auto = cinemaAuto.use() === "on";
  const armed = auto && playing && !open;
  useEffect(() => {
    if (!armed) return;
    let timer = 0;
    const arm = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (document.visibilityState === "visible" && document.hasFocus()) setCinema(true);
        else arm();
      }, AUTO_MS);
    };
    arm();
    const events = ["mousemove", "mousedown", "keydown", "wheel"] as const;
    events.forEach((e) => window.addEventListener(e, arm, { passive: true }));
    window.addEventListener("focus", arm);
    return () => {
      clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, arm));
      window.removeEventListener("focus", arm);
    };
  }, [armed]);
}
