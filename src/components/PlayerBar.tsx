// The player: a glass pill in the colours of the cover playing (greyed while paused). On the
// left the song, in the middle the controls and the progress, on the right lyrics, queue,
// the Jam, devices and volume. An episode swaps shuffle and repeat for 15 seconds back and forward and
// the sleep timer.
import { memo, useEffect, useRef, useState } from "react";
import { play } from "../api/spotify";
import { useDiscordPresence } from "../state/discord";
import { onPressAnywhere } from "./WindowControls";
import { activeLine, useLyrics } from "../state/lyrics";
import { useProgressMode } from "../state/meter";
import { useNav } from "../state/nav";
import { t } from "../i18n";
import { currentQueue, repeatLabel, usePlayerNow, usePlayerSelect, type NowPlaying } from "../state/player";
import { playerLyrics } from "../state/prefs";
import { carriesSongs, droppedSongs, queueSongs, readDrop, useDrag } from "../state/drag";
import { knownSaved } from "../state/saved";
import { sleepLabel, sleepMenu, useSleep, useSleepTimer } from "../state/sleep";
import { notify, toast } from "../state/toast";
import { toggleMini, useMiniOpen } from "../state/windows";
import { formatDuration } from "../util/format";
import type { Panel } from "../App";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { Cover } from "./Cover";
import { DevicePicker, RemotePill } from "./Devices";
import { JamButton } from "./Jam";
import {
  Back15Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  Forward15Icon,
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
} from "./icons";
import { LikeButton } from "./LikeButton";
import { LyricLine } from "./LyricLine";
import { openPlaylistPicker, trackMenu } from "./menus";
import { ProgressBar } from "./ProgressBar";
import { VolumeCluster } from "./VolumeControls";

/** How far the episode buttons jump. */
const EPISODE_JUMP_MS = 15000;
/**
 * Playback speed for episodes. librespot 0.8 has no speed control: it would take resampling in
 * our own audio output (which shifts the pitch) or a time-stretch. Off until that is decided.
 */
const EPISODE_SPEED = false;

/** Background side effects that belong to the player bar (isolated so Jam/sleep never re-render the bar). */
const PlayerEffects = memo(function PlayerEffects() {
  useSleepTimer();
  useDiscordPresence();
  return null;
});

/** Isolated progress bar + timestamps: only this subtree ticks 4x/sec while playing and visible. */
const PlaybackProgress = memo(function PlaybackProgress() {
  const song = usePlayerSelect((p) => p.track);
  const playing = usePlayerSelect((p) => p.playing);
  const hasRemote = usePlayerSelect((p) => !!p.remoteDevice);
  const getPlayer = usePlayerNow();
  const progressMode = useProgressMode();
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
    <div className="pb-progress">
      <span className="time">{formatDuration(p.position())}</span>
      <ProgressBar
        uri={song?.uri ?? null}
        duration={duration}
        position={p.position}
        playing={playing}
        mode={hasRemote ? "simple" : progressMode}
        disabled={!song || !duration}
        onSeek={p.seek}
      />
      <span className="time">{formatDuration(duration)}</span>
    </div>
  );
});

