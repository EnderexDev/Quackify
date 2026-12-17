// The mini player: the whole of its own small window (mini.rs), always on top. The cover, the
// song, the line being sung, the progress bar in the player's mode, and like, previous, play,
// next and lyrics. The cover opens the song page (and its lyrics) in Quackify; the mic turns it
// into the lyrics version: a taller window with the lyrics in
// the middle, following the song. A song with no lyrics (an instrumental, an episode) keeps the
// compact card, with a line saying so under the artists. Dragged from anywhere that is not a button or a line; the pin
// lets it go behind other windows, the × hides it.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { play } from "../api/spotify";
import { activeLine, useLyrics } from "../state/lyrics";
import { useProgressMode } from "../state/meter";
import { t } from "../i18n";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { toast } from "../state/toast";
import { coverColors, type CoverColors } from "../util/coverColors";
import { Cover } from "./Cover";
import { AppLogo, CloseIcon, MicIcon, NextIcon, PauseIcon, PinIcon, PlayIcon, PrevIcon } from "./icons";
import { LikeButton } from "./LikeButton";
import { LyricLine } from "./LyricLine";
import { ProgressBar } from "./ProgressBar";

/** Before anything plays: the aura's quiet violet and amber. */
const IDLE: CoverColors = { base: "hsl(258 45% 26%)", glow: "hsl(24 55% 40%)" };

function MiniProgress() {
  const song = usePlayerSelect((p) => p.track);
  const playing = usePlayerSelect((p) => p.playing);
  const hasRemote = usePlayerSelect((p) => !!p.remoteDevice);
  const getPlayer = usePlayerNow();
  const mode = useProgressMode();
  const [, tick] = useState(0);

  useEffect(() => {
    if (!playing) return;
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
  }, [playing]);

  const p = getPlayer();
  const duration = song?.duration_ms ?? 0;
  return (
    <ProgressBar
      uri={song?.uri ?? null}
      duration={duration}
      position={p.position}
      playing={playing}
      mode={hasRemote ? "simple" : mode}
      disabled={!song || !duration}
      onSeek={p.seek}
    />
  );
}

export function MiniPlayer() {
  const song = usePlayerSelect((p) => p.track);
  const playing = usePlayerSelect((p) => p.playing);
  const getPlayer = usePlayerNow();
  const [onTop, setOnTop] = useState(true);
  /** null until the saved mode is read: the window already has that mode's height. */
  const [lyricsOn, setLyricsOn] = useState<boolean | null>(null);
  /** Whether the song has lyrics to show. While the next song's load, the last answer holds,
   * so two instrumentals in a row do not flash the tall card. */
  const [hasLyrics, setHasLyrics] = useState(true);
  /** The height the window was last given (true: tall). */
  const sized = useRef<boolean | null>(null);
  const [colors, setColors] = useState<CoverColors>(IDLE);
  const image = song?.image ?? null;

  useEffect(() => {
    if (!image) return setColors(IDLE);
    let alive = true;
    coverColors(image).then((c) => alive && setColors(c));
    return () => {
      alive = false;
    };
  }, [image]);

  useEffect(() => {
    invoke<boolean>("mini_player_lyrics").then(
      (on) => {
        sized.current = on;
        setLyricsOn(on);
      },
      () => setLyricsOn(false),
    );
  }, []);

  // A failed load keeps the tall card: it has the Try again button.
  const lyrics = useLyrics(song?.uri ?? null);
  const known =
    lyrics.status === "loading" ? null : lyrics.status === "failed" || (lyrics.status === "ready" && !!lyrics.lyrics?.lines.length);
  useEffect(() => {
    if (known !== null) setHasLyrics(known);
  }, [known]);
  const tall = !!lyricsOn && hasLyrics;

  useEffect(() => {
    if (lyricsOn === null || sized.current === tall) return;
    sized.current = tall;
    invoke("mini_player_fit", { tall }).catch(() => {
      sized.current = null;
    });
  }, [tall, lyricsOn]);

  // Pressing anywhere but a control moves the window.
  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || (e.target as Element).closest("button, a, input, .progress, .mini-line")) return;
    getCurrentWindow()
      .startDragging()
      .catch(() => {});
  };

  const pin = () => {
    const next = !onTop;
    setOnTop(next);
    invoke("mini_player_on_top", { on: next }).catch((e) => {
      setOnTop(!next);
      toast(e);
    });
  };

  const switchLyrics = () => {
    const next = !lyricsOn;
    const before = sized.current;
    sized.current = next && hasLyrics;
    setLyricsOn(next);
    invoke("mini_player_set_lyrics", { on: next, tall: next && hasLyrics }).catch((e) => {
      sized.current = before;
      setLyricsOn(!next);
      toast(e);
    });
  };

  const isTrack = !!song?.uri.startsWith("spotify:track:");
  const style = { "--aura": colors.base, "--aura-2": colors.glow } as React.CSSProperties;

  return (
    <div
      className={`mini ${song && !playing ? "paused" : ""} ${song ? "" : "idle"} ${tall ? "with-lyrics" : ""}`}
      style={style}
      onMouseDown={onDown}
    >
      <div className="mini-top">
        {song ? (
          <button
            className="mini-cover-btn"
            onClick={() => invoke("mini_player_show_main", { what: "song" })}
            aria-label={t("Lyrics, in Quackify")}
            title={t("Lyrics, in Quackify")}
          >
            <Cover src={song.image} className="mini-cover" />
          </button>
        ) : (
          <AppLogo className="mini-cover mini-logo" />
        )}
        <div className="mini-text">
          <div className="mini-title" title={song?.name}>
            {song?.name ?? t("Nothing playing")}
          </div>
          <div className="mini-artists">{song ? song.artists.map((a) => a.name).join(", ") : t("Play something in Quackify")}</div>
          {song && lyricsOn && !tall ? (
            <div className="mini-note">{isTrack ? t("Instrumental, no lyrics") : t("Episodes have no lyrics")}</div>
          ) : (
            song && isTrack && !lyricsOn && <LyricLine track={song} />
          )}
        </div>
        <div className="mini-window-buttons">
          <button className="icon-btn" onClick={() => invoke("mini_player_close")} aria-label={t("Close the mini player")} title={t("Close")}>
            <CloseIcon size={16} />
          </button>
          <button
            className={`icon-btn mini-pin ${onTop ? "on" : ""}`}
            onClick={pin}
            aria-pressed={onTop}
            aria-label={t("Keep on top")}
            title={onTop ? t("On top of other windows") : t("Behind other windows")}
          >
            <PinIcon size={14} />
          </button>
        </div>
      </div>

      {tall && <MiniLyrics uri={song?.uri ?? null} />}

      <MiniProgress />

      <div className="mini-buttons">
        {isTrack ? <LikeButton uri={song!.uri} size={18} /> : <span className="mini-space" />}
        <button className="icon-btn" onClick={() => play.previous().catch(toast)} disabled={!song} aria-label={t("Previous")}>
          <PrevIcon size={18} />
        </button>
        <button className="mini-play" onClick={() => getPlayer().toggle()} disabled={!song} aria-label={playing ? t("Pause") : t("Play")}>
          {playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
        </button>
        <button className="icon-btn" onClick={() => play.next().catch(toast)} disabled={!song} aria-label={t("Next")}>
          <NextIcon size={18} />
        </button>
        <button
          className={`icon-btn mini-mic ${lyricsOn ? "on" : ""}`}
          onClick={switchLyrics}
          aria-pressed={!!lyricsOn}
          aria-label={t("Lyrics")}
          title={t("Lyrics")}
        >
          <MicIcon size={18} />
        </button>
      </div>
    </div>
  );
}

