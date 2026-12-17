// Calls into the Rust side. Reads go through a short in-memory cache so going back to a page
// is instant; a failed read is dropped from the cache so the next visit retries.
import { invoke } from "@tauri-apps/api/core";
import * as n from "./normalize";
import { locale, t } from "../i18n";
import { formatDuration } from "../util/format";
import type {
  Artist,
  BrowsePage,
  Card,
  CardPage,
  Category,
  Collection,
  Credits,
  Episode,
  EpisodePage,
  Home,
  LibraryFilter,
  LibraryPage,
  LibrarySort,
  Lyrics,
  Profile,
  SearchPage,
  SearchTab,
  SearchResults,
  Show,
  TopContent,
  Track,
  TrackDetails,
  Named,
} from "./types";

const TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 300;
const cache = new Map<string, { at: number; value: Promise<unknown> }>();

// Home and the first page of Your Library are also kept on disk: at the next start they show at
// once, while Spotify is still connecting (about a second), and the fresh answer replaces them.
// The components that showed a kept copy hear it through onRefreshed.
const DISK = "read:";
const keptOnDisk = (key: string) => key === "home" || key === "library:counts" || /^library:[^:]*:[^:]*::null:0$/.test(key);
const refreshed = new Set<(key: string) => void>();
// Bumped by every clearCache: an answer asked for before it is not written to disk, so a read
// started before a library change or a language switch cannot bring the old copy back.
let clears = 0;

/** Calls `f` with the key of a read whose kept copy was shown and has now been replaced. */
export function onRefreshed(f: (key: string) => void): () => void {
  refreshed.add(f);
  return () => refreshed.delete(f);
}

function fromDisk(key: string): string | null {
  try {
    return localStorage.getItem(DISK + key);
  } catch {
    return null;
  }
}

function toDisk(key: string, json: string) {
  try {
    localStorage.setItem(DISK + key, json);
  } catch {
    // Storage full or off: the next start waits for Spotify, as before.
  }
}

// The reads a load makes before its first await, for useAsync to know what it showed.
let reading: Set<string> | null = null;

/** Runs `load`, noting the cached reads it starts, so a refreshed one can run it again. */
export function readsOf<T>(load: () => Promise<T>): [Promise<T>, Set<string>] {
  const outer = reading;
  const keys = new Set<string>();
  reading = keys;
  try {
    return [load(), keys];
  } finally {
    reading = outer;
  }
}

function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  reading?.add(key);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as Promise<T>;
  const value = load();
  cache.delete(key);
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key);
  });
  if (!keptOnDisk(key)) return value;
  // A kept copy only stands in for the first read of this run.
  const kept = hit ? null : fromDisk(key);
  const asked = clears;
  value.then(
    (fresh) => {
      const json = JSON.stringify(fresh);
      if (json === kept || asked !== clears) return;
      toDisk(key, json);
      if (kept !== null) refreshed.forEach((f) => f(key));
    },
    () => {},
  );
  if (kept === null) return value;
  try {
    return Promise.resolve(JSON.parse(kept) as T);
  } catch {
    return value;
  }
}

/** Drops cached reads: all of them, or those whose key starts with `prefix`; the copies kept on
 * disk go too, so a changed library or another language is never shown from them. */
export function clearCache(prefix?: string) {
  clears++;
  for (const key of [...cache.keys()]) if (!prefix || key.startsWith(prefix)) cache.delete(key);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(DISK) && (!prefix || k.slice(DISK.length).startsWith(prefix))) localStorage.removeItem(k);
    }
  } catch {
    // No storage: nothing kept.
  }
}

// The language goes with every read: Spotify writes the Home section titles ("Jump back in"),
// genre names and the like in it. Sent from here, not from the Rust settings, so a read made
// right after a language switch is already in the new one.
function query(op: string, variables: Record<string, unknown>): Promise<unknown> {
  return invoke("spotify_query", { op, variables, locale: locale() });
}

export const PAGE_SIZE = 100;

const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const INTEGRATION = "INTEGRATION_WEB_PLAYER";
/** How many cards one "Show all" page asks for. */
export const CARD_PAGE_SIZE = 40;

