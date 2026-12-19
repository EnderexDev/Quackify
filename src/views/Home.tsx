import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { kindOf } from "../api/normalize";
import { locale, t } from "../i18n";
import { artist, collection, getHome, library, play, show, showEpisodes } from "../api/spotify";
import { onPressAnywhere } from "../components/WindowControls";
import type { Card as CardData, Episode, Section } from "../api/types";
import { CurrentRecord, RecordStage } from "../components/CurrentRecord";
import { Card, ShelfRow } from "../components/Card";
import { useContextMenu } from "../components/ContextMenu";
import { Cover } from "../components/Cover";
import { cardMenuHandler } from "../components/menus";
import { ClockIcon, CloseIcon, EditIcon, PinIcon, PlusIcon } from "../components/icons";
import { PlayButton } from "../components/PlayButton";
import { Toggle } from "../components/Toggle";
import {
  arrange,
  HIGHLIGHT_ID,
  LIBRARY_ROWS,
  libraryRowId,
  resetHomeLayout,
  setHomeLayout,
  useHomeLayout,
  type HomeLayout,
} from "../state/homeLayout";
import { useNav } from "../state/nav";
import {
  dayPart,
  type DayPart,
  finished,
  FOR_NOW_MAX,
  FOR_NOW_MIN,
  forNow,
  historyReady,
  dayStart,
  leftHalfway,
  listened,
  type Listened,
  useListening,
  type Log,
  type Spot,
} from "../state/listening";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { toast } from "../state/toast";
import { formatCount } from "../util/format";
import { kindLabel } from "../util/kinds";
import { tidySections } from "../util/homeSections";
import { useAsync } from "../util/useAsync";
import { Failed, Loading } from "./common";

/** A row of Home: For now, Continue, the shortcuts, one of Spotify's sections, or a row of the
 * user's library. */
type Row =
  | { id: string; title: string; type: "highlight" }
  | { id: string; title: string; type: "forNow" }
  | { id: string; title: string; type: "shortcuts" }
  | { id: string; title: string; type: "spotify"; section: Section }
  | { id: string; title: string; type: "picks"; cards: CardData[] }
  | { id: string; title: string; type: "continue" }
  | { id: string; title: string; type: "library"; filter: (typeof LIBRARY_ROWS)[number]["filter"] };

/** Spotify's greeting comes in English here: shown in the language of the app, with the name
 * dimmed (the big title's dim part: "Good evening, <dim>Bruno</dim>"). */
function greet(raw: string, name: string): ReactNode {
  if (!name) return raw === "Good morning" ? t("Good morning") : raw === "Good afternoon" ? t("Good afternoon") : raw === "Good evening" ? t("Good evening") : raw;
  // The template in the language shown, cut at {name}, so each language keeps its own order.
  const tpl = raw === "Good morning" ? t("Good morning, {name}") : raw === "Good afternoon" ? t("Good afternoon, {name}") : raw === "Good evening" ? t("Good evening, {name}") : `${raw}, {name}`;
  const [before, after = ""] = tpl.split("{name}");
  return (
    <>
      {before}
      <span className="kit-dim">{name}</span>
      {after}
    </>
  );
}

/** Why For now shows these: the kind of day and the part of it, written whole for each. */
const forNowWhy = (weekend: boolean, part: DayPart) =>
  weekend
    ? part === "morning"
      ? t("You usually play these on weekend mornings")
      : part === "afternoon"
        ? t("You usually play these on weekend afternoons")
        : part === "evening"
          ? t("You usually play these on weekend evenings")
          : t("You usually play these on weekend nights")
    : part === "morning"
      ? t("You usually play these on weekday mornings")
      : part === "afternoon"
        ? t("You usually play these on weekday afternoons")
        : part === "evening"
          ? t("You usually play these on weekday evenings")
          : t("You usually play these on weekday nights");

const FOR_NOW_ID = "forNow";
const SHORTCUTS_ID = "shortcuts";
const CONTINUE_ID = "continue";
/** The row of Spotify's one-card sections (util/homeSections.ts): one id, so its place holds. */
const PICKS_ID = "picks";
/** The row id of a Spotify section: by title when Spotify sends no id, since titles are one per
 * row after tidySections and the place in the list is not. */
const sectionRowId = (s: Section) => s.uri ?? `title:${s.title}`;
/** A newer Home from Spotify replaces the one shown only this soon after it shows; later, it
 * waits for the next visit, so the rows do not move under the user. */
