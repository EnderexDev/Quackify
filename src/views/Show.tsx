// Podcasts: a show's page (header, follow, every episode as you scroll) and an episode's page.
import { useEffect, useRef, useState } from "react";
import { episode as loadEpisode, play, show as loadShow, showEpisodes } from "../api/spotify";
import { formatDay } from "../api/normalize";
import { t } from "../i18n";
import type { Episode, EpisodePage } from "../api/types";
import { useContextMenu, type MenuItem } from "../components/ContextMenu";
import { CheckIcon, MoreIcon, PauseIcon, PlayIcon, QueueIcon, SearchIcon } from "../components/icons";
import { Cover } from "../components/Cover";
import { SaveButton } from "../components/LikeButton";
import { copy, followMenu, webLink } from "../components/menus";
import { PlayButton } from "../components/PlayButton";
import { useNav } from "../state/nav";
import { useSaved } from "../state/saved";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { notify, toast  } from "../state/toast";
import { formatCount, formatLength } from "../util/format";
import { useAsync } from "../util/useAsync";
import { Failed, Loading } from "./common";
import { LengthStat, PageHead, Pills, Stat } from "./pageHead";

/** Which episodes the list shows: all, the ones not started, or the ones left halfway. */
type EpisodeFilter = "all" | "unplayed" | "progress";
// A function: read when drawn, in the language shown then.
const filters = (): { id: EpisodeFilter; label: string }[] => [
  { id: "all", label: t("All") },
  { id: "unplayed", label: t("Unplayed") },
  { id: "progress", label: t("In progress") },
];
/** An episode is new for a week after it comes out, until it is played. */
const NEW_MS = 7 * 86_400_000;

/** `playedMs` is where it stopped when the page loaded; the episode playing passes its live position. */
const matches = (e: Episode, filter: EpisodeFilter, text: string, playedMs = e.playedMs) =>
  (filter === "all" || (filter === "unplayed" ? !e.finished && playedMs === 0 : !e.finished && playedMs > 0)) &&
  (!text || e.name.toLowerCase().includes(text) || e.description.toLowerCase().includes(text));

export function ShowView({ uri }: { uri: string }) {
  const getPlayer = usePlayerNow();
  const isCurrent = usePlayerSelect((p) => p.contextUri === uri);
  const isPlaying = usePlayerSelect((p) => p.contextUri === uri && p.playing);
  const openMenu = useContextMenu();
  const [following] = useSaved(uri);
  const [filter, setFilter] = useState<EpisodeFilter>("all");
  const [text, setText] = useState("");
  const { data, error, loading, retry } = useAsync(() => Promise.all([loadShow(uri), showEpisodes(uri, 0)]), uri);
  if (error) return <Failed error={error} onRetry={retry} />;
  if (loading || !data) return <Loading />;
  const [s, first] = data;
  // The show's context starts with the newest episode, as Spotify does.
  const playShow = () => (isCurrent ? getPlayer().toggle() : play.context(uri).catch(toast));

  return (
    <div className="page collection show" style={{ ["--tint" as string]: s.color ?? "#3a3a3a" }}>
      <PageHead
        cover={<Cover src={s.image} kind="show" shaped className="head-cover" />}
        kind={t("Podcast")}
        title={
          <>
            {s.name}
            {s.publisher && <span className="kit-dim head-dim">{s.publisher}</span>}
          </>
        }
        long={s.name.length + s.publisher.length > 34}
        stats={
          <>
            {first.total > 0 && <Stat label={t("Episodes")} value={formatCount(first.total)} />}
            {s.rating !== null && <Stat label={t("Rating")} value={s.rating.toFixed(1)} unit="★" />}
          </>
        }
        more={{ label: t("More options for {name}", { name: s.name }), onClick: (e) => openMenu(e, followMenu(uri, following)) }}
        actions={
          <>
            <PlayButton size={56} playing={isPlaying} onClick={playShow} />
            <SaveButton uri={uri} kind="show" />
          </>
        }
      >
        {s.description && <p className="head-desc">{s.description}</p>}
        {s.topics.length > 0 && (
          <div className="head-chips">
            {s.topics.map((t) => (
              <span key={t} className="chip">
                {t}
              </span>
            ))}
          </div>
        )}
      </PageHead>
      <div className="page-bar">
        <Pills options={filters()} value={filter} onChange={setFilter} label={t("Episodes")} className="episode-filters" />
        <div className="list-tools">
          <label className="list-search">
            <SearchIcon size={16} />
            <input
              value={text}
              placeholder={t("Search episodes")}
              onChange={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                setText("");
                e.currentTarget.blur();
              }}
            />
          </label>
        </div>
      </div>
      <Episodes showUri={uri} first={first} filter={filter} text={text.trim().toLowerCase()} />
    </div>
  );
}