export function getHome(): Promise<Home> {
  const tz = timeZone();
  return cached("home", async () =>
    n.toHome(
      await query("home", {
        timeZone: tz,
        sp_t: "",
        facet: "",
        sectionItemsLimit: 10,
        includeEpisodeContentRatingsV2: false,
        homeEndUserIntegration: "INTEGRATION_WEB_PLAYER",
      }),
    ),
  );
}

export function search(term: string): Promise<SearchResults> {
  return cached(`search:${term}`, async () =>
    n.toSearch(
      await query("searchDesktop", {
        searchTerm: term,
        offset: 0,
        limit: 10,
        numberOfTopResults: 5,
        includeAudiobooks: false,
        includePreReleases: false,
        includeAlbumPreReleases: false,
        includeAuthors: false,
        includeEpisodeContentRatingsV2: false,
      }),
    ),
  );
}

export type LibraryQuery = { filter: LibraryFilter; sort?: LibrarySort; text?: string; folder?: string | null };

/** The cache key of one page of Your Library. */
export function libraryKey(q: LibraryQuery, offset = 0): string {
  const { filter, sort = "Recents", text = "", folder = null } = q;
  return `library:${filter}:${sort}:${text}:${folder}:${offset}`;
}

/** One page of Your Library: filtered, sorted, searched, or inside a folder. */
export function library(q: LibraryQuery, offset = 0): Promise<LibraryPage> {
  const { filter, sort = "Recents", text = "", folder = null } = q;
  return cached(libraryKey(q, offset), async () =>
    n.toLibrary(
      await query("libraryV3", {
        filters: filter ? [filter] : [],
        order: sort === "Recents" ? null : sort,
        textFilter: text,
        features: ["LIKED_SONGS"],
        limit: 50,
        offset,
        flatten: false,
        expandedFolders: [],
        folderUri: folder,
        includeFoldersWhenFlattening: true,
      }),
    ),
  );
}

export type LibraryCounts = { liked: number; playlists: number; folders: number; albums: number; artists: number; podcasts: number };

/** How many of each kind Your Library holds: one small query per kind. Playlists inside
 * folders count; folders are the flattened list with them minus without them. */
export function libraryCounts(): Promise<LibraryCounts> {
  const total = (filter: LibraryFilter, flatten: boolean, withFolders: boolean) =>
    query("libraryV3", {
      filters: filter ? [filter] : [],
      order: null,
      textFilter: "",
      features: [],
      limit: 1,
      offset: 0,
      flatten,
      expandedFolders: [],
      folderUri: null,
      includeFoldersWhenFlattening: withFolders,
    }).then((d) => ((d as { me?: { libraryV3?: { totalCount?: number } } })?.me?.libraryV3?.totalCount ?? 0) as number);
  return cached("library:counts", async () => {
    const [liked, playlists, withFolders, albums, artists, podcasts] = await Promise.all([
      query("fetchLibraryTracks", { offset: 0, limit: 1 }).then(
        (d) => ((d as { me?: { library?: { tracks?: { totalCount?: number } } } })?.me?.library?.tracks?.totalCount ?? 0) as number,
      ),
      total("Playlists", true, false),
      total("Playlists", true, true),
      total("Albums", false, false),
      total("Artists", false, false),
      total("Podcasts & Shows", false, false),
    ]);
    return { liked, playlists, folders: Math.max(0, withFolders - playlists), albums, artists, podcasts };
  });
}

/** Pins an item to the top of Your Library, or unpins it. */
export async function pinInLibrary(uri: string, pin: boolean): Promise<void> {
  await query(pin ? "pinLibraryItem" : "unpinLibraryItem", { pinnableItemUri: uri });
  clearCache("library:");
}

/** One page of a playlist, album or Liked Songs, header included. */
export function collection(uri: string, offset = 0): Promise<Collection> {
  return cached(`collection:${uri}:${offset}`, async () => {
    const kind = n.kindOf(uri);
    if (kind === "album") {
      return n.toAlbum(await query("getAlbum", { uri, locale: "", offset, limit: PAGE_SIZE }));
    }
    if (kind === "liked") {
      return n.toLiked(await query("fetchLibraryTracks", { offset, limit: PAGE_SIZE }));
    }
    return n.toPlaylist(
      await query("fetchPlaylist", {
        uri,
        offset,
        limit: PAGE_SIZE,
        enableWatchFeedEntrypoint: false,
        includeEpisodeContentRatingsV2: false,
      }),
    );
  });
}

