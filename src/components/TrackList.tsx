import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { areSaved } from "../api/library";
import type { Track } from "../api/types";
import { t } from "../i18n";
import { onPressAnywhere } from "./WindowControls";
import { useNav } from "../state/nav";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { knownSaved, useSaved } from "../state/saved";
import { toast } from "../state/toast";
import { play } from "../api/spotify";
import { formatAgo, formatCount, formatDuration } from "../util/format";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { Cover } from "./Cover";
import { CheckIcon, ClockIcon, CloseIcon, HeartIcon, HeartOutlineIcon, MoreIcon, PauseIcon, PlayIcon, PlaylistAddIcon, QueueIcon } from "./icons";
import { LikeButtonView } from "./LikeButton";
import { TRACKS_MIME, trackMenu, tracksMenu } from "./menus";
import { beginDrag } from "../state/drag";
import { Eq } from "./Eq";

/** 0 = inactive, 1 = current paused, 2 = current playing. */
type ActiveState = 0 | 1 | 2;

type SelectionMeta = { any: boolean; multi: number[] | null };
const EMPTY_META: SelectionMeta = { any: false, multi: null };
const SINGLE_META: SelectionMeta = { any: true, multi: null };

function sorted(s: Set<number>): number[] {
  return [...s].sort((a, b) => a - b);
}

/** Zero-allocation check: true when `next` keeps every item of `prev` in place and only appends. */
function isAppended(prev: Track[], next: Track[]): boolean {
  if (next.length < prev.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if ((prev[i].uid ?? prev[i].uri) !== (next[i].uid ?? next[i].uri)) return false;
  }
  return true;
}

/** Per-row selection store so clicking a row wakes only the 1 or 2 rows that changed. */
class SelectionStore {
  selected = new Set<number>();
  private rowListeners = new Map<number, Set<() => void>>();
  private metaListeners = new Set<() => void>();
  private meta: SelectionMeta = EMPTY_META;

  has(i: number): boolean {
    return this.selected.has(i);
  }

  get size(): number {
    return this.selected.size;
  }

  sorted(): number[] {
    return sorted(this.selected);
  }

  getMeta = (): SelectionMeta => this.meta;

  subscribeRow(i: number, listener: () => void): () => void {
    let set = this.rowListeners.get(i);
    if (!set) this.rowListeners.set(i, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.rowListeners.delete(i);
    };
  }

  subscribeMeta = (listener: () => void): () => void => {
    this.metaListeners.add(listener);
    return () => this.metaListeners.delete(listener);
  };