/** Left side of the player bar: isolated so a song change only re-renders this block and progress. */
const PlayerTrackInfo = memo(function PlayerTrackInfo() {
  const song = usePlayerSelect((p) => p.track);
  const nav = useNav();
  const openMenu = useContextMenu();
  const lyricsPref = playerLyrics.use();
  const episode = !!song?.uri.startsWith("spotify:episode:");
  const songOpen = nav.route.page === "song";
  const toggleSong = () => (songOpen ? nav.back() : nav.go({ page: "song" }));
  const withLine = lyricsPref === "line" || lyricsPref === "both";

  const songMenu = (e: React.MouseEvent) => {
    if (!song) return;
    const sleepItem: MenuItem = { label: t("Sleep timer"), icon: "clock", submenu: () => sleepMenu(song.uri, episode) };
    const items: MenuItem[] = episode
      ? [{ label: t("Go to episode"), icon: "podcast", onClick: () => nav.open(song.uri) }, "separator", sleepItem]
      : [...trackMenu(song, knownSaved(song.uri), nav), "separator", sleepItem];
    openMenu(e, items);
  };

  return (
    <div className="pb-left" onContextMenu={songMenu}>
      {song && (
        <>
          <button className="pb-cover-btn" onClick={toggleSong} aria-label={songOpen ? t("Close the song page") : t("Open the song page")}>
            <Cover src={song.image} className="pb-cover" />
            <span className="pb-cover-hover">{songOpen ? <ChevronDownIcon size={22} /> : <ChevronUpIcon size={22} />}</span>
          </button>
          <div className="pb-text">
            <a className="pb-title" onClick={() => (episode ? nav.open(song.uri) : song.album.uri && nav.open(song.album.uri))} title={song.name}>
              {song.name}
            </a>
            <div className="pb-artists">
              {song.artists.map((a, i) => (
                <span key={a.uri || i}>
                  {i > 0 && ", "}
                  <a onClick={() => (a.uri ? nav.open(a.uri) : episode && nav.open(song.uri))}>{a.name}</a>
                </span>
              ))}
            </div>
            {withLine && !episode && <LyricLine track={song} />}
          </div>
          {song.uri.startsWith("spotify:track:") && (
            <>
              <LikeButton uri={song.uri} className="pb-like" />
              <button
                className="icon-btn pb-add"
                aria-label={t("Add to playlist")}
                title={t("Add to playlist")}
                onClick={(e) => openPlaylistPicker(e.currentTarget, song, nav, openMenu)}
              >
                <PlaylistAddIcon size={18} />
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
});

/** Lyrics button + popup: reads the track only while the popup is open. */
const LyricsControl = memo(function LyricsControl({ hasSong }: { hasSong: boolean }) {
  const nav = useNav();
  const lyricsPref = playerLyrics.use();
  const [lyricsPop, setLyricsPop] = useState(false);
  const songOpen = nav.route.page === "song";
  const toggleSong = () => (songOpen ? nav.back() : nav.go({ page: "song" }));
  const withPopup = lyricsPref === "popup" || lyricsPref === "both";

  return (
    <div className="pb-lyrics">
      <button
        className={`icon-btn ${(withPopup ? lyricsPop : songOpen) ? "on" : ""}`}
        onClick={() => (withPopup ? setLyricsPop(!lyricsPop) : toggleSong())}
        disabled={!hasSong && !songOpen}
        aria-label={t("Lyrics")}
        title={t("Lyrics")}
      >
        <MicIcon size={20} />
      </button>
      {withPopup && lyricsPop && (
        <LyricsPopupHost
          onClose={() => setLyricsPop(false)}
          onOpenPage={() => {
            setLyricsPop(false);
            if (!songOpen) nav.go({ page: "song" });
          }}
        />
      )}
    </div>
  );
});

function LyricsPopupHost({ onClose, onOpenPage }: { onClose: () => void; onOpenPage: () => void }) {
  const song = usePlayerSelect((p) => p.track);
  if (!song) return null;
  return <LyricsPopup track={song} onClose={onClose} onOpenPage={onOpenPage} />;
}

/** `onPanel` toggles the queue; `panel` is the one open. */
export const PlayerBar = memo(function PlayerBar({ panel, onPanel }: { panel: Panel; onPanel: (p: Exclude<Panel, null>) => void }) {
  const hasSong = usePlayerSelect((p) => !!p.track);
  const episode = usePlayerSelect((p) => !!p.track?.uri.startsWith("spotify:episode:"));
  const playing = usePlayerSelect((p) => p.playing);
  const shuffle = usePlayerSelect((p) => p.shuffle);
  const repeat = usePlayerSelect((p) => p.repeat);
  const hasRemote = usePlayerSelect((p) => !!p.remoteDevice);
  const getPlayer = usePlayerNow();
  const openMenu = useContextMenu();
  const miniOpen = useMiniOpen();
  const sleep = useSleep();

  const jump = (ms: number) => {
    const p = getPlayer();
    const duration = p.track?.duration_ms ?? 0;
    p.seek(Math.min(Math.max(0, p.position() + ms), Math.max(0, duration - 1000)));
  };

  const sleepAt = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu({ clientX: r.left, clientY: r.top, preventDefault: () => {} }, sleepMenu(getPlayer().track?.uri ?? null, episode));
  };

  return (
    <footer className={`playerbar ${hasRemote ? "remote" : ""} ${hasSong && !playing ? "paused" : ""} ${hasSong ? "" : "idle"} ${episode ? "episode" : ""}`}>
      <PlayerEffects />
      <RemotePill />
      <QueueDrop />
      <PlayerTrackInfo />

      <div className="pb-center">
        <div className="pb-buttons">
          {episode ? (
            <>
              <button className={`pb-chip pb-sleep ${sleep ? "on" : ""}`} onClick={sleepAt} title={t("Sleep timer")}>
                <ClockIcon size={14} />
                {sleep ? sleepLabel(sleep) : t("Sleep")}
              </button>
              <button className="icon-btn" onClick={() => jump(-EPISODE_JUMP_MS)} aria-label={t("Back 15 seconds")} title={t("Back 15 seconds")}>
                <Back15Icon size={20} />
              </button>
            </>
          ) : (
            <>
              <button
                className={`icon-btn pb-shuffle ${shuffle ? "on" : ""}`}
                onClick={() => getPlayer().setShuffle(!shuffle)}
                disabled={!hasSong}
                aria-label={t("Shuffle")}
                title={shuffle ? t("Shuffle on") : t("Shuffle off")}
              >
                <ShuffleIcon size={18} />
              </button>
              <button className="icon-btn" onClick={() => play.previous().catch(toast)} disabled={!hasSong} aria-label={t("Previous")}>
                <PrevIcon size={20} />
              </button>
            </>
          )}
          <button className="pb-play" onClick={() => getPlayer().toggle()} disabled={!hasSong} aria-label={playing ? t("Pause") : t("Play")}>
            {playing ? <PauseIcon size={20} /> : <PlayIcon size={20} />}
          </button>
          {episode ? (
            <>
              <button className="icon-btn" onClick={() => jump(EPISODE_JUMP_MS)} aria-label={t("Forward 15 seconds")} title={t("Forward 15 seconds")}>
                <Forward15Icon size={20} />
              </button>
              {EPISODE_SPEED ? <button className="pb-chip">1×</button> : <span className="pb-chip-space" />}
            </>
          ) : (
            <>
              <button className="icon-btn" onClick={() => play.next().catch(toast)} disabled={!hasSong} aria-label={t("Next")}>
                <NextIcon size={20} />
              </button>
              <button
                className={`icon-btn pb-repeat ${repeat !== "off" ? "on" : ""}`}
                onClick={() => getPlayer().cycleRepeat()}
                disabled={!hasSong}
                aria-label={t("Repeat")}
                title={repeatLabel(repeat)}
              >
                <RepeatIcon size={18} one={repeat === "one"} />
              </button>
            </>
          )}
        </div>
        <PlaybackProgress />
      </div>

      <div className="pb-right">
        <LyricsControl hasSong={hasSong} />
        <button className={`icon-btn ${panel === "queue" ? "on" : ""}`} onClick={() => onPanel("queue")} aria-label={t("Queue")} title={t("Queue")}>
          <QueueIcon size={20} />
        </button>
        <JamButton />
        <DevicePicker />
        <VolumeCluster />
        <button
          className={`icon-btn pb-mini ${miniOpen ? "on" : ""}`}
          onClick={toggleMini}
          aria-label={t("Mini player")}
          aria-pressed={miniOpen}
          title={t("Mini player (Ctrl M)")}
        >
          <MiniPlayerIcon size={20} />
        </button>
      </div>
    </footer>
  );
});

/** The mic's popup: four lines of the lyrics with the sung one lit, and a way to the song page. */
function LyricsPopup({ track, onClose, onOpenPage }: { track: NowPlaying; onClose: () => void; onOpenPage: () => void }) {
  const playing = usePlayerSelect((p) => p.playing);
  const getPlayer = usePlayerNow();
  const state = useLyrics(track.uri);
  const box = useRef<HTMLDivElement>(null);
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

  const active = activeLine(l, getPlayer().position());

  // Close on a click outside (the mic button toggles it itself) or Escape.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      if (!box.current?.parentElement?.contains(target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    const offDown = onPressAnywhere(onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      offDown();
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  // One line before the sung one and two after; unsynced lyrics show their first four.
  const start = l?.synced ? Math.max(0, Math.min(active - 1, l.lines.length - 4)) : 0;
  const shown = l ? l.lines.slice(start, start + 4) : [];

  return (
    <div className="lyrics-pop" ref={box} role="dialog" aria-label={t("Lyrics")}>
      <div className="lyrics-pop-head">
        <span>{l?.synced ? t("Lyrics · synced") : t("Lyrics")}</span>
        <button className="link" onClick={onOpenPage}>
          {t("Open page")}
        </button>
      </div>
      {state.status === "loading" && <div className="spinner small" />}
      {state.status === "failed" && (
        <p className="lyrics-pop-msg">
          {t("Couldn't load the lyrics.")}{" "}
          <button className="link" onClick={state.retry}>
            {t("Try again")}
          </button>
        </p>
      )}
      {state.status === "ready" && !l && (
        <p className="lyrics-pop-msg">{track.uri.startsWith("spotify:track:") ? t("This song has no lyrics.") : t("Episodes have no lyrics.")}</p>
      )}
      {shown.map((line, k) => (
        <div
          key={start + k}
          className={`lyrics-pop-line ${l!.synced && start + k === active ? "active" : ""}`}
          onClick={() => l!.synced && getPlayer().seek(line.start_ms)}
        >
          {line.words || "♪"}
        </div>
      ))}
    </div>
  );
}

/**
 * While songs, an album or a playlist are dragged, the bar turns into two drop zones: play them
 * right after the song playing, or add them at the end of the queue.
 */
const QueueDrop = memo(function QueueDrop() {
  const drag = useDrag();
  if (!drag) return null;
  return <QueueDropZones />;
});

function QueueDropZones() {
  const trackName = usePlayerSelect((p) => p.track?.name ?? null);
  const queued = usePlayerSelect((p) => p.queue.filter((q) => q.provider === "queue").length);
  const [over, setOver] = useState<"next" | "end" | null>(null);
  const drop = async (where: "next" | "end", e: React.DragEvent) => {
    if (!carriesSongs(e)) return;
    e.preventDefault();
    setOver(null);
    const data = readDrop(e);
    try {
      const uris = await droppedSongs(data);
      if (!uris.length) return notify(t("Nothing there to add to the queue"), { kind: "info" });
      const went = await queueSongs(uris, where === "next", currentQueue);
      const one = uris.length === 1;
      notify(
        went === "next"
          ? one ? t("1 song will play next") : t("{n} songs will play next", { n: uris.length })
          : one ? t("Added 1 song to the queue") : t("Added {n} songs to the queue", { n: uris.length }),
      );
    } catch (err) {
      toast(err);
    }
  };
  const zone = (where: "next" | "end", icon: React.ReactNode, title: string, note: string) => (
    <div
      className={`pb-drop-zone ${over === where ? "on" : ""}`}
      onDragOver={(e) => {
        if (!carriesSongs(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setOver(where);
      }}
      onDragLeave={() => setOver((o) => (o === where ? null : o))}
      onDrop={(e) => drop(where, e)}
    >
      {icon}
      <span>
        <strong>{title}</strong>
        <small>{note}</small>
      </span>
    </div>
  );
  return (
    <div className="pb-drop">
      {zone("next", <NextIcon size={20} />, t("Play next"), trackName ? t("Right after {name}", { name: trackName }) : t("Before the rest of the queue"))}
      {zone(
        "end",
        <QueueIcon size={20} />,
        t("Add to the end of the queue"),
        queued ? (queued === 1 ? t("After the song already there") : t("After the {n} songs already there", { n: queued })) : t("Your queue is empty"),
      )}
    </div>
  );
}