export function artist(uri: string): Promise<Artist> {
  return cached(`artist:${uri}`, async () =>
    n.toArtist(await query("queryArtistOverview", { uri, locale: "", includePrerelease: false })),
  );
}

const SEARCH_OPS = {
  tracks: "searchTracks",
  artists: "searchArtists",
  albums: "searchAlbums",
  playlists: "searchPlaylists",
  podcasts: "searchPodcasts",
  episodes: "searchEpisodes",
  users: "searchUsers",
} as const;
/** How many results one page of a search tab asks for. */
export const SEARCH_PAGE_SIZE = 40;

/** One page of a search tab. */
export function searchTab(tab: Exclude<SearchTab, "all">, term: string, offset = 0): Promise<SearchPage> {
  return cached(`searchTab:${tab}:${term}:${offset}`, async () =>
    n.toSearchPage(
      tab,
      await query(SEARCH_OPS[tab], {
        searchTerm: term,
        offset,
        limit: SEARCH_PAGE_SIZE,
        numberOfTopResults: 20,
        includeAudiobooks: false,
        includePreReleases: false,
        includeAlbumPreReleases: false,
        includeAuthors: false,
        includeEpisodeContentRatingsV2: false,
      }),
      offset,
    ),
  );
}

/** A user's profile; no username: yours. */
export function profile(username: string | null): Promise<Profile> {
  return cached(`profile:${username ?? "me"}`, async () => n.toProfile(await invoke("spotify_user_profile", { username })));
}

/** Your top artists and songs of the last four weeks. */
export function topContent(): Promise<TopContent> {
  return cached("topContent", async () =>
    n.toTopContent(
      await query("userTopContent", {
        includeTopArtists: true,
        topArtistsInput: { offset: 0, limit: 10, sortBy: "AFFINITY", timeRange: "SHORT_TERM" },
        includeTopTracks: true,
        topTracksInput: { offset: 0, limit: 10, sortBy: "AFFINITY", timeRange: "SHORT_TERM" },
      }),
    ),
  );
}

export async function isFollowingUser(uri: string): Promise<boolean> {
  const d = (await query("isFollowingUsers", { uris: [uri] })) as { users?: { following?: boolean }[] };
  return !!d?.users?.[0]?.following;
}

export async function followUser(username: string, follow: boolean): Promise<void> {
  await query(follow ? "followUsers" : "unfollowUsers", { usernames: [username] });
  clearCache("profile:");
}

/** One page of a Home section ("Show all"). */
export function homeSection(uri: string, offset = 0): Promise<CardPage> {
  return cached(`homeSection:${uri}:${offset}`, async () =>
    n.toHomeSection(
      await query("homeSection", {
        includeHomeChapterVideoCards: false,
        uri,
        homeEndUserIntegration: INTEGRATION,
        timeZone: timeZone(),
        sp_t: "",
        sectionItemsOffset: offset,
        sectionItemsLimit: CARD_PAGE_SIZE,
        includeEpisodeContentRatingsV2: false,
      }),
      offset,
    ),
  );
}

/** Search's Browse all: every genre and mood. */
export function browseAll(): Promise<Category[]> {
  return cached("browseAll", async () =>
    n.toBrowseAll(
      await query("browseAll", {
        pagePagination: { offset: 0, limit: 10 },
        sectionPagination: { offset: 0, limit: 99 },
        browseEndUserIntegration: INTEGRATION,
      }),
    ),
  );
}

/** A genre or mood page. */
export function browsePage(uri: string): Promise<BrowsePage> {
  return cached(`browse:${uri}`, async () =>
    n.toBrowsePage(
      await query("browsePage", {
        pagePagination: { offset: 0, limit: 20 },
        sectionPagination: { offset: 0, limit: 10 },
        uri,
        browseEndUserIntegration: INTEGRATION,
        includeEpisodeContentRatingsV2: false,
      }),
    ),
  );
}