const HOME_SWAP_MS = 2000;
/** Continue shows at most two rows of four. */
const CONTINUE_MAX = 8;
/** The podcasts read for Continue: the most recent ones in Your Library. */
const CONTINUE_SHOWS = 12;

/**
 * Spotify's own home for this account, arranged the way the user left it: For now, Continue,
 * the shortcuts and Spotify's sections, which scroll sideways. In the first weeks, while the
 * local history (state/listening.ts) has no habit for this hour, For now stays out and the
 * shortcuts are a grid on top; once it has one, they move down to a row of their own.
 */
export function Home({ name, onQueue }: { name: string; onQueue: () => void }) {
  const nav = useNav();
  const layout = useHomeLayout();
  const { data, error, loading, retry } = useAsync(getHome, "home", { refreshWithin: HOME_SWAP_MS });
  const log = useListening();
  const slot = useHour();
  // Read once an hour, not on each song: the panel does not reshuffle under the mouse.
  const forNowUris = useMemo(() => (historyReady(log, slot) ? forNow(log, slot) : []), [slot]); // eslint-disable-line react-hooks/exhaustive-deps
  const forNowCards = useContextCards(forNowUris);
  const hasTrack = usePlayerSelect(p => !!p.track);
  const showHighlight = !layout.hidden.includes(HIGHLIGHT_ID);
  // Continue's first item is the highlight's wide card too: read while either row shows.
  const continuing = useContinuing(!layout.hidden.includes(CONTINUE_ID) || showHighlight, log);
  // The sums move with the history (each player event) and with the hour (a new day).
  const heard = useMemo(() => listened(log, Date.now()), [log, slot]); // eslint-disable-line react-hooks/exhaustive-deps
  const [editing, setEditing] = useState(false);
  if (error) return <Failed error={error} onRetry={retry} />;
  if (loading || !data) return <Loading />;

  // The untitled first section is the grid of shortcuts Spotify puts at the top.
  const [first, ...rest] = data.sections;
  const shortcuts = first && !first.title ? first.cards.slice(0, 8) : [];
  const { rows: sections, picks } = tidySections(shortcuts.length ? rest : data.sections, (s) => layout.hidden.includes(sectionRowId(s)));
  // Counted on the cards that can still show: one that failed to load does not keep it up.
  const hasForNow = forNowUris.filter((u) => forNowCards.get(u) !== null).length >= FOR_NOW_MIN;

  const recommendation = [...shortcuts, ...sections.flatMap(s => s.cards), ...picks]
    .find(c => (c.kind === "album" || c.kind === "playlist") && c.image);
  const rows: Row[] = [
    // With nothing to continue and no history, it is not there at all; a hidden one stays listed.
    ...(hasTrack || recommendation || continuing.length || heard || !showHighlight ? [{ id: HIGHLIGHT_ID, title: t("Highlights"), type: "highlight" as const }] : []),
    ...(hasForNow ? [{ id: FOR_NOW_ID, title: t("For now"), type: "forNow" as const }] : []),
    // A hidden Continue reads nothing, but stays listed so Customize can bring it back.
    ...(continuing.length || layout.hidden.includes(CONTINUE_ID) ? [{ id: CONTINUE_ID, title: t("Continue"), type: "continue" as const }] : []),
    ...(hasForNow && shortcuts.length ? [{ id: SHORTCUTS_ID, title: t("Your shortcuts"), type: "shortcuts" as const }] : []),
    ...sections.map((s) => ({ id: sectionRowId(s), title: s.title, type: "spotify" as const, section: s })),
    ...(picks.length ? [{ id: PICKS_ID, title: t("More for you"), type: "picks" as const, cards: picks }] : []),
    ...layout.added.map((f) => ({
      id: libraryRowId(f),
      title: LIBRARY_ROWS.find((r) => r.filter === f)!.title,
      type: "library" as const,
      filter: f,
    })),
  ];
  const arranged = arrange(rows, layout, [HIGHLIGHT_ID]);
  const shown = arranged.filter((r) => !layout.hidden.includes(r.id));
  const firstName = name.split(" ")[0];
  // The first weeks' grid of shortcuts sits on top, under the highlight when that leads.
  const grid = !hasForNow && shortcuts.length > 0 && (
    <div className="shortcuts">
      {shortcuts.map((c) => (
        <Shortcut key={c.uri} card={c} />
      ))}
    </div>
  );
  const gridUnderHighlight = shown[0]?.type === "highlight";
  const record = (hasTrack || continuing.length || recommendation) ? (
    <CurrentRecord onQueue={onQueue}>
      {continuing.length ? <ResumeRecord item={continuing[0]} /> :
        recommendation && <SuggestedRecord card={recommendation} />}
    </CurrentRecord>
  ) : null;

  return (
    <div className="page home">
      {gridUnderHighlight && record}
      <div className="home-head">
        <h1 className="kit-title home-title">{greet(data.greeting, firstName)}</h1>
        <div className="home-customize">
          <button className={`kit-pill home-customize-btn ${editing ? "on" : ""}`} onClick={() => setEditing((v) => !v)} aria-expanded={editing}>
            <EditIcon size={14} />
            {t("Customize home")}
          </button>
          {editing && <Customize rows={arranged} layout={layout} onClose={() => setEditing(false)} />}
        </div>
      </div>
      {!gridUnderHighlight && grid}
      {shown.map((r) =>
          r.type === "highlight" ? (
            <Fragment key={r.id}>
              {!gridUnderHighlight && record}
              <Highlight item={hasTrack ? continuing[0] ?? null : null} heard={heard} />
              {gridUnderHighlight && grid}
            </Fragment>
          ) : r.type === "forNow" ? (
            <ForNow key={r.id} at={slot} cards={forNowUris.map((u) => forNowCards.get(u)).filter((c): c is ContextCard => !!c).slice(0, FOR_NOW_MAX)} />
          ) : r.type === "shortcuts" ? (
            <ShelfRow key={r.id} title={r.title} note={t("picked by Spotify")} rowClass="tiles">
              {shortcuts.map((c) => (
                <Shortcut key={c.uri} card={c} />
              ))}
            </ShelfRow>
          ) : r.type === "continue" ? (
            <ContinueGrid key={r.id} items={continuing} />
          ) : r.type === "picks" ? (
            <ShelfRow key={r.id} title={r.title} note={t("picked by Spotify")}>
              {r.cards.map((c) => (
                <Card key={c.uri} card={c} />
              ))}
            </ShelfRow>
          ) : r.type === "library" ? (
            <LibraryShelf key={r.id} title={r.title} filter={r.filter} />
          ) : (
            <ShelfRow
              key={r.id}
              title={r.title}
              onShowAll={
                r.section.more && r.section.uri
                  ? () => nav.go({ page: "cards", source: "home", uri: r.section.uri!, title: r.section.title, from: "Home" })
                  : undefined
              }
            >
              {r.section.cards.map((c) => (
                <Card key={c.uri} card={c} />
              ))}
            </ShelfRow>
          ),
      )}
    </div>
  );
}

