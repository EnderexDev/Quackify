// The command palette (Ctrl K, Ctrl L, Ctrl T or the magnifier in the top bar): search in one
// list, the best result first, and app commands after a ">".
import { useEffect, useMemo, useRef, useState } from "react";
import { areSaved } from "../api/library";
import { cardOf, play, recentSearches, removeRecentSearches, saveRecentSearch, search } from "../api/spotify";
import type { Card, SearchResults, Track } from "../api/types";
import { useNav } from "../state/nav";
import { notify, toast  } from "../state/toast";
import { t } from "../i18n";
import { formatDuration } from "../util/format";
import { openLink, resolveLink } from "../state/openLink";
import { isShortLink, libraryTabOf, linkToUri, readLink, searchTermOf } from "../util/links";
import { kindLabel } from "../util/kinds";
import { useContextMenu } from "./ContextMenu";
import { Cover } from "./Cover";
import { CloseIcon, MoreIcon, PlayIcon, QueueIcon, SearchIcon } from "./icons";
import { cardMenu, trackMenu } from "./menus";
import { useWindowModal } from "./WindowControls";

const DEBOUNCE_MS = 200;
const MAX_RESULTS = 5;


/** One line of the palette: a result, a recent search or a command. */
type Item = {
  key: string;
  title: string;
  sub: string;
  image?: string | null;
  round?: boolean;
  /** A result or recent search; commands have none. */
  card?: Card;
  track?: Track;
  /** The songs found, to play one of them with the rest after it. */
  tracks?: Track[];
  run: () => void;
};

/** What the box found; `target` is what a link in it points to (src/util/links.ts). */
type Results = { term: string; cards: Card[]; tracks: Track[]; target: string | null };

/** A Spotify link, short links included: it is opened, not searched for. */
const isLink = (text: string) => !!linkToUri(text) || isShortLink(text);

export type PaletteCommand = { label: string; keys?: string; run: () => void };

/** Fired by a page to open the palette (an empty playlist's "Find songs"). */
export const OPEN_PALETTE_EVENT = "quackify:open-palette";

/** "Album · The Mallards", "Song · Lua Teal · 2:57". */
function describe(card: Card): string {
  const kind = kindLabel(card);
  if (card.kind === "artist" || card.kind === "user" || !card.subtitle) return kind;
  // Spotify's top result already starts with its kind ("Song • A2O"): not said twice.
  const parts = card.subtitle.split(" • ");
  if (parts.length > 1 && parts[0].toLowerCase() === kind.toLowerCase()) parts.shift();
  return [kind, ...parts].join(" · ");
}

/** The results in one list: the top one first, then songs and the rest, no repeats. */
function flatten(r: SearchResults): { cards: Card[]; tracks: Track[] } {
  const cards: Card[] = [];
  const seen = new Set<string>();
  const add = (c: Card) => {
    if (seen.has(c.uri)) return;
    seen.add(c.uri);
    cards.push(c);
  };
  if (r.top) add(r.top);
  const songs = r.tracks.slice(0, 3).map(
    (t): Card => ({
      uri: t.uri,
      kind: "track",
      title: t.name,
      subtitle: `${t.artists.map((a) => a.name).join(", ")} · ${formatDuration(t.durationMs)}`,
      image: t.image,
    }),
  );
  songs.forEach(add);
  [r.artists[0], r.albums[0], r.playlists[0], r.podcasts[0], ...r.artists.slice(1), ...r.albums.slice(1), ...r.playlists.slice(1)]
    .filter(Boolean)
    .forEach(add);
  return { cards: cards.slice(0, MAX_RESULTS), tracks: r.tracks };
}

const remember = (uri: string) => {
  saveRecentSearch(uri).catch((e) => console.warn("recent search not saved", e));
};