function Episodes({ showUri, first, filter, text }: { showUri: string; first: EpisodePage; filter: EpisodeFilter; text: string }) {
  const [episodes, setEpisodes] = useState<Episode[]>(first.episodes);
  const [next, setNext] = useState<number | null>(first.next);
  // A page that failed: the list stops there until Try again, the cursor kept.
  const [failed, setFailed] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const loadingMore = useRef(false);
  const playingUri = usePlayerSelect((p) => p.track?.uri);
  // The one playing has started, whatever the page loaded with.
  const shown = episodes.filter((e) => matches(e, filter, text, e.uri === playingUri ? Math.max(e.playedMs, 1) : e.playedMs));

  // Next page when the end of the list comes into view, also while filtering, so a filter
  // that hides most of a page still reaches the older episodes.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || next === null || failed) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting || loadingMore.current) return;
        loadingMore.current = true;
        showEpisodes(showUri, next)
          .then((page) => {
            setEpisodes((prev) => [...prev, ...page.episodes]);
            setNext(page.episodes.length ? page.next : null);
          })
          .catch((e) => {
            toast(e);
            setFailed(true);
          })
          .finally(() => (loadingMore.current = false));
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [next, showUri, failed]);

  if (episodes.length === 0) return <p className="muted pad">{t("No episodes yet.")}</p>;
  return (
    <div className="episode-list kit-card">
      {shown.map((e) => (
        <EpisodeRow key={e.uri} episode={e} contextUri={showUri} />
      ))}
      {shown.length === 0 && next === null && <p className="muted pad">{t("No episodes here.")}</p>}
      {next !== null &&
        (failed ? (
          <p className="muted pad">
            {t("Could not load more episodes.")}{" "}
            <button className="link" onClick={() => setFailed(false)}>
              {t("Try again")}
            </button>
          </p>
        ) : (
          <div ref={sentinel} className="more">
            <div className="spinner small" />
          </div>
        ))}
    </div>
  );
}

/** Minutes left, from where it stopped or where it plays now. */
function minutesLeft(e: Episode, at: number) {
  return Math.max(1, Math.round((e.durationMs - at) / 60000));
}

/** "Oct 20, 2026 • 52 min" */
function episodeWhen(e: Episode) {
  return [formatDay(e.released), formatLength(e.durationMs)].filter(Boolean).join(" • ");
}

function episodeMenu(e: Episode, playThis: () => void, nav: ReturnType<typeof useNav>, playing = false): MenuItem[] {
  return [
    { label: playing ? t("Pause") : t("Play"), icon: playing ? "pause" : "play", onClick: playThis },
    { label: t("Add to queue"), icon: "queue", onClick: () => play.addToQueue(e.uri).then(() => notify(t("Added to queue")), toast) },
    "separator",
    { label: t("Go to podcast"), icon: "podcast", onClick: () => e.show.uri && nav.open(e.show.uri), disabled: !e.show.uri },
    { label: t("Copy episode link"), icon: "link", onClick: () => copy(webLink(e.uri)) },
  ];
}

