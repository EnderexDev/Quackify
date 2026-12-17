import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { editPlaylist, moveInPlaylist, removeFromPlaylist, unsave } from "../api/library";
import { collection, PAGE_SIZE, play } from "../api/spotify";
import type { Collection as Data, Track } from "../api/types";
import { useContextMenu } from "../components/ContextMenu";
import { Cover } from "../components/Cover";
import { ConfirmDialog, EditDetailsDialog } from "../components/Dialog";
import { SaveButton } from "../components/LikeButton";
import { collectionMenu } from "../components/menus";
import { t } from "../i18n";
import { useSaved } from "../state/saved";
import { SearchIcon, ShuffleIcon, SortIcon } from "../components/icons";
import { OPEN_PALETTE_EVENT } from "../state/palette";
import { PlayButton } from "../components/PlayButton";
import { TrackList } from "../components/TrackList";
import { useNav } from "../state/nav";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { notifyLibraryChanged } from "../state/saved";
import { notify, toast } from "../state/toast";
import { formatCount } from "../util/format";
import { kindLabel } from "../util/kinds";
import { useAsync } from "../util/useAsync";
import { Empty, Failed, Loading } from "./common";
import { LengthStat, PageHead, Stat } from "./pageHead";

type Sort = "custom" | "added" | "title" | "artist" | "album" | "duration";

const SORT_LABEL: Record<Sort, () => string> = {
  custom: () => t("Custom order"),
  added: () => t("Date added"),
  title: () => t("Title"),
  artist: () => t("Artist"),
  album: () => t("Album"),
  duration: () => t("Duration"),
};

const textCollator = new Intl.Collator(undefined, { sensitivity: "base" });
const byText = (pick: (t: Track) => string) => (a: Track, b: Track) => textCollator.compare(pick(a), pick(b));
const COMPARE: Record<Exclude<Sort, "custom">, (a: Track, b: Track) => number> = {
  // Newest first, like Spotify.
  added: (a, b) => (b.addedAt ?? "").localeCompare(a.addedAt ?? ""),
  title: byText((t) => t.name),
  artist: byText((t) => t.artists[0]?.name ?? ""),
  album: byText((t) => t.album?.name ?? ""),
  duration: (a, b) => a.durationMs - b.durationMs,
};

const LOAD_ALL_CONCURRENCY = 4;


/** A playlist, album or Liked Songs: header, play button, and every track (paged on scroll). */
export function Collection({ uri }: { uri: string }) {
  const { data, error, loading, retry } = useAsync(() => collection(uri, 0), uri);
  if (error) return <Failed error={error} onRetry={retry} />;
  if (loading || !data) return <Loading />;
  return <Loaded key={uri} first={data} />;
}