function ResumeRecord({ item }: { item: Halfway }) {
  const h = useHalfway(item);
  return (
    <RecordStage title={h.title} subtitle={h.sub} image={h.image} label={t("Continue listening")}
      playing={h.playing} action={h.playing ? t("Pause") : t("Continue")}
      onPlay={h.play} onOpen={h.open} onMore={h.menu} />
  );
}

function SuggestedRecord({ card }: { card: CardData }) {
  const nav = useNav();
  const menu = useContextMenu();
  return (
    <RecordStage title={card.title} subtitle={card.subtitle} image={card.image} label={t("picked by Spotify")}
      action={t("Play")} onPlay={() => play.context(card.uri).catch(toast)}
      onOpen={() => nav.open(card.uri, card.title)} onMore={cardMenuHandler(card, nav, menu)} />
  );
}

function Shortcut({ card }: { card: CardData }) {
  const nav = useNav();
  const openMenu = useContextMenu();
  const getPlayer = usePlayerNow();
  const isCurrent = usePlayerSelect((p) => p.contextUri === card.uri);
  const isPlaying = usePlayerSelect((p) => p.contextUri === card.uri && p.playing);
  return (
    <div className="shortcut" onClick={() => nav.open(card.uri)} onContextMenu={cardMenuHandler(card, nav, openMenu)} title={card.title}>
      <Cover src={card.image} kind={card.kind} className="shortcut-cover" />
      <span className={`shortcut-title ${isCurrent ? "accent" : ""}`}>{card.title}</span>
      <PlayButton
        size={36}
        className="shortcut-play"
        playing={isPlaying}
        onClick={() => (isCurrent ? getPlayer().toggle() : play.context(card.uri).catch(toast))}
      />
    </div>
  );
}

