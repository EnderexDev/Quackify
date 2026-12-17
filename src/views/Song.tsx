// The song page: what is playing, big, over a strong aura. On the left the cover, the song, its
// buttons and a card for each of its artists; on the right the lyrics, following the song: the line being sung
// grows and lights up and stays in view, and clicking a line seeks to it.
import { useEffect, useRef, useState } from "react";
import { artist as fetchArtist } from "../api/spotify";
import { t } from "../i18n";
import type { Artist } from "../api/types";
import { Cover } from "../components/Cover";
import { useContextMenu } from "../components/ContextMenu";
import { openCredits } from "../components/Credits";
import { HeartIcon, HeartOutlineIcon, MicIcon, MoreIcon, PlaylistAddIcon } from "../components/icons";
import { Empty } from "./common";
import { Pills } from "./pageHead";
import { SaveButton } from "../components/LikeButton";
import { openPlaylistPicker, trackMenu } from "../components/menus";
import { activeLine, useLyrics } from "../state/lyrics";
import { lyricsSize, type LyricsSize } from "../state/prefs";
import { useNav } from "../state/nav";
import { usePlayerNow, usePlayerSelect, type NowPlaying } from "../state/player";
import { useSaved } from "../state/saved";
import { formatCount, formatDuration } from "../util/format";

/** After the user scrolls by hand, the view leaves the scroll alone for this long. */
const MANUAL_SCROLL_MS = 3000;

const SIZES: { id: LyricsSize; label: string }[] = [
  { id: "s", label: "S" },
  { id: "m", label: "M" },
  { id: "l", label: "L" },
];

export function SongView() {
  const track = usePlayerSelect((p) => p.track);
  if (!track)
    return (
      <div className="song-page empty">
        <div className="kit-card">
          <p>{t("Play a song to see it here.")}</p>
        </div>
      </div>
    );
  return (
    <div className="song-page">
      <div className="song-grid">
        <SongInfo track={track} />
        <SongLyrics uri={track.uri} />
      </div>
    </div>
  );
}

function SongInfo({ track }: { track: NowPlaying }) {
  const nav = useNav();
  const openMenu = useContextMenu();
  const episode = track.uri.startsWith("spotify:episode:");
  const isTrack = track.uri.startsWith("spotify:track:");
  const [saved, toggleSaved] = useSaved(isTrack ? track.uri : null);
  return (
    <section className={`kit-card song-info ${episode ? "" : "with-corner"}`}>
      <Cover src={track.image} className="song-cover" />
      <div className="song-head">
        <div className="song-kind">{episode ? t("Episode") : t("Song")}</div>
        <h1 className="kit-title song-title" title={track.name}>
          {track.name}
          {track.artists.length > 0 && (
            <span className="kit-dim song-artists-dim">
              {track.artists.map((a, i) => (
                <span key={a.uri || i}>
                  {i > 0 && ", "}
                  <a onClick={() => (a.uri ? nav.open(a.uri) : episode && nav.open(track.uri))}>{a.name}</a>
                </span>
              ))}
            </span>
          )}
        </h1>
        <div className="song-meta">
          {[
            track.album.name && !episode && (
              <a key="a" onClick={() => track.album.uri && nav.open(track.album.uri)}>
                {track.album.name}
              </a>
            ),
            track.duration_ms > 0 && formatDuration(track.duration_ms),
          ]
            .filter(Boolean)
            .map((x, i) => (
              <span key={i}>
                {i > 0 && " · "}
                {x}
              </span>
            ))}
        </div>
      </div>

      <div className="song-actions">
        {isTrack && (
          <button className={`pill-btn ${saved ? "liked" : ""}`} disabled={saved === undefined} onClick={toggleSaved}>
            {saved ? <HeartIcon size={16} /> : <HeartOutlineIcon size={16} />}
            {saved ? t("Liked") : t("Like")}
          </button>
        )}
        {isTrack && (
          <button className="pill-btn" onClick={(e) => openPlaylistPicker(e.currentTarget, track, nav, openMenu)}>
            <PlaylistAddIcon size={16} />
            {t("Add to playlist")}
          </button>
        )}
        {episode && (
          <button className="pill-btn" onClick={() => nav.open(track.uri)}>
            {t("Go to episode")}
          </button>
        )}
        {!episode && (
          <button
            className="kit-corner-btn song-more"
            aria-label={t("More")}
            title={t("More options")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openMenu(
                {
                  clientX: r.left,
                  clientY: r.bottom,
                  preventDefault: () => {},
                },
                trackMenu(track, saved, nav),
              );
            }}
          >
            <MoreIcon size={16} />
          </button>
        )}
      </div>

      {isTrack && (
        <div className="song-artists">
          {track.artists
            .filter((a) => a.uri.startsWith("spotify:artist:"))
            .map((a) => (
              <ArtistCard key={a.uri} uri={a.uri} name={a.name} />
            ))}
          <button className="link song-credits" onClick={() => openCredits(track.uri)}>
            {t("Credits")}
          </button>
        </div>
      )}
    </section>
  );
}

/** One of the song's artists: photo, name and monthly listeners, with a Follow button. Shows the
 *  name from the song at once and fills in the rest when the artist's page answers (cached, so
 *  opening the artist afterwards is instant). */