  set(next: Set<number>) {
    const prev = this.selected;
    if (prev.size === next.size) {
      let same = true;
      for (const k of prev) {
        if (!next.has(k)) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.selected = next;
    const prevMeta = this.meta;
    if (next.size === 0) this.meta = EMPTY_META;
    else if (next.size === 1) this.meta = SINGLE_META;
    else this.meta = { any: true, multi: sorted(next) };

    for (const k of prev) {
      if (!next.has(k)) this.rowListeners.get(k)?.forEach((l) => l());
    }
    for (const k of next) {
      if (!prev.has(k)) this.rowListeners.get(k)?.forEach((l) => l());
    }
    if (this.meta !== prevMeta) {
      this.metaListeners.forEach((l) => l());
    }
  }

  clear() {
    if (this.selected.size > 0) this.set(new Set());
  }
}

/** Per-row playback state store so song changes wake only the 1 or 2 affected rows. */
class ActiveStore {
  private map = new Map<number, ActiveState>();
  private listeners = new Map<number, Set<() => void>>();

  get(i: number): ActiveState {
    return this.map.get(i) ?? 0;
  }

  subscribeRow(i: number, listener: () => void): () => void {
    let set = this.listeners.get(i);
    if (!set) this.listeners.set(i, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.listeners.delete(i);
    };
  }

  /** Sets initial active state before first paint without notifying subscribers. */
  seed(next: Map<number, ActiveState>) {
    this.map = next;
  }

  update(next: Map<number, ActiveState>) {
    const prev = this.map;
    if (prev.size === next.size) {
      let same = true;
      for (const [k, v] of prev) {
        if (next.get(k) !== v) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.map = next;
    for (const [k, v] of prev) {
      if ((next.get(k) ?? 0) !== v) this.listeners.get(k)?.forEach((l) => l());
    }
    for (const [k, v] of next) {
      if ((prev.get(k) ?? 0) !== v) this.listeners.get(k)?.forEach((l) => l());
    }
  }
}

function computeActiveMap(
  uriToIndices: Map<string, number[]>,
  positions: number[] | undefined,
  contextUri: string | null | undefined,
  currentUri: string | null,
  playerIndex: number | null,
  playing: boolean,
): Map<number, ActiveState> {
  const out = new Map<number, ActiveState>();
  if (!currentUri) return out;
  const indices = uriToIndices.get(currentUri);
  if (!indices || indices.length === 0) return out;
  const code: ActiveState = playing ? 2 : 1;
  if (!contextUri || indices.length === 1) {
    for (const i of indices) out.set(i, code);
  } else {
    // In a context, the same song can be listed twice: only the playing copy lights up.
    for (const i of indices) {
      if ((positions?.[i] ?? i) === playerIndex) out.set(i, code);
    }
  }
  return out;
}

/** Subscribes to player state and pushes diffs into ActiveStore without re-rendering TrackList. */
const TrackListPlaybackSync = memo(function TrackListPlaybackSync({
  contextUri,
  uriToIndices,
  positions,
  store,
}: {
  contextUri?: string | null;
  uriToIndices: Map<string, number[]>;
  positions?: number[];
  store: ActiveStore;
}) {
  const currentUri = usePlayerSelect((p) => (!contextUri || p.contextUri === contextUri ? (p.track?.uri ?? null) : null));
  const playerIndex = usePlayerSelect((p) => (!contextUri || p.contextUri === contextUri ? p.index : null));
  const playing = usePlayerSelect((p) => (!contextUri || p.contextUri === contextUri ? p.playing : false));

  useLayoutEffect(() => {
    store.update(computeActiveMap(uriToIndices, positions, contextUri, currentUri, playerIndex, playing));
  }, [store, uriToIndices, positions, contextUri, currentUri, playerIndex, playing]);

  return null;
});

/** Listens for outside clicks while anything is selected and mounts SelectionBar when 2+ rows are selected. */
const SelectionOverlay = memo(function SelectionOverlay({
  store,
  tracks,
  listRef,
  onClear,
}: {
  store: SelectionStore;
  tracks: Track[];
  listRef: MutableRefObject<HTMLDivElement | null>;
  onClear: () => void;
}) {
  const meta = useSyncExternalStore(store.subscribeMeta, store.getMeta);

  useEffect(() => {
    if (!meta.any) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest(".menu, .selection-bar, .dialog") || listRef.current?.contains(target)) return;
      onClear();
    };
    return onPressAnywhere(onDown);
  }, [meta.any, listRef, onClear]);

  if (!meta.multi) return null;
  const rows = meta.multi.map((k) => tracks[k]).filter(Boolean);
  if (rows.length < 2) return null;
  return <SelectionBar rows={rows} onClear={onClear} />;
});

/**
 * Track rows. Double-click a row, or click its number, to play it; `onPlay` gets the row index
 * and `contextUri` marks which row is the one playing now.
 *
 * Rows can be selected like in Spotify: click, Ctrl+click to add or take one out, Shift+click
 * for a range, Ctrl+A for all, Escape to clear. The right-click menu, Delete and dragging act
 * on every selected row; songs can also be dragged onto a playlist in Your Library.
 */
export const TrackList = memo(function TrackList({
  tracks,
  onPlay,
  contextUri,
  showAlbum = true,
  showCover = true,
  showHeader = true,
  showPlays = false,
  showAdded = false,
  onRemove,
  onMove,
  playlistName,
  positions,
}: {
  tracks: Track[];
  onPlay: (index: number) => void;
  contextUri?: string | null;
  showAlbum?: boolean;
  showCover?: boolean;
  showHeader?: boolean;
  /** An artist's popular songs: how many times each was played, where the album would be. */
  showPlays?: boolean;
  /** Playlists and Liked Songs: when each song was added. */
  showAdded?: boolean;
  /** For the user's own playlists: remove rows, or move rows to just before row `to`. */
  onRemove?: (indices: number[]) => void;
  onMove?: (from: number[], to: number) => void;
  playlistName?: string;
  /** Where each row sits in the list's own order, when the rows are sorted or filtered. */
  positions?: number[];
}) {
  const getPlayer = usePlayerNow();
  const nav = useNav();
  const openMenu = useContextMenu();
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  const rowEls = useRef<Map<number, HTMLElement>>(new Map());

  // Per-list micro-stores so selection and playback never re-render the 2000-row container.
  const selStore = useMemo(() => new SelectionStore(), []);
  const activeStore = useMemo(() => new ActiveStore(), []);

  // Build O(1) URI -> indices lookup and stable keys once per `tracks` change.
  const { uriToIndices, rowKeys } = useMemo(() => {
    const map = new Map<string, number[]>();
    const seen = new Map<string, number>();
    const keys: string[] = new Array(tracks.length);
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      let arr = map.get(tr.uri);
      if (!arr) map.set(tr.uri, (arr = []));
      arr.push(i);
      if (tr.uid) {
        keys[i] = tr.uid;
      } else {
        const occ = (seen.get(tr.uri) ?? 0) + 1;
        seen.set(tr.uri, occ);
        keys[i] = `${tr.uri}#${occ}`;
      }
    }
    return { uriToIndices: map, rowKeys: keys };
  }, [tracks]);

  // Seed initial active row before first render so mounting on a playing playlist needs no extra commit.
  const seeded = useRef(false);
  if (!seeded.current) {
    seeded.current = true;
    const p = getPlayer();
    const match = !contextUri || p.contextUri === contextUri;
    activeStore.seed(computeActiveMap(uriToIndices, positions, contextUri, match ? (p.track?.uri ?? null) : null, match ? p.index : null, match ? p.playing : false));
  }

  // Drag reorder visuals are toggled directly on row DOM nodes: zero React commits during dragover/dragend.
  // `dragState` is also consulted by TrackRow's className so a concurrent React render (e.g. selection on dragStart) never wipes .dragging/.drop-*.
  const dragState = useRef<{ from: Set<number> | null; dropAt: number | null; lastIdx: number }>({
    from: null,
    dropAt: null,
    lastIdx: tracks.length - 1,
  });
  dragState.current.lastIdx = tracks.length - 1;
  const dragFromRef = useRef<number[] | null>(null);
  const dropElRef = useRef<{ el: HTMLElement; cls: "drop-before" | "drop-after" } | null>(null);
  const dragElsRef = useRef<HTMLElement[]>([]);

  const clearDropVisual = useCallback(() => {
    if (dropElRef.current) {
      dropElRef.current.el.classList.remove(dropElRef.current.cls);
      dropElRef.current = null;
    }
    dragState.current.dropAt = null;
  }, []);

  const clearDragVisual = useCallback(() => {
    clearDropVisual();
    for (const el of dragElsRef.current) el.classList.remove("dragging");
    dragElsRef.current = [];
    dragFromRef.current = null;
    dragState.current.from = null;
  }, [clearDropVisual]);

  useEffect(() => clearDragVisual, [clearDragVisual]);

  // The rows change (removed, moved, sorted, filtered): clear selection and any stale drag visual.
  // More rows appended at the end keep selection intact.
  const prevTracksRef = useRef(tracks);
  useEffect(() => {
    const prev = prevTracksRef.current;
    prevTracksRef.current = tracks;
    if (prev === tracks || isAppended(prev, tracks)) return;
    selStore.clear();
    anchor.current = null;
    clearDragVisual();
  }, [tracks, selStore, clearDragVisual]);

  const clearSelection = useCallback(() => {
    selStore.clear();
    anchor.current = null;
  }, [selStore]);

  const removable = (indices: number[]) => !!onRemove && indices.every((i) => tracks[i]?.uid);

  const select = (i: number, e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
    const from = anchor.current;
    if (e.shiftKey && from !== null) {
      const [a, b] = [Math.min(from, i), Math.max(from, i)];
      const range = new Set<number>(e.ctrlKey || e.metaKey ? selStore.selected : []);
      for (let k = a; k <= b; k++) range.add(k);
      selStore.set(range);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selStore.selected);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      selStore.set(next);
    } else {
      // A plain click on the only selected row takes it out again.
      selStore.set(selStore.size === 1 && selStore.has(i) ? new Set() : new Set([i]));
    }
    anchor.current = i;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input, textarea")) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      selStore.set(new Set(tracks.map((_, i) => i)));
    } else if (e.key === "Escape") {
      clearSelection();
    } else if (e.key === "Delete" && selStore.size && removable(selStore.sorted())) {
      e.preventDefault();
      onRemove!(selStore.sorted());
    }
  };