/** The start of the current hour, moving on when the clock does. */
function useHour(): number {
  const hour = () => {
    const d = new Date();
    d.setMinutes(0, 0, 0);
    return d.getTime();
  };
  const [at, setAt] = useState(hour);
  useEffect(() => {
    const id = window.setInterval(() => setAt(hour()), 60 * 1000);
    return () => window.clearInterval(id);
  }, []);
  return at;
}

/** An album, playlist, artist or podcast the history names, as a card, with its length. */
type ContextCard = CardData & { total: number | null };

async function contextCard(uri: string): Promise<ContextCard> {
  const kind = kindOf(uri);
  if (kind === "artist") {
    const a = await artist(uri);
    return { uri, kind, title: a.name, subtitle: t("Artist"), image: a.image, total: null };
  }
  if (kind === "show") {
    const p = await show(uri);
    return { uri, kind, title: p.name, subtitle: p.publisher, image: p.image, total: null };
  }
  const c = await collection(uri);
  return {
    uri,
    kind: c.kind,
    albumType: c.albumType,
    title: c.title,
    subtitle: [kindLabel(c), c.owner].filter(Boolean).join(" • "),
    image: c.image,
    total: c.total,
  };
}

/** The cards of these contexts, batched in one update once resolved; null for one that failed. */
function useContextCards(uris: string[]): Map<string, ContextCard | null> {
  const [cards, setCards] = useState(() => new Map<string, ContextCard | null>());
  const key = uris.join(" ");
  useEffect(() => {
    if (!uris.length) return;
    let live = true;
    Promise.all(uris.map((uri) => contextCard(uri).then((c): [string, ContextCard | null] => [uri, c], (): [string, ContextCard | null] => [uri, null]))).then(
      (entries) => {
        if (!live) return;
        setCards((prev) => {
          const next = new Map(prev);
          for (const [uri, card] of entries) next.set(uri, card);
          return next;
        });
      },
    );
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return cards;
}

/** "For now": what the user usually plays at this hour on this kind of day. */
function ForNow({ at, cards }: { at: number; cards: ContextCard[] }) {
  const d = new Date(at);
  const when = `${d.toLocaleString(locale(), { weekday: "short" })} · ${d.toLocaleString(locale(), { hour: "numeric" })}`;
  const weekend = d.getDay() === 0 || d.getDay() === 6;
  return (
    <ShelfRow
      className="for-now"
      title={
        <>
          <ClockIcon size={18} />
          {t("For now")}
          <span className="for-now-when">{when}</span>
        </>
      }
      aside={<span className="for-now-why">{forNowWhy(weekend, dayPart(d.getHours()))}</span>}
    >
      {cards.map((c) => (
        <Card key={c.uri} card={c} />
      ))}
    </ShelfRow>
  );
}

/** One thing left halfway: an episode (Spotify keeps its place) or an album or playlist (the
 * local history does). `at` is when it was left, for the order; 0 when not known. */
type Halfway = { at: number } & ({ type: "episode"; episode: Episode } | { type: "context"; card: ContextCard; spot: Spot });

/**
 * What was left halfway: episodes of the podcasts in Your Library, which carry where the user
 * stopped, and the albums, playlists and Liked Songs the local history left in the middle.
 * The latest first; an episode played here takes the time its podcast was left.
 */
function useContinuing(enabled: boolean, log: Log): Halfway[] {
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    (async () => {
      const shows = (await library({ filter: "Podcasts & Shows" })).items.filter((c) => c.kind === "show").slice(0, CONTINUE_SHOWS);
      const pages = await Promise.all(shows.map((s) => showEpisodes(s.uri).catch(() => null)));
      const halfway = pages
        .flatMap((p) => p?.episodes ?? [])
        .filter((e) => e.playedMs > 0 && !e.finished)
        .sort((a, b) => (b.released ?? "").localeCompare(a.released ?? ""))
        .slice(0, CONTINUE_MAX);
      if (live) setEpisodes(halfway);
    })().catch(() => {});
    return () => {
      live = false;
    };
  }, [enabled]);
  // All of them (a month, at most 60): some turn out finished once their length is in, and drop out.
  const spots = enabled ? leftHalfway(log, Date.now()) : [];
  const cards = useContextCards(spots.map(([c]) => c));
  if (!enabled) return [];
  const contexts: Halfway[] = spots.flatMap(([uri, spot]) => {
    const card = cards.get(uri);
    // Shown once its card is in, and not when it turns out to be at its very end.
    return card && !(card.total !== null && finished(spot, card.total)) ? [{ at: spot.at, type: "context" as const, card, spot }] : [];
  });
  const eps: Halfway[] = episodes.map((e) => {
    const spot = e.show.uri ? log.spots[e.show.uri] : undefined;
    return { at: spot?.track === e.uri ? spot.at : 0, type: "episode" as const, episode: e };
  });
  return [...contexts, ...eps].sort((a, b) => b.at - a.at).slice(0, CONTINUE_MAX);
}

