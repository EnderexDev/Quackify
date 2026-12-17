import { useEffect, useState } from "react";
import { activeLine, useLyrics } from "../state/lyrics";
import { usePlayerNow, usePlayerSelect, type NowPlaying } from "../state/player";

/** The line being sung, under the song's name; nothing when the song has no synced lyrics. */
export function LyricLine({ track }: { track: NowPlaying }) {
  const playing = usePlayerSelect((p) => p.playing);
  const getPlayer = usePlayerNow();
  const state = useLyrics(track.uri);
  const l = state.status === "ready" ? state.lyrics : null;
  const synced = !!l?.synced;
  const [, tick] = useState(0);

  useEffect(() => {
    if (!playing || !synced) return;
    let id = 0;
    const sync = () => {
      if (id) {
        window.clearInterval(id);
        id = 0;
      }
      if (document.visibilityState === "visible") {
        tick((n) => n + 1);
        id = window.setInterval(() => tick((n) => n + 1), 250);
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      if (id) window.clearInterval(id);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [playing, synced]);

  const i = activeLine(l, getPlayer().position());
  const words = i >= 0 ? l!.lines[i].words : "";
  if (!words) return null;
  return (
    <div className="pb-lyric" key={i} title={words}>
      {words === "♪" ? words : `♪ ${words}`}
    </div>
  );
}