/** The lyrics version's middle: the whole lyrics, the sung line big and white and kept in the
 * middle, sliding up as the song goes; a click on a line jumps there. Unsynced lyrics scroll by
 * hand; the other states say why there is nothing to follow. */
function MiniLyrics({ uri }: { uri: string | null }) {
  const playing = usePlayerSelect((p) => p.playing);
  const getPlayer = usePlayerNow();
  const state = useLyrics(uri);
  const box = useRef<HTMLDivElement>(null);
  const lines = useRef<(HTMLDivElement | null)[]>([]);
  const [offset, setOffset] = useState(0);
  const [, tick] = useState(0);
  const l = state.status === "ready" ? state.lyrics : null;
  const synced = !!l?.synced;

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

  const active = activeLine(l, getPlayer().position());

  // The sung line's middle on the box's middle (the first line's, before it starts).
  useLayoutEffect(() => {
    const line = lines.current[Math.max(active, 0)];
    if (!synced || !box.current || !line) return setOffset(0);
    setOffset(box.current.clientHeight / 2 - (line.offsetTop + line.offsetHeight / 2));
  }, [active, synced, l]);

  if (!uri) return <div className="mini-lyrics-note" />;
  if (!uri.startsWith("spotify:track:")) return <div className="mini-lyrics-note">{t("Episode")}</div>;
  if (state.status === "loading" || state.status === "none")
    return (
      <div className="mini-lyrics-note">
        <div className="spinner" />
      </div>
    );
  if (state.status === "failed")
    return (
      <div className="mini-lyrics-note">
        {t("Couldn't load the lyrics")}
        <button className="pill-btn white" onClick={state.retry}>
          {t("Try again")}
        </button>
      </div>
    );
  if (!l || !l.lines.length) return <div className="mini-lyrics-note">{t("Instrumental, no lyrics")}</div>;

  return (
    <div ref={box} className={`mini-lyrics ${synced ? "synced" : "unsynced"}`} aria-live="off">
      <div className="mini-lyrics-track" style={synced ? { transform: `translateY(${offset}px)` } : undefined}>
        {l.lines.map((line, i) => (
          <div
            key={i}
            ref={(el) => {
              lines.current[i] = el;
            }}
            className={`mini-line ${i === active ? "active" : i < active ? "past" : ""}`}
            onClick={synced ? () => getPlayer().seek(line.start_ms) : undefined}
          >
            {line.words || "♪"}
          </div>
        ))}
      </div>
    </div>
  );
}