function ArtistCard({ uri, name }: { uri: string; name: string }) {
  const nav = useNav();
  const [info, setInfo] = useState<{ uri: string; value: Artist } | null>(null);

  useEffect(() => {
    let alive = true;
    fetchArtist(uri).then(
      (value) => alive && setInfo({ uri, value }),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [uri]);
  const artist = info?.uri === uri ? info.value : null;

  return (
    <div className="song-artist" onClick={() => nav.open(uri)}>
      <Cover src={artist?.image ?? null} kind="artist" className="song-artist-image" />
      <div className="song-artist-text">
        <div className="song-artist-name">
          {artist?.name || name}
          {artist?.verified && (
            <span className="song-verified" title={t("Verified artist")}>
              ✓
            </span>
          )}
        </div>
        {artist && artist.monthlyListeners !== null && (
          <div className="muted small">{t("{n} monthly listeners", { n: formatCount(artist.monthlyListeners) })}</div>
        )}
      </div>
      <div className="song-artist-buttons" onClick={(e) => e.stopPropagation()}>
        <SaveButton uri={uri} kind="artist" />
      </div>
    </div>
  );
}

function SongLyrics({ uri }: { uri: string }) {
  const playing = usePlayerSelect((p) => p.playing);
  const getPlayer = usePlayerNow();
  const state = useLyrics(uri);
  const size = lyricsSize.use();
  const setSize = lyricsSize.set;
  const [, tick] = useState(0);
  const lines = useRef<(HTMLDivElement | null)[]>([]);
  const scrolledAt = useRef(0);
  const dragging = useRef(false);

  const l = state.status === "ready" ? state.lyrics : null;
  const synced = !!l?.synced;

  // Re-render a few times a second while playing synced lyrics and visible, so the sung line moves.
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
        id = window.setInterval(() => tick((n) => n + 1), 200);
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

  // Scrolling by hand (wheel, touch, the scrollbar, scroll keys) pauses following the song.
  // Only user input counts: the scroll events of following the song itself would too.
  useEffect(() => {
    const manual = () => (scrolledAt.current = Date.now());
    const inMain = (e: Event) => (e.target as Element | null)?.closest?.(".main");
    // The lyrics scroll in their own column (the page scrolls instead in a narrow window).
    const onWheel = (e: Event) => inMain(e) && manual();
    // A press on the scroll container itself, not on a line inside it, is a press on its
    // scrollbar: the pause lasts the whole drag, counted from when it ends.
    const onDown = (e: Event) => {
      if (!(e.target as Element | null)?.matches?.(".main, .song-lyrics-body")) return;
      dragging.current = true;
      manual();
    };
    const onUp = () => {
      if (!dragging.current) return;
      dragging.current = false;
      manual();
    };
    const onKey = (e: KeyboardEvent) => ["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) && manual();
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("touchmove", onWheel, {
      capture: true,
      passive: true,
    });
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("wheel", onWheel, true);
      window.removeEventListener("touchmove", onWheel, true);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  // Brings the sung line into view; while the user scrolls by hand, waits and tries again,
  // so following resumes once the pause is over even if the line has not changed.
  useEffect(() => {
    if (active < 0) return;
    let timer = 0;
    const follow = () => {
      const left = MANUAL_SCROLL_MS - (Date.now() - scrolledAt.current);
      if (dragging.current || left > 0) {
        timer = window.setTimeout(follow, dragging.current ? 250 : left);
        return;
      }
      lines.current[active]?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      });
    };
    follow();
    return () => clearTimeout(timer);
  }, [active]);

  return (
    <section className={`kit-card song-lyrics size-${size}`}>
      <div className="song-lyrics-head">
        <h2>{t("Lyrics")}</h2>
        {l?.synced && <span className="muted small">{t("synced")}</span>}
        <Pills className="song-lyrics-size" label={t("Lyrics size")} options={SIZES} value={size} onChange={setSize} />
      </div>
      <div className="song-lyrics-body">
        {state.status === "loading" && <div className="spinner" />}
        {state.status === "failed" && (
          <Empty className="song-lyrics-state" title={t("Couldn't load the lyrics")} text={t("Try again in a moment.")}>
            <button className="pill-btn white" onClick={state.retry}>
              {t("Try again")}
            </button>
          </Empty>
        )}
        {state.status === "ready" && !l && (
          <Empty
            className="song-lyrics-state"
            icon={<MicIcon size={20} />}
            title={uri.startsWith("spotify:track:") ? t("This song has no lyrics") : t("Episodes have no lyrics")}
            text={t("Instrumentals, episodes and local files don't have them.")}
          />
        )}
        {l && (
          <>
            {!l.synced && <p className="song-lyrics-note">{t("These lyrics don't follow the song yet")}</p>}
            <div className={`lyrics ${l.synced ? "synced" : ""}`}>
              {l.lines.map((line, i) => (
                <div
                  key={i}
                  ref={(el) => {
                    lines.current[i] = el;
                  }}
                  className={`lyrics-line ${i === active ? "active" : i < active ? "past" : ""}`}
                  onClick={() => l.synced && getPlayer().seek(line.start_ms)}
                >
                  {line.words || "♪"}
                </div>
              ))}
            </div>
            {l.provider && <p className="song-lyrics-provider">{t("Lyrics provided by {name}", { name: l.provider })}</p>}
          </>
        )}
      </div>
    </section>
  );
}