function Loaded({ first }: { first: Data }) {
  const getPlayer = usePlayerNow();
  const uri = first.uri;
  const isCurrent = usePlayerSelect((p) => p.contextUri === uri);
  const playing = usePlayerSelect((p) => p.contextUri === uri && p.playing);
  const shuffle = usePlayerSelect((p) => p.shuffle);
  const nav = useNav();
  const openMenu = useContextMenu();
  const [title, setTitle] = useState(first.title);
  const [description, setDescription] = useState(first.description);
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  const own = first.kind === "playlist" && first.canEditMetadata;
  // Rows removed here, so the song count follows without a reload.
  const [removed, setRemoved] = useState(0);
  const [tracks, setTracks] = useState<Track[]>(first.tracks);
  const [done, setDone] = useState(first.tracks.length >= first.total || first.tracks.length < PAGE_SIZE);
  const loadingMore = useRef(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const [saved] = useSaved(first.kind === "album" || (first.kind === "playlist" && !own) ? uri : undefined);
  // Search and sort, for playlists and Liked Songs. Liked Songs comes newest first already.
  const listTools = first.kind !== "album";
  const naturalSort: Sort = first.kind === "liked" ? "added" : "custom";
  const [sort, setSort] = useState<Sort>(naturalSort);
  const [filter, setFilter] = useState("");
  const reordered = sort !== naturalSort || filter.trim() !== "";

  // Every page, for sorting, searching and whole-list actions: they need all the songs.
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const doneRef = useRef(done);
  doneRef.current = done;
  const loadingAll = useRef<Promise<Track[]> | null>(null);
  // Loading every page stops when the page closes.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // While pages are loading, the list is not edited: an edit moves the server's page offsets.
  const [bulkLoading, setBulkLoading] = useState(false);
  const loadAll = (): Promise<Track[]> => {
    if (doneRef.current) return Promise.resolve(tracksRef.current);
    if (!loadingAll.current) setBulkLoading(true);
    loadingAll.current ??= (async () => {
      // Fetch remaining pages with bounded concurrency; only rows beyond what is already
      // in state when the fetch completes are appended, avoiding scroll-vs-loadAll duplicates.
      const start = tracksRef.current.length;
      const offsets: number[] = [];
      for (let at = start; at < first.total; at += PAGE_SIZE) offsets.push(at);
      const pages: Track[][] = new Array(offsets.length);
      let cursor = 0;
      const worker = async () => {
        while (alive.current && cursor < offsets.length) {
          const idx = cursor++;
          const page = await collection(uri, offsets[idx]);
          pages[idx] = page.tracks;
        }
      };
      await Promise.all(Array.from({ length: Math.min(LOAD_ALL_CONCURRENCY, offsets.length) }, worker));
      if (!alive.current) throw new Error("left the page");
      const fetched: Track[] = [];
      for (const page of pages) {
        if (!page || page.length === 0) break;
        fetched.push(...page);
      }
      const skip = Math.max(0, tracksRef.current.length - start);
      const tail = skip > 0 ? fetched.slice(skip) : fetched;
      const all = [...tracksRef.current, ...tail];
      setTracks((prev) => {
        const prevSkip = Math.max(0, prev.length - start);
        const append = prevSkip > 0 ? fetched.slice(prevSkip) : fetched;
        return append.length ? [...prev, ...append] : prev;
      });
      setDone(true);
      return all;
    })().finally(() => {
      loadingAll.current = null;
      if (alive.current) setBulkLoading(false);
    });
    return loadingAll.current;
  };
  const [loadingForView, setLoadingForView] = useState(false);
  useEffect(() => {
    if (!reordered || done) return;
    setLoadingForView(true);
    loadAll()
      .catch((e) => alive.current && toast(e))
      .finally(() => alive.current && setLoadingForView(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reordered, done]);

  // The rows shown, and where each sits in the list's own order.
  const view = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const sorted = sort !== naturalSort && sort !== "custom";
    if (!q && !sorted) return { tracks, positions: undefined as number[] | undefined };
    let rows = tracks.map((t, i) => ({ t, i }));
    if (q) {
      rows = rows.filter(({ t }) =>
        [t.name, t.album?.name ?? "", ...t.artists.map((a) => a.name)].some((x) => x.toLowerCase().includes(q)),
      );
    }
    if (sorted) rows = [...rows].sort((a, b) => COMPARE[sort](a.t, b.t));
    return { tracks: rows.map((r) => r.t), positions: rows.map((r) => r.i) };
  }, [tracks, filter, sort, naturalSort]);

  // Next page when the end of the list comes into view.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || done) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting || loadingMore.current || loadingAll.current) return;
        loadingMore.current = true;
        const offset = tracksRef.current.length;
        collection(uri, offset)
          .then((page) => {
            if (!alive.current || loadingAll.current) return;
            setTracks((prev) => (prev.length === offset ? [...prev, ...page.tracks] : prev));
            if (page.tracks.length < PAGE_SIZE || offset + page.tracks.length >= first.total) setDone(true);
          })
          .catch((e) => {
            if (!alive.current) return;
            toast(e);
            setDone(true);
          })
          .finally(() => (loadingMore.current = false));
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [tracks.length, done, uri, first.total]);

  // Optimistic: the list changes at once and comes back if Spotify refuses. `i` is the row's
  // place in the list's own order.
  const removeAt = (indices: number[]) => {
    const gone = indices.map((i) => tracks[i]).filter((t) => t?.uid);
    if (gone.length === 0) return;
    const goneSet = new Set(indices);
    const before = tracks;
    setTracks(tracks.filter((_, j) => !goneSet.has(j)));
    removeFromPlaylist(
      uri,
      gone.map((t) => t.uid!),
    ).then(
      () => {
        setRemoved((n) => n + gone.length);
        notify(gone.length === 1 ? t("Removed from {name}", { name: title }) : t("Removed {n} songs from {name}", { n: gone.length, name: title }));
      },
      (e) => {
        setTracks(before);
        toast(e);
      },
    );
  };
  // Rows `from` (in order) go to just before row `to` (or to the end).
  const move = (from: number[], to: number) => {
    const fromSet = new Set(from);
    const moving = from.map((i) => tracks[i]);
    if (moving.some((t) => !t?.uid) || fromSet.has(to)) return;
    // Dropped right after a single row being moved: nothing changes.
    if (from.length === 1 && from[0] + 1 === to) return;
    // The first row below the drop point that is not being moved anchors the move.
    let anchorAt = to;
    while (anchorAt < tracks.length && fromSet.has(anchorAt)) anchorAt++;
    const anchorRow = tracks[anchorAt];
    const before = tracks;
    const rest = tracks.filter((_, j) => !fromSet.has(j));
    const at = anchorRow ? rest.indexOf(anchorRow) : rest.length;
    rest.splice(at, 0, ...moving);
    setTracks(rest);
    moveInPlaylist(
      uri,
      moving.map((t) => t.uid!),
      anchorRow?.uid ?? null,
    ).catch((e) => {
      setTracks(before);
      toast(e);
    });
  };

  const playList = () => (isCurrent ? getPlayer().toggle() : play.context(uri).catch(toast));
  const openMore = (e: React.MouseEvent) =>
    openMenu(
      e,
      collectionMenu({
        kind: first.kind as "playlist" | "album" | "liked",
        uri,
        title,
        saved,
        own,
        artists: first.kind === "album" ? (tracks[0]?.artists ?? []) : [],
        songs: () => loadAll().then((all) => all.filter((t) => t.playable).map((t) => t.uri)),
        nav,
        onEdit: () => setDialog("edit"),
        onDelete: () => setDialog("delete"),
      }),
    );
  // The length shows once every song is known: an album at once, a long playlist when all of it loaded.
  const totalMs = useMemo(() => (done ? tracks.reduce((s, t) => s + t.durationMs, 0) : 0), [done, tracks]);
  // An album's guests: artists on its songs besides its own, at most 6.
  const guests = useMemo(() => {
    if (first.kind !== "album") return [];
    const albumArtists = new Set((tracks[0]?.artists ?? []).map((a) => a.uri));
    return [...new Map(tracks.flatMap((t) => t.artists).filter((a) => a.uri && !albumArtists.has(a.uri)).map((a) => [a.uri, a])).values()].slice(0, 6);
  }, [first.kind, tracks]);
  const color = first.color ?? "#3a3a3a";

  // Keep TrackList callbacks stable so header state changes (play/pause, shuffle, save) skip re-rendering rows.
  const viewRef = useRef(view);
  viewRef.current = view;
  const removeRef = useRef(removeAt);
  removeRef.current = removeAt;
  const moveRef = useRef(move);
  moveRef.current = move;
  const handlePlay = useCallback((i: number) => {
    const t = viewRef.current.tracks[i];
    if (t) play.context(uri, t.uri).catch(toast);
  }, [uri]);
  const canRemove = first.canEditItems && !bulkLoading;
  const canMove = first.canEditItems && !reordered && !bulkLoading;
  const handleRemove = useCallback((rows: number[]) => {
    const pos = viewRef.current.positions;
    removeRef.current(pos ? rows.map((i) => pos[i]) : rows);
  }, []);
  const handleMove = useCallback((from: number[], to: number) => moveRef.current(from, to), []);

  const songs = first.total - removed;

  return (
    <div className="page collection" style={{ ["--tint" as string]: color }}>
      <PageHead
        cover={<Cover src={first.image} kind={first.kind} shaped className="head-cover" />}
        kind={kindLabel(first)}
        title={
          <>
            <span
              className={own ? "editable" : undefined}
              onClick={() => own && setDialog("edit")}
              title={own ? t("Edit details") : undefined}
            >
              {title}
            </span>
            {first.owner && (
              <span className="kit-dim head-dim">
                {first.ownerImage && <Cover src={first.ownerImage} kind={first.kind === "album" ? "artist" : "user"} className="head-owner-image" />}
                {first.ownerUri ? (
                  <a className="head-link" onClick={() => nav.open(first.ownerUri!)}>
                    {first.owner}
                  </a>
                ) : (
                  first.owner
                )}
              </span>
            )}
          </>
        }
        long={title.length + first.owner.length > 34}
        stats={
          <>
            <Stat label={songs === 1 ? t("Song") : t("Songs")} value={formatCount(songs)} />
            {totalMs > 0 && <LengthStat label={t("Duration")} ms={totalMs} />}
          </>
        }
        more={{ label: t("More options for {name}", { name: title }), onClick: openMore }}
        actions={
          <>
            <PlayButton size={56} playing={isCurrent && playing} onClick={playList} />
            <button
              className={`icon-btn big ${shuffle ? "on" : ""}`}
              onClick={() => getPlayer().setShuffle(!shuffle)}
              aria-label={shuffle ? t("Disable shuffle") : t("Enable shuffle")}
              title={shuffle ? t("Disable shuffle") : t("Enable shuffle")}
            >
              <ShuffleIcon size={28} />
            </button>
            {(first.kind === "album" || (first.kind === "playlist" && !own)) && <SaveButton uri={uri} kind={first.kind} />}
          </>
        }
      >
        {first.kind === "playlist" && description && <p className="head-desc">{description}</p>}
        {first.kind === "album" && first.description && <p className="head-meta">{first.description}</p>}
        {guests.length > 0 && (
          <div className="head-chips">
            {guests.map((g) => (
              <button key={g.uri} className="chip" onClick={() => nav.open(g.uri)}>
                {t("with {name}", { name: g.name })}
              </button>
            ))}
          </div>
        )}
      </PageHead>
      {listTools && (
        <div className="page-bar">
          <div className="list-tools">
            <label className="list-sort-pill">
              <SortIcon size={14} />
              <select className="list-sort" value={sort} aria-label={t("Sort by")} onChange={(e) => setSort(e.currentTarget.value as Sort)}>
                {(Object.keys(SORT_LABEL) as Sort[])
                  .filter((k) => first.kind !== "liked" || k !== "custom")
                  .map((k) => (
                    <option key={k} value={k}>
                      {SORT_LABEL[k]()}
                    </option>
                  ))}
              </select>
            </label>
            <label className="list-search">
              <SearchIcon size={16} />
              <input
                value={filter}
                placeholder={first.kind === "liked" ? t("Search in {name}", { name: t("Liked Songs") }) : t("Search in playlist")}
                onChange={(e) => setFilter(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Escape") return;
                  setFilter("");
                  e.currentTarget.blur();
                }}
              />
            </label>
          </div>
        </div>
      )}
      {loadingForView && (
        <div className="more">
          <div className="spinner small" />
        </div>
      )}
      {reordered && !loadingForView && view.tracks.length === 0 && (
        <p className="muted pad">{t("No songs match “{term}”.", { term: filter.trim() })}</p>
      )}
      <TrackList
        tracks={view.tracks}
        positions={reordered ? view.positions : undefined}
        contextUri={uri}
        showAlbum={first.kind !== "album"}
        showCover={first.kind !== "album"}
        showAdded={first.kind !== "album"}
        onPlay={handlePlay}
        // While the rest of the list loads, rows are not removed or moved: their places are still moving.
        onRemove={canRemove ? handleRemove : undefined}
        // Dragging only means something in the list's own order.
        onMove={canMove ? handleMove : undefined}
        playlistName={title}
      />
      {!done && !reordered && (
        <div ref={sentinel} className="more">
          <div className="spinner small" />
        </div>
      )}
      {first.kind === "playlist" && tracks.length === 0 && done && (
        <Empty title={t("This playlist is empty")} text={t("Find songs and add them with the right click, or drag them onto it in Your Library.")}>
          <button className="pill-btn white" onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}>
            <SearchIcon size={14} />
            {t("Find songs")}
          </button>
        </Empty>
      )}
      {dialog === "edit" && (
        <EditDetailsDialog
          name={title}
          description={description}
          onClose={() => setDialog(null)}
          onSave={async (n, d) => {
            try {
              await editPlaylist(uri, n, d);
              setTitle(n);
              setDescription(d);
              notifyLibraryChanged();
            } catch (e) {
              toast(e);
              throw e;
            }
          }}
        />
      )}
      {dialog === "delete" && (
        <ConfirmDialog
          title={t("Delete from Your Library?")}
          message={t("This will delete {name} from Your Library.", { name: title })}
          confirmLabel={t("Delete")}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            try {
              await unsave([uri]);
              notifyLibraryChanged();
              nav.go({ page: "home" });
            } catch (e) {
              toast(e);
              throw e;
            }
          }}
        />
      )}
    </div>
  );
}