function ContinueGrid({ items }: { items: Halfway[] }) {
  return (
    <section className="shelf">
      <div className="shelf-head">
        <h2>{t("Continue")}</h2>
      </div>
      <div className="continue-grid">
        {items.map((h) => (
          <ContinueTile key={halfwayKey(h)} item={h} />
        ))}
      </div>
    </section>
  );
}

const halfwayKey = (h: Halfway) => (h.type === "episode" ? h.episode.uri : h.card.uri);

/**
 * What a thing left halfway shows and does, shared by its tile in Continue and the highlight's
 * wide card, so both open, play and resume it the same way. An episode: how many minutes are
 * left, and play resumes it in its podcast (Spotify keeps the place). An album or playlist: the
 * song it was on, of how many, and how far along; while shuffling, the row is not how far it got
 * (Spotify sends the song's place in the list), so it only says it was shuffling. Play picks up
 * at that song and place.
 */
function useHalfway(h: Halfway) {
  const nav = useNav();
  const openMenu = useContextMenu();
  const getPlayer = usePlayerNow();
  const trackUri = usePlayerSelect((p) => p.track?.uri ?? null);
  const playingContext = usePlayerSelect((p) => p.contextUri);
  const playing = usePlayerSelect((p) => p.playing);
  if (h.type === "episode") {
    const e = h.episode;
    const isCurrent = trackUri === e.uri;
    const left = Math.max(1, Math.round((e.durationMs - e.playedMs) / 60000));
    return {
      title: e.name,
      sub: `${e.show.name ? `${e.show.name} • ` : ""}${t("{n} min left", { n: left })}`,
      image: e.image,
      kind: "show" as CardData["kind"],
      isCurrent,
      playing: isCurrent && playing,
      done: Math.min(1, e.playedMs / Math.max(1, e.durationMs)) as number | null,
      open: () => nav.open(e.uri),
      menu: cardMenuHandler({ uri: e.uri, kind: "episode", title: e.name, subtitle: e.show.name, image: e.image }, nav, openMenu),
      play: () => (isCurrent ? getPlayer().toggle() : (e.show.uri ? play.context(e.show.uri, e.uri) : play.tracks([e.uri], 0)).catch(toast)),
    };
  }
  const { card, spot } = h;
  const isCurrent = playingContext === card.uri;
  const row = (spot.index ?? 0) + 1;
  const total = Math.max(card.total ?? row, row);
  return {
    title: card.title,
    sub: spot.shuffle ? t("Shuffling • {kind}", { kind: kindLabel(card) }) : t("Track {n} of {total}", { n: formatCount(row), total: formatCount(total) }),
    image: card.image,
    kind: card.kind,
    isCurrent,
    playing: isCurrent && playing,
    done: spot.shuffle ? null : Math.min(1, ((spot.index ?? 0) + (spot.dur ? spot.pos / spot.dur : 0)) / total),
    open: () => nav.open(card.uri, card.title),
    menu: cardMenuHandler(card, nav, openMenu),
    play: () => (isCurrent ? getPlayer().toggle() : play.context(card.uri, spot.track, spot.pos).catch(toast)),
  };
}

function ContinueTile({ item }: { item: Halfway }) {
  const h = useHalfway(item);
  return (
    <div className="continue-tile" onClick={h.open} onContextMenu={h.menu} title={h.title}>
      <Cover src={h.image} kind={h.kind} className="continue-cover" />
      <div className="continue-text">
        <div className={`continue-title ${h.isCurrent ? "accent" : ""}`}>{h.title}</div>
        <div className="continue-sub">{h.sub}</div>
      </div>
      <PlayButton size={32} className="continue-play" playing={h.playing} onClick={h.play} />
      {h.done !== null && <div className="continue-progress" style={{ width: `${100 * h.done}%` }} />}
    </div>
  );
}