/** One page of a genre page's section ("Show all"). */
export function browseSection(uri: string, offset = 0): Promise<CardPage> {
  return cached(`browseSection:${uri}:${offset}`, async () =>
    n.toBrowseSection(
      await query("browseSection", {
        pagination: { offset, limit: CARD_PAGE_SIZE },
        uri,
        browseEndUserIntegration: INTEGRATION,
        includeEpisodeContentRatingsV2: false,
      }),
      offset,
    ),
  );
}

/** One page of an artist's whole discography, newest first. */
export function discography(uri: string, offset = 0): Promise<CardPage> {
  return cached(`discography:${uri}:${offset}`, async () =>
    n.toDiscography(
      await query("queryArtistDiscographyAll", { uri, offset, limit: CARD_PAGE_SIZE, order: "DATE_DESC" }),
      offset,
    ),
  );
}

/** Every "Fans also like" artist. */
export function relatedArtists(uri: string): Promise<CardPage> {
  return cached(`related:${uri}`, async () => n.toRelatedArtists(await query("queryArtistRelated", { uri })));
}

/** The account's recent searches (shared with the other Spotify apps). */
export async function recentSearches(): Promise<Card[]> {
  return n.toRecentSearches(
    await query("recentSearches", { limit: 50, includeAuthors: false, includeEpisodeContentRatingsV2: false }),
  );
}

export async function saveRecentSearch(uri: string): Promise<void> {
  await query("saveRecentSearches", { uris: [uri] });
}

/** Removes these from recent searches. */
export async function removeRecentSearches(uris: string[]): Promise<void> {
  await query("removeRecentSearches", { uris });
}

/** The card for one Spotify URI (a link pasted in the search), read from its own page; null for
 * kinds the search has no card for (a genre page). */
export async function cardOf(uri: string): Promise<{ card: Card; track?: Track } | null> {
  const kind = uri.split(":")[1];
  // Pages come from their own cached reads, which an edit (a renamed playlist) clears; only the
  // song, which nobody edits, has a cache of its own here.
  if (kind === "track") return cached(`songCard:${uri}`, () => songCardOf(uri));
  const card = await pageCardOf(uri, kind);
  return card ? { card } : null;
}

async function songCardOf(uri: string): Promise<{ card: Card; track: Track }> {
  const [s] = await invoke<{ uri: string; name: string; artists: Named[]; album: Named | null; image: string | null; duration_ms: number }[]>(
    "spotify_tracks",
    { uris: [uri] },
  );
  // A string, like the Rust side's errors: the palette shows it as it is.
  if (!s) throw t("That song could not be found");
  const artists = s.artists.map((a) => a.name).join(", ");
  // The song itself too, so its ••• menu is a song's.
  const track: Track = {
    uri,
    name: s.name,
    artists: s.artists,
    album: s.album?.uri ? s.album : null,
    image: s.image,
    durationMs: s.duration_ms,
    playable: true,
    addedAt: null,
    uid: null,
  };
  return { card: { uri, kind: "track", title: s.name, subtitle: `${artists} · ${formatDuration(s.duration_ms)}`, image: s.image }, track };
}

async function pageCardOf(uri: string, kind: string): Promise<Card | null> {
  if (kind === "episode") {
    const e = await episode(uri);
    return { uri, kind: "episode", title: e.name, subtitle: e.show.name, image: e.image };
  }
  if (kind === "album" || kind === "playlist" || kind === "collection") {
    const c = await collection(uri);
    return { uri: c.uri, kind: c.kind, albumType: c.albumType, title: c.title, subtitle: c.owner, image: c.image };
  }
  if (kind === "artist") {
    const a = await artist(uri);
    return { uri, kind: "artist", title: a.name, subtitle: "", image: a.image };
  }
  if (kind === "show") {
    const s = await show(uri);
    return { uri, kind: "show", title: s.name, subtitle: s.publisher, image: s.image };
  }
  if (kind === "user") {
    const p = await profile(uri.slice("spotify:user:".length));
    return { uri: p.uri || uri, kind: "user", title: p.name, subtitle: "", image: p.image };
  }
  return null;
}