  // Several rows: one menu for all of them, once Spotify says which are liked.
  const openMultiMenu = (e: React.MouseEvent, indices: number[]) => {
    e.preventDefault();
    const at = { clientX: e.clientX, clientY: e.clientY, preventDefault: () => {} };
    const rows = indices.map((i) => tracks[i]);
    const extra: MenuItem[] = removable(indices)
      ? ["separator", { label: t("Remove from {name}", { name: playlistName ?? t("this playlist") }), icon: "trash", danger: true, onClick: () => onRemove!(indices) }]
      : [];
    areSaved(rows.map((tr) => tr.uri)).then(
      (saved) => openMenu(at, [...tracksMenu(rows, saved.every(Boolean), nav), ...extra]),
      () => openMenu(at, [...tracksMenu(rows, undefined, nav), ...extra]),
    );
  };

  // What the rows do, read at the moment they do it: every row gets this one ref, which never
  // changes, so a row re-renders only when what it shows changes.
  const handlers = useRef<RowHandlers>(null!);
  const latest: RowHandlers = {
    play: (i) => onPlay(i),
    toggle: () => getPlayer().toggle(),
    open: (uri) => nav.open(uri),
    select,
    menu: (i, e) => {
      if (selStore.has(i) && selStore.size > 1) return openMultiMenu(e, selStore.sorted());
      selStore.set(new Set([i]));
      anchor.current = i;
      const remove = removable([i]) ? () => onRemove!([i]) : undefined;
      openMenu(e, [
        ...trackMenu(tracks[i], knownSaved(tracks[i].uri), nav),
        ...(remove ? (["separator", { label: t("Remove from {name}", { name: playlistName ?? t("this playlist") }), icon: "trash", danger: true, onClick: remove }] as const) : []),
      ]);
    },
    // Dragging a selected row takes the whole selection along.
    dragRows: (i) => (selStore.has(i) ? selStore.sorted() : [i]).map((k) => tracks[k]),
    dragStart: (i) => {
      clearDragVisual();
      const from = selStore.has(i) ? selStore.sorted() : [i];
      dragFromRef.current = from;
      dragState.current.from = new Set(from);
      if (!selStore.has(i)) selStore.set(new Set([i]));
      const els: HTMLElement[] = [];
      for (const k of from) {
        const el = rowEls.current.get(k);
        if (el) {
          el.classList.add("dragging");
          els.push(el);
        }
      }
      dragElsRef.current = els;
    },
    canDropOn: (i) => !!(onMove && tracks[i]?.uid && dragFromRef.current),
    dragOver: (i, after) => {
      const nextAt = after ? i + 1 : i;
      if (nextAt === dragState.current.dropAt) return;
      clearDropVisual();
      dragState.current.dropAt = nextAt;
      if (nextAt < tracks.length) {
        const el = rowEls.current.get(nextAt);
        if (el) {
          el.classList.add("drop-before");
          dropElRef.current = { el, cls: "drop-before" };
        }
      } else if (tracks.length > 0) {
        const el = rowEls.current.get(tracks.length - 1);
        if (el) {
          el.classList.add("drop-after");
          dropElRef.current = { el, cls: "drop-after" };
        }
      }
    },
    // The move happens on the drop itself; a drag let go elsewhere or cancelled with Escape does not reorder anything.
    drop: () => {
      const from = dragFromRef.current;
      const to = dragState.current.dropAt;
      clearDragVisual();
      if (onMove && from && to !== null && from.every((k) => tracks[k]?.uid)) onMove(from, to);
    },
    dragEnd: clearDragVisual,
  };
  useLayoutEffect(() => {
    handlers.current = latest;
  });

