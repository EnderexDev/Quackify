// Whether things are in the user's library (liked songs, saved albums and playlists, followed
// artists). Every component asking about a URI in the same tick shares one lookup, in batches
// of 50, and a toggle shows at once and rolls back if Spotify refuses it. A change wakes only the
// components showing that URI, not every heart on the page.
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { areSaved, save, unsave } from "../api/library";
import { t } from "../i18n";
import { toast } from "./toast";

/** A heart changed in the other window (the main one or the mini player): this one follows. */
const SAVED_EVENT = "saved-changed";
listen<{ uri: string; value: boolean }>(SAVED_EVENT, ({ payload }) => {
  if (known.get(payload.uri) === payload.value) return;
  remember(payload.uri, payload.value);
  notify([payload.uri]);
  if (payload.uri.startsWith("spotify:track:")) {
    likedListeners.forEach((l) => l(payload.value ? 1 : -1));
  } else {
    libraryListeners.forEach((l) => l());
  }
});

const BATCH = 50;
const BATCH_CONCURRENCY = 4;
const KNOWN_MAX = 5000;
const known = new Map<string, boolean>();
const waiting = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
let flushScheduled = false;

function remember(uri: string, value: boolean) {
  if (known.size >= KNOWN_MAX && !known.has(uri)) {
    const oldest = known.keys().next().value;
    if (oldest !== undefined) known.delete(oldest);
  }
  known.set(uri, value);
}

/** Drops every cached saved flag (used on logout or account switch). */
export function clearSaved() {
  const affected = [...known.keys()];
  known.clear();
  waiting.clear();
  notify(affected);
}

const notify = (uris: Iterable<string>) => {
  for (const uri of uris) listeners.get(uri)?.forEach((l) => l());
};

/** Called when the library structure changes (playlists, albums, artists, shows), so lists reload. */
const libraryListeners = new Set<() => void>();
export const notifyLibraryChanged = () => libraryListeners.forEach((l) => l());

export function onLibraryChanged(listener: () => void): () => void {
  libraryListeners.add(listener);
  return () => libraryListeners.delete(listener);
}

/** Called when an individual song is liked or unliked (+1 / -1), so counters follow without reloading lists. */
const likedListeners = new Set<(delta: number) => void>();
export function onLikedChanged(listener: (delta: number) => void): () => void {
  likedListeners.add(listener);
  return () => likedListeners.delete(listener);
}

function request(uri: string) {
  if (known.has(uri) || waiting.has(uri)) return;
  waiting.add(uri);
  if (flushScheduled) return;
  flushScheduled = true;
  setTimeout(async () => {
    flushScheduled = false;
    const uris = [...waiting];
    waiting.clear();
    const chunks: string[][] = [];
    for (let i = 0; i < uris.length; i += BATCH) chunks.push(uris.slice(i, i + BATCH));
    let cursor = 0;
    const worker = async () => {
      while (cursor < chunks.length) {
        const chunk = chunks[cursor++];
        try {
          const answers = await areSaved(chunk);
          chunk.forEach((u, j) => remember(u, answers[j] ?? false));
          notify(chunk);
        } catch {
          // Unknown stays unknown; a later render asks again.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, chunks.length) }, worker));
  }, 0);
}

export async function setSaved(uri: string, value: boolean) {
  const before = known.get(uri);
  const isTrack = uri.startsWith("spotify:track:");
  const delta = value ? 1 : -1;
  remember(uri, value);
  notify([uri]);
  if (isTrack && before !== value) likedListeners.forEach((l) => l(delta));
  try {
    await (value ? save([uri]) : unsave([uri]));
    if (!isTrack) libraryListeners.forEach((l) => l());
    emit(SAVED_EVENT, { uri, value }).catch(() => {});
  } catch (e) {
    if (before === undefined) known.delete(uri);
    else remember(uri, before);
    notify([uri]);
    if (isTrack && before !== value) likedListeners.forEach((l) => l(-delta));
    toast(e, { label: t("Try again"), run: () => setSaved(uri, value) });
  }
}

/** Records a change already made on Spotify (a batch save), so every heart follows. */
export function markSaved(uri: string, value: boolean) {
  remember(uri, value);
  notify([uri]);
}

/** [saved (undefined while unknown), toggle]. */
export function useSaved(uri: string | null | undefined): [boolean | undefined, () => void] {
  const subscribe = useCallback(
    (l: () => void) => {
      if (!uri) return () => {};
      let set = listeners.get(uri);
      if (!set) listeners.set(uri, (set = new Set()));
      set.add(l);
      return () => {
        set.delete(l);
        if (set.size === 0) listeners.delete(uri);
      };
    },
    [uri],
  );
  const value = useSyncExternalStore(subscribe, () => (uri ? known.get(uri) : undefined));
  useEffect(() => {
    if (uri) request(uri);
  }, [uri]);
  const toggle = useCallback(() => {
    if (uri) setSaved(uri, !known.get(uri));
  }, [uri]);
  return [value, toggle];
}

/** What is known now about one URI, for a menu built at the click. */
export const knownSaved = (uri: string): boolean | undefined => known.get(uri);