function EpisodeRow({ episode: e, contextUri }: { episode: Episode; contextUri: string }) {
  const nav = useNav();
  const getPlayer = usePlayerNow();
  const isCurrent = usePlayerSelect((p) => p.track?.uri === e.uri);
  const isPlaying = usePlayerSelect((p) => p.track?.uri === e.uri && p.playing);
  const openMenu = useContextMenu();
  const at = isCurrent ? getPlayer().position() : e.playedMs;
  const halfway = !e.finished && at > 0 && e.durationMs > at;
  const age = e.released ? Date.now() - new Date(e.released).getTime() : -1;
  const isNew = !e.finished && e.playedMs === 0 && age >= 0 && age < NEW_MS;
  const playThis = () => (isCurrent ? getPlayer().toggle() : play.context(contextUri, e.uri).catch(toast));
  const menu = episodeMenu(e, playThis, nav, isPlaying);

  return (
    <div
      className={`episode-row ${isCurrent ? "current" : ""} ${e.finished ? "played" : ""}`}
      role="link"
      tabIndex={0}
      aria-label={e.name}
      onClick={() => nav.open(e.uri)}
      onKeyDown={(ev) => ev.key === "Enter" && ev.target === ev.currentTarget && nav.open(e.uri)}
      onContextMenu={(ev) => openMenu(ev, menu)}
    >
      <Cover src={e.image} kind="show" className="episode-cover" />
      <div className="episode-text">
        <div className="episode-name">{e.name}</div>
        <p className="episode-desc">{e.description}</p>
        <div className="episode-foot">
          {isNew && <span className="episode-new">{t("NEW")}</span>}
          <span>{episodeWhen(e)}</span>
          {halfway && (
            <>
              <span className="episode-progress">
                <span style={{ width: `${Math.min(100, (at / e.durationMs) * 100)}%` }} />
              </span>
              <b className="episode-left">{t("{n} min left", { n: minutesLeft(e, at) })}</b>
            </>
          )}
          {e.finished && (
            <span className="episode-played">
              <CheckIcon size={12} /> {t("Played")}
            </span>
          )}
        </div>
      </div>
      <div className="episode-actions" onClick={(ev) => ev.stopPropagation()}>
        <button className="icon-btn" aria-label={t("Add to queue")} title={t("Add to queue")} onClick={() => play.addToQueue(e.uri).then(() => notify(t("Added to queue")), toast)}>
          <QueueIcon size={18} />
        </button>
        <button className="icon-btn" aria-label={t("More options for {name}", { name: e.name })} title={t("More options")} onClick={(ev) => openMenu(ev, menu)}>
          <MoreIcon size={18} />
        </button>
        <button className={`episode-play ${isCurrent ? "on" : ""}`} aria-label={isPlaying ? t("Pause") : t("Play")} onClick={playThis}>
          {isPlaying ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
        </button>
      </div>
    </div>
  );
}

export function EpisodeView({ uri }: { uri: string }) {
  const nav = useNav();
  const getPlayer = usePlayerNow();
  const isCurrent = usePlayerSelect((p) => p.track?.uri === uri);
  const isPlaying = usePlayerSelect((p) => p.track?.uri === uri && p.playing);
  const openMenu = useContextMenu();
  const { data: e, error, loading, retry } = useAsync(() => loadEpisode(uri), uri);
  if (error) return <Failed error={error} onRetry={retry} />;
  if (loading || !e) return <Loading />;
  const playThis = () =>
    isCurrent ? getPlayer().toggle() : (e.show.uri ? play.context(e.show.uri, uri) : play.tracks([uri], 0)).catch(toast);
  const at = isCurrent ? getPlayer().position() : e.finished ? e.durationMs : e.playedMs;
  const share = e.durationMs > 0 ? Math.min(100, Math.round((at / e.durationMs) * 100)) : 0;
  const halfway = !e.finished && at > 0 && e.durationMs > at;

  return (
    <div className="page collection episode-page" style={{ ["--tint" as string]: "#5a3a2a" }}>
      <PageHead
        cover={<Cover src={e.image} kind="show" shaped className="head-cover" />}
        kind={t("Episode")}
        title={
          <>
            {e.name}
            {e.show.name && (
              <span className="kit-dim head-dim">
                {e.show.uri ? (
                  <a className="head-link" onClick={() => nav.open(e.show.uri)}>
                    {e.show.name}
                  </a>
                ) : (
                  e.show.name
                )}
              </span>
            )}
          </>
        }
        long={e.name.length + (e.show.name?.length ?? 0) > 34}
        stats={
          <>
            {e.durationMs > 0 && <LengthStat label={t("Duration")} ms={e.durationMs} />}
            {at > 0 && <Stat className="episode-heard" label={t("Heard")} value={share} unit="%" />}
          </>
        }
        more={{
          label: t("More options for {name}", { name: e.name }),
          onClick: (ev) => openMenu(ev, episodeMenu(e, playThis, nav, isPlaying)),
        }}
        actions={
          <>
            <PlayButton size={56} playing={isPlaying} onClick={playThis} />
            {halfway && !isCurrent && <span className="muted">{t("Continue where you stopped")}</span>}
          </>
        }
      >
        <p className="head-meta">
          {[formatDay(e.released), halfway ? t("{n} min left", { n: minutesLeft(e, at) }) : e.finished ? t("Played") : ""].filter(Boolean).join(" • ")}
        </p>
        {at > 0 && (
          <div className="episode-hero-progress">
            <span className="episode-progress wide">
              <span style={{ width: `${share}%` }} />
            </span>
          </div>
        )}
      </PageHead>
      <div className="episode-body">
        <section className="episode-about kit-card">
          <h2>{t("About this episode")}</h2>
          <p className="muted">{e.description || t("No description.")}</p>
        </section>
        {e.show.uri && (
          <button className="kit-card episode-show" onClick={() => nav.open(e.show.uri)}>
            <h3>{t("Podcast")}</h3>
            <div className="pick">
              <Cover src={e.image} kind="show" className="pick-cover" />
              <div className="pick-text">
                <div className="pick-title">{e.show.name}</div>
                <div className="pick-sub">{t("See all episodes")}</div>
              </div>
            </div>
          </button>
        )}
      </div>
    </div>
  );
}
