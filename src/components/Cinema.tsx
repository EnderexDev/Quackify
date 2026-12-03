// The cinema mode: the window in full screen over a strong aura, with the cover big and the
// lyrics big beside it (in the middle with no lyrics). A glass bar with every control shows while
// the mouse moves and goes after 3 s still, with the main shortcuts above it; in the corner, what
// plays next (in the last 20 s, and with the bar) and the way out. F11, Escape or the avatar menu.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { play } from "../api/spotify";
import { activeLine, useLyrics } from "../state/lyrics";
import { onMeter, useProgressMode } from "../state/meter";
import { useReducedMotion } from "../state/motion";
import { useNav } from "../state/nav";
import { t } from "../i18n";
import { repeatLabel, usePlayerSelect, usePlayer, type NowPlaying } from "../state/player";
import { cinemaAuto, cinemaFill, cinemaLyrics, lyricsSize, type LyricsSize } from "../state/prefs";
import { toast } from "../state/toast";
import { setCinema, toggleMini, useMiniOpen } from "../state/windows";
import { formatDuration } from "../util/format";
import { useContextMenu } from "./ContextMenu";
import { Cover } from "./Cover";
import { DevicePicker } from "./Devices";
import {
  MicIcon,
  MiniPlayerIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PlaylistAddIcon,
  PrevIcon,
  QueueIcon,
  RepeatIcon,
  ShuffleIcon,
  VolumeIcon,
} from "./icons";
import { LikeButton } from "./LikeButton";
import { openPlaylistPicker } from "./menus";
import { useVolumeWheel, VolumePercent } from "./PlayerBar";
import { ProgressBar } from "./ProgressBar";
import { Slider } from "./Slider";

/** The bar goes after this long without the mouse moving. */
const CALM_MS = 3000;
/** What plays next shows in the song's last this many ms. */
const UP_NEXT_MS = 20000;
/** Without touching the app for this long while music plays, the cinema mode opens by itself. */
const AUTO_MS = 5 * 60 * 1000;
/** The sung line sits second from the top: one line before it shows. */
const LINES_BEFORE = 1;
/** The karaoke fill of the last line lasts at most this long (after it the song may go on bare). */
const LAST_FILL_MS = 6000;

const SIZE_ORDER: LyricsSize[] = ["s", "m", "l"];

// A function, not a constant: the language is only known once the app runs.
const hints = (): [string, string][] => [
  [t("Space"), t("play/pause")],
  ["Shift ← →", t("5s")],
  ["Ctrl ↑ ↓", t("volume")],
  ["Alt Shift B", t("like")],
  ["Alt Shift J", t("lyrics")],
  ["Alt Shift Q", t("queue")],
  ["Esc", t("exit")],
];