/** Everyone credited on a song. */
export function credits(trackUri: string): Promise<Credits> {
  return cached(`credits:${trackUri}`, async () =>
    n.toCredits(await query("queryTrackCreditsGroupedModal", { trackUri, contributorsLimit: 100, contributorsOffset: 0 })),
  );
}

/** The playlist Spotify makes from a song ("Go to song radio"). */
export function songRadio(trackUri: string): Promise<string> {
  return invoke<string>("spotify_song_radio", { uri: trackUri });
}

/** How many episodes one page of a show asks for. */
export const EPISODE_PAGE_SIZE = 50;

export function show(uri: string): Promise<Show> {
  return cached(`show:${uri}`, async () =>
    n.toShow(await query("queryShowMetadataV2", { uri, includeContentCapabilityTrait: false, includeEpisodeContentRatingsV2: false })),
  );
}

/** One page of a show's episodes, newest first. */
export function showEpisodes(uri: string, offset = 0): Promise<EpisodePage> {
  return cached(`showEpisodes:${uri}:${offset}`, async () =>
    n.toEpisodePage(
      await query("queryPodcastEpisodes", { uri, offset, limit: EPISODE_PAGE_SIZE, includeEpisodeContentRatingsV2: false }),
      offset,
    ),
  );
}

export function episode(uri: string): Promise<Episode> {
  return cached(`episode:${uri}`, async () => {
    const e = n.toSingleEpisode(await query("getEpisodeOrChapter", { uri, includeEpisodeContentRatingsV2: false }));
    if (!e) throw new Error("Spotify did not send this episode.");
    return e;
  });
}

/** The track's lyrics, or null when Spotify has none. */
export function lyrics(trackUri: string): Promise<Lyrics | null> {
  return cached(`lyrics:${trackUri}`, () => invoke<Lyrics | null>("spotify_lyrics", { uri: trackUri }));
}

/** The main artist and the credits of a track, for the Now Playing panel. */
export function trackDetails(trackUri: string, artistUri: string): Promise<TrackDetails> {
  return cached(`npv:${trackUri}`, async () =>
    n.toTrackDetails(
      await query("queryNpvArtist", {
        artistUri,
        trackUri,
        contributorsLimit: 10,
        contributorsOffset: 0,
        enableRelatedVideos: false,
        enableRelatedAudioTracks: false,
      }),
    ),
  );
}

// Playback.
export type Repeat = "off" | "all" | "one";

/** A queue track as the panel saw it; its song is used if the uid has changed since. */
export type QueueRef = { uid: string; uri: string };

/** A change to what plays next. */
export type QueueEdit =
  | { kind: "remove"; tracks: QueueRef[] }
  | { kind: "move"; tracks: QueueRef[]; before: QueueRef | null }
  | { kind: "clear" };

/** The shuffle and repeat the player shows; a new context starts with them, as in Spotify. */
export const modes: { shuffle: boolean; repeat: Repeat } = { shuffle: false, repeat: "off" };

export const play = {
  /** Plays an album, playlist or podcast, from `trackUri` when given, `positionMs` into it. */
  context: (contextUri: string, trackUri?: string, positionMs?: number) =>
    invoke("spotify_play_context", {
      contextUri,
      trackUri: trackUri ?? null,
      positionMs: positionMs ? Math.max(0, Math.round(positionMs)) : null,
      modes,
    }),
  tracks: (uris: string[], index: number) => invoke("spotify_play_tracks", { uris, index, modes }),
  pause: () => invoke("spotify_pause"),
  resume: () => invoke("spotify_resume"),
  next: () => invoke("spotify_next"),
  previous: () => invoke("spotify_previous"),
  seek: (positionMs: number) => invoke("spotify_seek", { positionMs: Math.max(0, Math.round(positionMs)) }),
  volume: (volume: number) => invoke("spotify_set_volume", { volume }),
  shuffle: (on: boolean) => invoke("spotify_set_shuffle", { on }),
  repeat: (repeat: Repeat) => invoke("spotify_set_repeat", { repeat }),
  addToQueue: (uri: string) => invoke("spotify_add_to_queue", { uri }),
  skipTo: (uri: string, uid: string) => invoke("spotify_skip_to", { uri, uid }),
  editQueue: (edit: QueueEdit) => invoke("spotify_edit_queue", { edit }),
};