export function Palette({ initialTerm = "", onClose, commands }: { initialTerm?: string; onClose: () => void; commands: PaletteCommand[] }) {
  const nav = useNav();
  const openMenu = useContextMenu();
  // Its backdrop covers the window's title bar: the window buttons stay usable above it.
  useWindowModal();
  const [term, setTerm] = useState(initialTerm);
  const [settled, setSettled] = useState(initialTerm.trim());
  const [results, setResults] = useState<Results | null>(null);
  const [recent, setRecent] = useState<Card[] | null>(null);
  const [error, setError] = useState("");
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuAsk = useRef(0);
  const isCommand = term.trimStart().startsWith(">");

  // Focus goes back where it was when the palette closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    input.current?.focus();
    input.current?.select();
    return () => {
      menuAsk.current++;
      before?.focus?.();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    recentSearches().then(
      (r) => alive && setRecent(r),
      () => alive && setRecent([]),
    );
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const id = setTimeout(() => setSettled(isCommand ? "" : term.trim()), DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [term, isCommand]);

  useEffect(() => {
    if (!settled) return;
    let alive = true;
    setError("");
    // A Spotify link finds what it points to: Spotify's search reads it as words.
    const words = async () => ({ ...flatten(await search(settled)), target: null });
    const find = async (): Promise<Omit<Results, "term"> | null> => {
      if (!isLink(settled)) return words();
      const target = await resolveLink(settled);
      // A short link to nowhere Quackify knows: nothing, rather than a search for its letters.
      if (!target) return linkToUri(settled) ? words() : { cards: [], tracks: [], target: null };
      // A search link puts its words in the box, and they are searched like typed ones.
      const asked = searchTermOf(target);
      if (asked) {
        if (alive) setTerm(asked);
        return null;
      }
      if (libraryTabOf(target)) return { cards: [], tracks: [], target };
      const found = await cardOf(readLink(target).uri);
      // A genre has no card: one line opens its page.
      return { cards: found ? [found.card] : [], tracks: found?.track ? [found.track] : [], target };
    };
    find().then(
      (r) => alive && r && setResults({ term: settled, ...r }),
      (e) => alive && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [settled]);

  const close = onClose;
  const open = (card: Card, tracks?: Track[]) => {
    remember(card.uri);
    close();
    // A song has no page of its own yet: it plays, with the other songs found after it.
    if (card.kind === "track" || card.kind === "episode") {
      // The top result can be a song missing from the song list: then it plays alone.
      const uris = tracks?.map((t) => t.uri) ?? [];
      const i = uris.indexOf(card.uri);
      (i >= 0 ? play.tracks(uris, i) : play.tracks([card.uri], 0)).catch(toast);
    } else nav.open(card.uri);
  };
  const playCard = (card: Card, tracks?: Track[]) => {
    // An episode linked from a point in it plays from there, as its line does.
    const link = results?.target ? readLink(results.target) : null;
    if (link?.atMs !== undefined && link.uri === card.uri && results?.target) {
      remember(card.uri);
      close();
      openLink(results.target, nav);
      return;
    }
    if (card.kind === "track" || card.kind === "episode") return open(card, tracks);
    remember(card.uri);
    close();
    play.context(card.uri).catch(toast);
  };

  const removeRecent = (uris: string[]) => {
    // Optimistic; a failure puts back only these, so other removals made meanwhile stay done.
    const before = recent ?? [];
    const removed = before.filter((c) => uris.includes(c.uri));
    setRecent((r) => (r ?? []).filter((c) => !uris.includes(c.uri)));
    removeRecentSearches(uris).catch((e) => {
      toast(e);
      // Merged into what is shown now, each back near where it was.
      setRecent((r) => {
        const next = [...(r ?? [])];
        for (const c of removed) {
          if (next.some((x) => x.uri === c.uri)) continue;
          next.splice(Math.min(before.indexOf(c), next.length), 0, c);
        }
        return next;
      });
    });
  };

  const items: Item[] = useMemo(() => {
    if (isCommand) {
      const q = term.trimStart().slice(1).trim().toLowerCase();
      return commands
        .filter((c) => !q || c.label.toLowerCase().includes(q))
        .map((c) => ({ key: c.label, title: c.label, sub: c.keys ?? "", run: () => (close(), c.run()) }));
    }
    if (!term.trim()) {
      return (recent ?? []).slice(0, 8).map((c) => ({
        key: c.uri,
        title: c.title,
        sub: describe(c),
        image: c.image,
        round: c.kind === "artist" || c.kind === "user",
        card: c,
        run: () => open(c),
      }));
    }
    if (!results || results.term !== settled) return [];
    const target = results.target;
    const tab = target && target.startsWith("spotify:collection:") ? libraryTabOf(target) : null;
    if (target && tab) {
      const label = tab === "Podcasts & Shows" ? t("Podcasts") : t(tab);
      return [{ key: target, title: t("Your Library"), sub: label, run: () => (close(), openLink(target, nav)) }];
    }
    if (target && results.cards.length === 0) {
      return [{ key: target, title: t("Open"), sub: term.trim(), run: () => (close(), openLink(target, nav)) }];
    }
    // A discography or an episode from a point in it opens as the link says, not as its card.
    const link = target ? readLink(target) : null;
    const asLink = !!link && (link.discography || link.atMs !== undefined);
    return results.cards.map((c) => ({
      key: c.uri,
      title: c.title,
      sub: describe(c),
      image: c.image,
      round: c.kind === "artist" || c.kind === "user",
      card: c,
      tracks: c.kind === "track" ? results.tracks : undefined,
      run: () =>
        asLink && target ? (remember(c.uri), close(), openLink(target, nav)) : open(c, c.kind === "track" ? results.tracks : undefined),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCommand, term, recent, results, settled, commands]);

  // The selection goes back to the top when the list changes.
  useEffect(() => setAt(0), [items.length, settled, isCommand]);
  useEffect(() => {
    list.current?.querySelector(".palette-item.on")?.scrollIntoView({ block: "nearest" });
  }, [at]);

  const seeAll = () => {
    const t = term.trim();
    if (!t || isCommand) return;
    // A link has no list of results: it opens what it points to.
    if (isLink(t)) {
      if (results?.term === t && results.target) return items[0]?.run();
      // Not found yet, or a genre: a page opens by its URI alone; a song waits for its card to
      // play, and a short link for its fetch.
      const uri = linkToUri(t);
      if (!uri || /^spotify:(track|episode):/.test(uri)) return;
      close();
      openLink(uri, nav);
      return;
    }
    close();
    nav.go({ page: "search", term: t });
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      // The focused action button goes away with the selection: keys go back to the search box.
      input.current?.focus();
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setAt((i) => (items.length ? (i + 1) % items.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setAt((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
    } else if (e.key === "Enter") {
      // Enter on a focused button presses that button; only the search box opens the result.
      if (e.target !== input.current) return;
      e.preventDefault();
      if (e.ctrlKey) return seeAll();
      items[at]?.run();
    }
  };

  const more = (e: React.MouseEvent, item: Item) => {
    e.stopPropagation();
    const card = item.card;
    if (!card) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const where = { clientX: r.left, clientY: r.bottom + 4, preventDefault: () => {} };
    const track = item.tracks?.find((t) => t.uri === card.uri);
    const navAndClose = { open: (uri: string) => (close(), nav.open(uri)) };
    if (card.kind === "liked") return openMenu(where, cardMenu(card, undefined, navAndClose));
    // An answer that comes after the palette closed, or after another ••• was clicked, is dropped.
    const asked = ++menuAsk.current;
    const show = (saved: boolean | undefined) =>
      asked === menuAsk.current && openMenu(where, track ? trackMenu(track, saved, navAndClose) : cardMenu(card, saved, navAndClose));
    areSaved([card.uri]).then(
      ([saved]) => show(saved),
      () => show(undefined),
    );
  };

  const searching = !!term.trim() && !isCommand;
  const waiting = searching && (!results || results.term !== term.trim()) && !error;
  const nothing = searching && !waiting && !error && items.length === 0;

  return (
    <div className="palette-backdrop" onMouseDown={close}>
      <div className="palette" role="dialog" aria-label={t("Search")} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <label className="palette-input">
          <SearchIcon size={18} />
          <input
            ref={input}
            value={term}
            placeholder={t("What do you want to play?  ( > for commands )")}
            onChange={(e) => setTerm(e.currentTarget.value)}
            spellCheck={false}
            role="combobox"
            aria-expanded
            aria-controls="palette-list"
          />
          <kbd>Esc</kbd>
        </label>
        {!term.trim() && recent && recent.length > 0 && (
          <div className="palette-head">
            <span>{t("Recent searches")}</span>
            <button className="link small" onClick={() => removeRecent(recent.map((c) => c.uri))}>
              {t("Clear")}
            </button>
          </div>
        )}
        {isCommand && <div className="palette-head">{t("Commands")}</div>}
        <div className="palette-list" id="palette-list" role="listbox" ref={list}>
          {items.map((item, i) => {
            const on = i === at;
            const card = item.card;
            const isSong = card?.kind === "track" || card?.kind === "episode";
            return (
              <div
                key={item.key}
                role="option"
                aria-selected={on}
                className={`palette-item ${on ? "on" : ""} ${searching && i === 0 ? "top" : ""}`}
                style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}
                onMouseMove={() => at !== i && setAt(i)}
                onClick={item.run}
              >
                {card ? (
                  <Cover src={item.image ?? null} kind={item.round ? "artist" : card.kind} className="palette-cover" />
                ) : (
                  <span className="palette-cover palette-cmd">&gt;</span>
                )}
                <div className="palette-text">
                  <div className="palette-title">{item.title}</div>
                  {item.sub && <div className="palette-sub">{item.sub}</div>}
                </div>
                {on && card && searching && (
                  <div className="palette-actions">
                    {card.kind !== "user" && card.kind !== "folder" && (
                      <button
                        className="palette-act"
                        aria-label={t("Play")}
                        title={t("Play")}
                        onClick={(e) => {
                          e.stopPropagation();
                          playCard(card, item.tracks);
                        }}
                      >
                        <PlayIcon size={14} />
                      </button>
                    )}
                    {isSong && (
                      <button
                        className="palette-act"
                        aria-label={t("Add to queue")}
                        title={t("Add to queue")}
                        onClick={(e) => {
                          e.stopPropagation();
                          play.addToQueue(card.uri).then(() => notify(t("Added to queue")), toast);
                        }}
                      >
                        <QueueIcon size={16} />
                      </button>
                    )}
                    <button className="palette-act" aria-label={t("More")} title={t("More")} onClick={(e) => more(e, item)}>
                      <MoreIcon size={16} />
                    </button>
                    <span className="palette-enter" aria-hidden>
                      ↵
                    </span>
                  </div>
                )}
                {!term.trim() && card && (
                  <button
                    className="palette-remove"
                    aria-label={t("Remove from recent searches")}
                    title={t("Remove")}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeRecent([card.uri]);
                    }}
                  >
                    <CloseIcon size={14} />
                  </button>
                )}
              </div>
            );
          })}
          {waiting && items.length === 0 && (
            <div className="palette-empty">
              <div className="spinner small" />
            </div>
          )}
          {error && searching && <div className="palette-empty error">{error}</div>}
          {nothing && (
            <div className="palette-empty">
              <strong>{t("Nothing for “{term}”", { term: term.trim() })}</strong>
              <span className="muted small">{t("Check the spelling, or try fewer words.")}</span>
              <button
                className="link small"
                onClick={() => {
                  close();
                  nav.go({ page: "explore" });
                }}
              >
                {t("Go to Explore")}
              </button>
            </div>
          )}
          {!term.trim() && recent && recent.length === 0 && (
            <div className="palette-empty muted small">{t("Search for songs, artists, albums, podcasts and more. Type > for commands.")}</div>
          )}
        </div>
        {searching && items.length > 0 && !isLink(term) && (
          <button className="palette-all" onClick={seeAll}>
            {t("See all results for “{term}”", { term: term.trim() })} <kbd>Ctrl ↵</kbd>
          </button>
        )}
      </div>
    </div>
  );
}