export function Cinema({ onQueue }: { onQueue: () => void }) {
  const p = usePlayer();
  const nav = useNav();
  const openMenu = useContextMenu();
  const song = p.track;
  const mode = useProgressMode();
  const lyricsOn = cinemaLyrics.use() === "on";
  const size = lyricsSize.use();
  const miniOpen = useMiniOpen();
  const [, tick] = useState(0);
  const [calm, setCalm] = useState(false);
  const [lastVolume, setLastVolume] = useState(0.5);
  const onVolumeWheel = useVolumeWheel(p);
  const calmTimer = useRef(0);

  const isTrack = !!song?.uri.startsWith("spotify:track:");
  const episode = !!song?.uri.startsWith("spotify:episode:");
  const lyrics = useLyrics(lyricsOn && isTrack ? song!.uri : null);
  const l = lyrics.status === "ready" ? lyrics.lyrics : null;
  const synced = !!l?.synced;
  // Lyrics only when they follow the song: unsynced ones would sit still beside it.
  const withLyrics = lyricsOn && synced;

  // Re-render a few times a second while playing, so the bar and the lyrics move.
  useEffect(() => {
    if (!p.playing) return;
    const id = setInterval(() => tick((n) => n + 1), 200);
    return () => clearInterval(id);
  }, [p.playing]);

  // The bar shows while the mouse moves, and while it is over the bar or a popup is open.
  useEffect(() => {
    const wake = () => {
      setCalm(false);
      clearTimeout(calmTimer.current);
      calmTimer.current = window.setTimeout(() => {
        const busy = document.querySelector(".cinema-controls:hover, .cinema .devices-pop, .menu");
        if (!busy) setCalm(true);
        else wake();
      }, CALM_MS);
    };
    wake();
    window.addEventListener("mousemove", wake);
    window.addEventListener("mousedown", wake);
    return () => {
      clearTimeout(calmTimer.current);
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("mousedown", wake);
    };
  }, []);

  // Escape leaves, unless something open over the cinema takes it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(".cinema .devices-pop, .menu")) return;
      e.preventDefault();
      setCinema(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const duration = song?.duration_ms ?? 0;
  const position = p.position();
  const ending = !!song && duration > 0 && duration - position <= UP_NEXT_MS;
  const active = activeLine(l, position);
  const meta = song ? [song.artists.map((a) => a.name).join(", "), !episode && song.album.name].filter(Boolean).join(" · ") : "";
  const noLyricsNote = !song
    ? ""
    : episode
      ? t("Episode")
      : !lyricsOn
        ? t("Lyrics off")
        : lyrics.status === "loading"
          ? ""
          : l && !synced
            ? t("Lyrics not synced")
            : t("Instrumental, no lyrics");
  const sizeIndex = SIZE_ORDER.indexOf(size);
  const fillOn = cinemaFill.use() === "on";
  const reduced = useReducedMotion();

  // The lyrics slide: every line is there, and the column moves up so the line before the sung
  // one sits at the top. Measured after each render, since a long line wraps to two.
  const lyricsTrack = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    const lines = lyricsTrack.current?.children;
    const top = lines?.[Math.max(0, active - LINES_BEFORE)] as HTMLElement | undefined;
    const next = top ? top.offsetTop : 0;
    if (next !== shift) setShift(next);
  });

  // The karaoke fill of the sung line: one CSS animation as long as the line, started where the
  // song is now. Set again when the line changes or the song pauses or plays, never while it runs
  // (a new delay on a running animation would make it jump).
  const fill = useMemo(() => {
    const line = l?.lines[active];
    if (!fillOn || !line) return null;
    const end = l!.lines[active + 1]?.start_ms ?? Math.min(duration, line.start_ms + LAST_FILL_MS);
    const length = Math.max(200, end - line.start_ms);
    return { length, at: Math.min(length, Math.max(0, p.position() - line.start_ms)), key: `${active}-${p.playing}` };
  }, [fillOn, l, active, p.playing, duration]);

  // The cover pulses with the low notes, like the aura, while the meter runs (Wave and Live).
  const songCol = useRef<HTMLElement>(null);
  useEffect(() => {
    if (reduced || !p.playing) return;
    const off = onMeter((f) => {
      const el = songCol.current?.querySelector<HTMLElement>(".cinema-cover");
      if (!el) return;
      const n = Math.max(1, Math.round(f.bands.length / 6));
      const low = f.bands.slice(0, n).reduce((a, b) => a + b, 0) / n;
      const push = Math.max(0, (low - 0.45) / 0.55);
      el.style.transform = push > 0 ? `scale(${(1 + push * 0.05).toFixed(4)})` : "";
    });
    return () => {
      off();
      const el = songCol.current?.querySelector<HTMLElement>(".cinema-cover");
      if (el) el.style.transform = "";
    };
  }, [reduced, p.playing]);

  return (
    <div className={`cinema ${withLyrics ? "with-lyrics" : "centered"} ${calm ? "calm" : ""} ${p.playing ? "playing" : ""} size-${size}`} role="dialog" aria-label={t("Cinema mode")}>
      <div className="cinema-corner">
        <UpNext show={ending || !calm} />
        <button className="cinema-exit" onClick={() => setCinema(false)}>
          <kbd>Esc</kbd> {t("Exit")}
        </button>
      </div>

      <div className="cinema-stage">
        <section className="cinema-song" ref={songCol}>
          {withLyrics && <SongName t={song!} meta={meta} />}
          {song ? (
            <Cover src={song.image} kind={episode ? "show" : "album"} shaped className="cinema-cover" />
          ) : (
            <div className="cinema-cover cinema-nothing">{t("Play something to see it here.")}</div>
          )}
          {!withLyrics && song && (
            <>
              <SongName t={song} meta={meta} />
              {noLyricsNote && <span className="cinema-pill">{noLyricsNote}</span>}
            </>
          )}
        </section>
        {withLyrics && (
          <section className="cinema-lyrics" aria-live="off">
            <div className="cinema-lyrics-track" ref={lyricsTrack} style={{ transform: `translateY(${-shift}px)` }}>
              {l!.lines.map((line, i) => {
                const far = Math.abs(i - active) > 3 ? "far" : "";
                return (
                  <div key={i} className={`cinema-line ${i === active ? "active" : i < active ? "past" : ""} ${far}`} onClick={() => p.seek(line.start_ms)}>
                    {i === active && fill && line.words ? (
                      <span
                        key={fill.key}
                        className="cinema-fill"
                        style={{ animationDuration: `${fill.length}ms`, animationDelay: `${-fill.at}ms` }}
                      >
                        {line.words}
                      </span>
                    ) : (
                      line.words || "♪"
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      <div className="cinema-bottom">
        <div className="cinema-hints">
          {hints().map(([k, what]) => (
            <span key={k}>
              <b>{k}</b> {what}
            </span>
          ))}
        </div>
        <div className="cinema-controls">
          <div className="cinema-progress">
            <span className="time">{formatDuration(position)}</span>
            <ProgressBar
              uri={song?.uri ?? null}
              duration={duration}
              position={p.position}
              playing={p.playing}
              mode={p.remoteDevice ? "simple" : mode}
              disabled={!song || !duration}
              onSeek={p.seek}
            />
            <span className="time">{formatDuration(duration)}</span>
          </div>
          <div className="cinema-row">
            <div className="cinema-left">
              {isTrack && (
                <>
                  <LikeButton uri={song!.uri} size={20} />
                  <button
                    className="icon-btn"
                    aria-label={t("Add to playlist")}
                    title={t("Add to playlist")}
                    onClick={(e) => openPlaylistPicker(e.currentTarget, song!, nav, openMenu)}
                  >
                    <PlaylistAddIcon size={20} />
                  </button>
                </>
              )}
              {withLyrics && <span className="cinema-pill">{t("Synced lyrics")}</span>}
            </div>
            <div className="cinema-center">
              {!episode && (
                <button
                  className={`icon-btn cinema-toggle ${p.shuffle ? "on" : ""}`}
                  onClick={() => p.setShuffle(!p.shuffle)}
                  disabled={!song}
                  aria-label={t("Shuffle")}
                  aria-pressed={p.shuffle}
                >
                  <ShuffleIcon size={20} />
                </button>
              )}
              <button className="icon-btn" onClick={() => play.previous().catch(toast)} disabled={!song} aria-label={t("Previous")}>
                <PrevIcon size={22} />
              </button>
              <button className="cinema-play" onClick={p.toggle} disabled={!song} aria-label={p.playing ? t("Pause") : t("Play")}>
                {p.playing ? <PauseIcon size={24} /> : <PlayIcon size={24} />}
              </button>
              <button className="icon-btn" onClick={() => play.next().catch(toast)} disabled={!song} aria-label={t("Next")}>
                <NextIcon size={22} />
              </button>
              {!episode && (
                <button
                  className={`icon-btn cinema-toggle ${p.repeat !== "off" ? "on" : ""}`}
                  onClick={p.cycleRepeat}
                  disabled={!song}
                  aria-label={t("Repeat")}
                  title={repeatLabel(p.repeat)}
                >
                  <RepeatIcon size={20} one={p.repeat === "one"} />
                </button>
              )}
            </div>
            <div className="cinema-right">
              <button
                className={`icon-btn cinema-mic ${lyricsOn ? "on" : ""}`}
                onClick={() => cinemaLyrics.set(lyricsOn ? "off" : "on")}
                disabled={!isTrack}
                aria-pressed={lyricsOn}
                aria-label={t("Lyrics")}
                title={lyricsOn ? t("Hide the lyrics") : t("Show the lyrics")}
              >
                <MicIcon size={20} />
              </button>
              {withLyrics && (
                <span className="cinema-sizes">
                  <button
                    className="cinema-size small"
                    onClick={() => lyricsSize.set(SIZE_ORDER[Math.max(0, sizeIndex - 1)])}
                    disabled={sizeIndex === 0}
                    aria-label={t("Smaller lyrics")}
                  >
                    A
                  </button>
                  <button
                    className="cinema-size big"
                    onClick={() => lyricsSize.set(SIZE_ORDER[Math.min(SIZE_ORDER.length - 1, sizeIndex + 1)])}
                    disabled={sizeIndex === SIZE_ORDER.length - 1}
                    aria-label={t("Bigger lyrics")}
                  >
                    A
                  </button>
                </span>
              )}
              <button className="icon-btn" onClick={onQueue} aria-label={t("Queue")} title={t("Queue")}>
                <QueueIcon size={20} />
              </button>
              <DevicePicker />
              <button
                className="icon-btn"
                onWheel={onVolumeWheel}
                aria-label={p.volume === 0 ? t("Unmute") : t("Mute")}
                onClick={() => {
                  if (p.volume > 0) {
                    setLastVolume(p.volume);
                    p.setVolume(0);
                  } else p.setVolume(lastVolume || 0.5);
                }}
              >
                <VolumeIcon size={20} level={p.volume} />
              </button>
              <Slider value={p.volume} onCommit={p.setVolume} live className="volume" onWheel={onVolumeWheel} />
              <VolumePercent value={p.volume} onCommit={p.setVolume} onWheel={onVolumeWheel} />
              <button
                className={`icon-btn ${miniOpen ? "on" : ""}`}
                onClick={() => {
                  setCinema(false);
                  if (!miniOpen) toggleMini();
                }}
                aria-label={t("Mini player")}
                title={t("Mini player")}
              >
                <MiniPlayerIcon size={20} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function SongName({ t, meta }: { t: NowPlaying; meta: string }) {
  return (
    <div className="cinema-name">
      <h1 title={t.name}>{t.name}</h1>
      <div className="cinema-meta">{meta}</div>
    </div>
  );
}

/** The next song in the queue, with its cover. */
function UpNext({ show }: { show: boolean }) {
  const p = usePlayer();
  const uri = p.queue[0]?.uri ?? null;
  const [next, setNext] = useState<NowPlaying | null>(null);
  useEffect(() => {
    setNext(null);
    if (!uri) return;
    let alive = true;
    invoke<NowPlaying[]>("spotify_tracks", { uris: [uri] }).then(
      ([n]) => alive && setNext(n ?? null),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [uri]);
  if (!next) return null;
  return (
    <div className={`cinema-next ${show ? "" : "hidden"}`}>
      <Cover src={next.image} className="cinema-next-cover" />
      <div>
        <div className="cinema-next-label">{t("Up next")}</div>
        <div className="cinema-next-name">{next.name}</div>
        <div className="cinema-next-artist">{next.artists.map((a) => a.name).join(", ")}</div>
      </div>
    </div>
  );
}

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