/**
 * The highlight row on top of Home: the latest thing left halfway on a wide card with the
 * screen's main play, then today's and this week's time listened here (the local history). A
 * part with nothing to show is left out, and the others take its room.
 */
function Highlight({ item, heard }: { item: Halfway | null; heard: Listened | null }) {
  if (!item && !heard) return null;
  return (
    <section className="home-highlight" aria-label={t("Highlights")}>
      <div className={`home-highlight-grid ${item ? "" : "no-hero"} ${heard ? "" : "no-stats"}`}>
        {item && <Hero key={halfwayKey(item)} item={item} />}
        {heard && <TodayCard heard={heard} />}
        {heard && <WeekCard heard={heard} />}
      </div>
    </section>
  );
}

function Hero({ item }: { item: Halfway }) {
  const h = useHalfway(item);
  return (
    <div className="home-hero kit-card" onClick={h.open} onContextMenu={h.menu} title={h.title}>
      <Cover src={h.image} kind={h.kind} className="home-hero-cover" />
      <div className="home-hero-text">
        <div className="home-hero-label">{t("Continue listening")}</div>
        <div className={`home-hero-title ${h.isCurrent ? "accent" : ""}`}>{h.title}</div>
        <div className="home-hero-sub">{h.sub}</div>
        {h.done !== null && (
          <div className="home-hero-progress">
            <i style={{ width: `${100 * h.done}%` }} />
          </div>
        )}
      </div>
      <PlayButton size={44} className="home-hero-play" playing={h.playing} onClick={h.play} />
    </div>
  );
}

/** Hours and minutes, the unit small: "3h 42min", "42min". */
function Duration({ ms }: { ms: number }) {
  const min = Math.floor(ms / 60000);
  const h = Math.floor(min / 60);
  return h ? (
    <>
      {h}
      <small>h</small> {min % 60}
      <small>min</small>
    </>
  ) : (
    <>
      {min}
      <small>min</small>
    </>
  );
}