  return (
    <div
      ref={list}
      className={`tracklist ${showPlays ? "with-plays" : showAlbum ? (showAdded ? "with-added" : "") : "no-album"}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <TrackListPlaybackSync contextUri={contextUri} uriToIndices={uriToIndices} positions={positions} store={activeStore} />
      {showHeader && (
        <div className="track-row track-head">
          <span className="track-num">#</span>
          <span>{t("Title")}</span>
          {showAlbum && <span className="track-album">{t("Album")}</span>}
          {showAlbum && showAdded && <span className="track-added">{t("Date added")}</span>}
          <span className="track-time">
            <ClockIcon size={16} />
          </span>
        </div>
      )}
      {tracks.map((tr, i) => (
        <TrackRow
          key={rowKeys[i]}
          track={tr}
          index={i}
          showAlbum={showAlbum}
          showPlays={showPlays}
          showAdded={showAdded}
          showCover={showCover}
          selStore={selStore}
          activeStore={activeStore}
          dragState={dragState}
          rowEls={rowEls}
          h={handlers}
        />
      ))}
      <SelectionOverlay store={selStore} tracks={tracks} listRef={list} onClear={clearSelection} />
    </div>
  );
});

/**
 * Over the list while several songs are selected: play them, queue them, add them to a
 * playlist or like them, or clear the selection. The actions are the right-click menu's.
 */
function SelectionBar({ rows, onClear }: { rows: Track[]; onClear: () => void }) {
  const nav = useNav();
  const openMenu = useContextMenu();
  // tracksMenu's items by their id: the labels change with the language.
  const item = (items: MenuItem[], id: "queue" | "playlist" | "liked") => {
    const m = items.find((x) => x !== "separator" && x.id === id);
    return m && m !== "separator" ? m : undefined;
  };
  const playable = rows.filter((tr) => tr.playable).map((tr) => tr.uri);
  // Whether they are all liked already: then the heart takes them out.
  const key = rows.map((tr) => tr.uri).join(",");
  const [allSaved, setAllSaved] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setAllSaved(undefined);
    areSaved(rows.map((tr) => tr.uri)).then((s) => live && setAllSaved(s.every(Boolean)), () => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const at = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { clientX: r.left, clientY: r.top - 8, preventDefault: () => {} };
  };

  return (
    <div className="selection-bar" role="toolbar" aria-label={t("{n} selected", { n: rows.length })}>
      <span className="selection-count">{t("{n} selected", { n: rows.length })}</span>
      <button className="selection-btn" disabled={!playable.length} onClick={() => play.tracks(playable, 0).catch(toast)}>
        <PlayIcon size={14} />
        {t("Play")}
      </button>
      <button className="selection-btn" onClick={() => item(tracksMenu(rows, undefined, nav), "queue")?.onClick?.()}>
        <QueueIcon size={14} />
        {t("Queue")}
      </button>
      <button
        className="selection-btn"
        onClick={async (e) => {
          const where = at(e);
          const add = item(tracksMenu(rows, undefined, nav), "playlist");
          if (!add) return;
          const mine = add.submenu ? await Promise.resolve(add.submenu()).catch((): MenuItem[] => []) : [];
          openMenu(where, [...(add.submenuHead ?? []), ...mine]);
        }}
      >
        <PlaylistAddIcon size={14} />
        {t("Add to playlist")}
      </button>
      <button
        className="selection-btn"
        disabled={allSaved === undefined}
        onClick={() => {
          item(tracksMenu(rows, allSaved, nav), "liked")?.onClick?.();
          setAllSaved(!allSaved);
        }}
      >
        {allSaved ? <HeartIcon size={14} className="accent" /> : <HeartOutlineIcon size={14} />}
        {allSaved ? t("Unlike") : t("Like")}
      </button>
      <button className="selection-close" aria-label={t("Clear selection")} title={t("Clear selection (Esc)")} onClick={onClear}>
        <CloseIcon size={14} />
      </button>
    </div>
  );
}

type RowHandlers = {
  play: (i: number) => void;
  toggle: () => void;
  open: (uri: string) => void;
  select: (i: number, e: React.MouseEvent) => void;
  menu: (i: number, e: React.MouseEvent) => void;
  dragRows: (i: number) => Track[];
  dragStart: (i: number) => void;
  canDropOn: (i: number) => boolean;
  dragOver: (i: number, after: boolean) => void;
  drop: () => void;
  dragEnd: () => void;
};

/** Memoized play/pause glyph inside .track-num so row selection skips icon re-renders. */
const RowPlayIcon = memo(function RowPlayIcon({ playing }: { playing: boolean }) {
  return playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />;
});

/** Static middle cells of a row: skipped whenever only selection, playback, saved state or row index changes. */
const TrackRowMain = memo(function TrackRowMain({
  track,
  showCover,
  showAlbum,
  showPlays,
  showAdded,
  h,
}: {
  track: Track;
  showCover: boolean;
  showAlbum: boolean;
  showPlays: boolean;
  showAdded: boolean;
  h: MutableRefObject<RowHandlers>;
}) {
  return (
    <>
      <span className="track-main">
        {showCover && <Cover src={track.image} className="track-cover" />}
        <span className="track-text">
          <span className="track-name">{track.name}</span>
          <span className="track-artists">
            {track.artists.map((a, k) => (
              <span key={a.uri || k}>
                {k > 0 && ", "}
                <a onClick={() => a.uri && h.current.open(a.uri)}>{a.name}</a>
              </span>
            ))}
          </span>
        </span>
      </span>
      {showPlays ? (
        <span className="track-album track-plays">{track.plays !== undefined ? formatCount(track.plays) : ""}</span>
      ) : (
        showAlbum && (
          <span className="track-album">
            {track.album && <a onClick={() => h.current.open(track.album!.uri)}>{track.album.name}</a>}
          </span>
        )
      )}
      {showAlbum && showAdded && <span className="track-added">{formatAgo(track.addedAt)}</span>}
    </>
  );
});

/** Static duration + options button: skipped whenever only selection, playback, saved state or row index changes. */
const TrackRowTimeTail = memo(function TrackRowTimeTail({
  track,
  indexRef,
  h,
}: {
  track: Track;
  indexRef: MutableRefObject<number>;
  h: MutableRefObject<RowHandlers>;
}) {
  return (
    <>
      <span>{formatDuration(track.durationMs)}</span>
      <button
        className="row-more"
        aria-label={t("More options for {name}", { name: track.name })}
        title={t("More options")}
        onClick={(e) => {
          e.stopPropagation();
          h.current.menu(indexRef.current, e);
        }}
      >
        <MoreIcon size={16} />
      </button>
    </>
  );
});

const TrackRow = memo(function TrackRow({
  track,
  index,
  showAlbum,
  showPlays,
  showAdded,
  showCover,
  selStore,
  activeStore,
  dragState,
  rowEls,
  h,
}: {
  track: Track;
  index: number;
  showAlbum: boolean;
  showPlays: boolean;
  showAdded: boolean;
  showCover: boolean;
  selStore: SelectionStore;
  activeStore: ActiveStore;
  dragState: MutableRefObject<{ from: Set<number> | null; dropAt: number | null; lastIdx: number }>;
  rowEls: MutableRefObject<Map<number, HTMLElement>>;
  h: MutableRefObject<RowHandlers>;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const indexRef = useRef(index);
  indexRef.current = index;

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const map = rowEls.current;
    map.set(index, el);
    return () => {
      if (map.get(index) === el) map.delete(index);
    };
  }, [index, rowEls]);

  const subscribeSel = useCallback((l: () => void) => selStore.subscribeRow(index, l), [selStore, index]);
  const selected = useSyncExternalStore(subscribeSel, () => selStore.has(index));

  const subscribeActive = useCallback((l: () => void) => activeStore.subscribeRow(index, l), [activeStore, index]);
  const active = useSyncExternalStore(subscribeActive, () => activeStore.get(index));
  const current = active > 0;
  const playing = active === 2;

  const [saved, toggleSaved] = useSaved(track.uri);
  const ds = dragState.current;
  const dragging = !!ds.from?.has(index);
  const marker = ds.from && ds.dropAt === index ? "drop-before" : ds.from && ds.dropAt === index + 1 && index === ds.lastIdx ? "drop-after" : "";

  return (
    <div
      ref={rowRef}
      className={`track-row ${current ? "current" : ""} ${selected ? "selected" : ""} ${track.playable ? "" : "unplayable"} ${saved ? "liked" : ""} ${marker} ${dragging ? "dragging" : ""}`}
      onClick={(e) => {
        // Links (artist, album) and buttons do their own thing.
        if (!(e.target as HTMLElement).closest("a, button")) h.current.select(index, e);
      }}
      onDoubleClick={() => track.playable && h.current.play(index)}
      onContextMenu={(e) => h.current.menu(index, e)}
      draggable
      onDragStart={(e) => {
        const rows = h.current.dragRows(index);
        e.dataTransfer.effectAllowed = "copyMove";
        e.dataTransfer.setData(TRACKS_MIME, JSON.stringify(rows.map((r) => r.uri)));
        e.dataTransfer.setData("text/plain", rows.map((r) => r.name).join(", "));
        beginDrag({ kind: "tracks", uris: rows.map((r) => r.uri), label: rows.length === 1 ? rows[0].name : t("{n} songs", { n: rows.length }) });
        h.current.dragStart(index);
      }}
      onDragOver={(e) => {
        if (!h.current.canDropOn(index)) return;
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        h.current.dragOver(index, e.clientY > r.top + r.height / 2);
      }}
      onDrop={(e) => {
        if (!h.current.canDropOn(index)) return;
        e.preventDefault();
        h.current.drop();
      }}
      onDragEnd={() => h.current.dragEnd()}
    >
      <span className="track-num">
        <span className="num">{playing ? <Eq /> : index + 1}</span>
        {selected && (
          <span className="row-check" aria-hidden>
            <CheckIcon size={12} />
          </span>
        )}
        <button
          className="row-play"
          aria-label={t("Play")}
          disabled={!track.playable}
          onClick={() => (current ? h.current.toggle() : h.current.play(index))}
        >
          <RowPlayIcon playing={playing} />
        </button>
      </span>
      <TrackRowMain track={track} showCover={showCover} showAlbum={showAlbum} showPlays={showPlays} showAdded={showAdded} h={h} />
      <span className="track-time">
        <LikeButtonView saved={saved} onToggle={toggleSaved} size={16} className="row-like" />
        <TrackRowTimeTail track={track} indexRef={indexRef} h={h} />
      </span>
    </div>
  );
});