const durationText = (ms: number) => {
  const min = Math.floor(ms / 60000);
  return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}min` : `${min}min`;
};

/** A weekday's name, capitalised for the start of a sentence (pt-BR writes them lowercase). */
const weekdayName = (at: number) => {
  const s = new Date(at).toLocaleDateString(locale(), { weekday: "long" });
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** "Listened today": the time heard today in Quackify, against yesterday when it has data. */
function TodayCard({ heard }: { heard: Listened }) {
  const { today, yesterday } = heard;
  // Not before today has a number of its own: "100% less" at breakfast says nothing.
  const change = yesterday !== null && today >= 60000 ? Math.round((100 * (today - yesterday)) / yesterday) : null;
  return (
    <div className="home-stat home-today kit-card">
      <div className="kit-stat">
        <span className="kit-stat-label">{t("Listened today in Quackify")}</span>
        {today >= 60000 ? (
          <span className="kit-stat-value">
            <Duration ms={today} />
          </span>
        ) : (
          <span className="home-stat-empty">{today > 0 ? t("Less than a minute so far") : t("Nothing played here today yet")}</span>
        )}
      </div>
      {change !== null && (
        <span className="home-stat-chip">
          {change > 0
            ? t("{n}% more than yesterday", { n: change })
            : change < 0
              ? t("{n}% less than yesterday", { n: -change })
              : t("Same as yesterday")}
        </span>
      )}
    </div>
  );
}

/** "This week": a bar a day, Monday first, the most heard one white, and its name. */
function WeekCard({ heard }: { heard: Listened }) {
  const { week, top } = heard;
  const most = Math.max(...week.map((d) => d.ms));
  const today = dayStart(Date.now());
  return (
    <div className="home-stat home-week-card kit-card">
      <span className="kit-stat-label">{t("This week")}</span>
      {top === null ? (
        <span className="home-stat-empty">{t("Nothing played here this week yet")}</span>
      ) : (
        <>
          <div className="home-week" role="img" aria-label={week.map((d) => `${weekdayName(d.day)}: ${durationText(d.ms)}`).join(", ")}>
            {week.map((d) => (
              <i
                key={d.day}
                className={[d.day === top && "top", d.day === today && "today", !d.ms && "zero"].filter(Boolean).join(" ")}
                style={{ height: `${d.ms ? Math.max(8, (100 * d.ms) / most) : 4}%` }}
                title={`${weekdayName(d.day)}: ${durationText(d.ms)}`}
              />
            ))}
          </div>
          <span className="home-week-line">
            {top === today ? t("Today is your most listened day this week") : t("{day} was your most listened day", { day: weekdayName(top) })}
          </span>
        </>
      )}
    </div>
  );
}

/** A row of the user's own library: their playlists, albums, artists or podcasts. */
function LibraryShelf({ title, filter }: { title: string; filter: (typeof LIBRARY_ROWS)[number]["filter"] }) {
  const { data } = useAsync(() => library({ filter }), `homeLibrary:${filter}`);
  const cards = data?.items ?? [];
  if (!cards.length) return null;
  return (
    <ShelfRow title={title}>
      {cards.map((c) => (
        <Card key={c.uri} card={c} />
      ))}
    </ShelfRow>
  );
}

/** "Customize home": pin, hide and reorder rows, add rows of the library, or restore. */
function Customize({ rows, layout, onClose }: { rows: Row[]; layout: HomeLayout; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  // Where the dragged row would land: before or after the row under the mouse.
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!box.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const offDown = onPressAnywhere(onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      offDown();
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const toggleIn = (list: string[], id: string, on: boolean) => (on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id));
  const ids = rows.map((r) => r.id);
  const drop = (target: string, after: boolean) => {
    if (!dragId || dragId === target) return;
    const next = ids.filter((id) => id !== dragId);
    next.splice(next.indexOf(target) + (after ? 1 : 0), 0, dragId);
    setHomeLayout({ ...layout, order: next });
  };
  const half = (e: React.DragEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };
  const addable = LIBRARY_ROWS.filter((r) => !layout.added.includes(r.filter));

  return (
    <div className="customize" ref={box} role="dialog" aria-label={t("Customize home")}>
      <div className="customize-head">
        <span>{t("Customize home")}</span>
        <button className="link" onClick={resetHomeLayout}>
          {t("Restore")}
        </button>
      </div>
      <div className="customize-list">
        {rows.map((r) => {
          const shown = !layout.hidden.includes(r.id);
          const pinned = layout.pinned.includes(r.id);
          return (
            <div
              key={r.id}
              className={`customize-row ${shown ? "" : "off"} ${dragId === r.id ? "dragged" : ""} ${over?.id === r.id && dragId !== r.id ? (over.after ? "over-after" : "over") : ""}`}
              draggable
              onDragStart={(e) => {
                setDragId(r.id);
                e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setOver({ id: r.id, after: half(e) });
              }}
              onDrop={(e) => {
                e.preventDefault();
                drop(r.id, half(e));
              }}
              onDragEnd={() => {
                setDragId(null);
                setOver(null);
              }}
            >
              <span className="customize-grip" aria-hidden>
                ⠿
              </span>
              <span className="customize-title">{r.title}</span>
              <button
                className={`customize-pin ${pinned ? "on" : ""}`}
                aria-label={pinned ? t("Unpin row") : t("Pin row to the top")}
                title={pinned ? t("Unpin") : t("Pin to the top")}
                onClick={() => setHomeLayout({ ...layout, pinned: toggleIn(layout.pinned, r.id, !pinned) })}
              >
                <PinIcon size={13} />
              </button>
              {r.type === "library" && (
                <button
                  className="customize-pin"
                  aria-label={t("Remove row")}
                  title={t("Remove")}
                  onClick={() =>
                    setHomeLayout({
                      ...layout,
                      added: layout.added.filter((f) => f !== r.filter),
                      pinned: layout.pinned.filter((x) => x !== r.id),
                      hidden: layout.hidden.filter((x) => x !== r.id),
                    })
                  }
                >
                  <CloseIcon size={13} />
                </button>
              )}
              <Toggle on={shown} onChange={(on) => setHomeLayout({ ...layout, hidden: toggleIn(layout.hidden, r.id, !on) })} />
            </div>
          );
        })}
      </div>
      {addable.length > 0 && (
        <div className="customize-add">
          {adding ? (
            addable.map((r) => (
              <button
                key={r.filter}
                className="customize-add-item"
                onClick={() => {
                  setHomeLayout({ ...layout, added: [...layout.added, r.filter] });
                  setAdding(false);
                }}
              >
                {r.title}
              </button>
            ))
          ) : (
            <button className="customize-add-item" onClick={() => setAdding(true)}>
              <PlusIcon size={14} />
              {t("Add a row from your library")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
