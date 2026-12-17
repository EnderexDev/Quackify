// In-app navigation with back and forward, like a browser history of pages.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export type Route =
  | { page: "home" }
  /** Explore: genres and moods (Browse all). */
  | { page: "explore" }
  | { page: "search"; term: string; tab?: import("../api/types").SearchTab }
  | { page: "collection"; uri: string }
  | { page: "artist"; uri: string }
  /** The song playing, big, with its lyrics. */
  | { page: "song" }
  | { page: "settings" }
  | { page: "user"; uri: string }
  | { page: "show"; uri: string }
  | { page: "episode"; uri: string }
  /** A genre or mood page from Browse all. */
  | { page: "browse"; uri: string }
  /** Your Library, whole page: one kind, or the playlists inside a folder (`title` is its name). */
  | { page: "library"; filter: Exclude<import("../api/types").LibraryFilter, null>; folder?: string; title?: string }
  /** "Show all" of a row: a Home section, a genre page's section, a discography or related artists. */
  | { page: "cards"; source: "home" | "browse" | "discography" | "related"; uri: string; title?: string; from?: string };

export type Nav = {
  route: Route;
  go: (r: Route) => void;
  /** Swaps the current page without a history entry (typing in the search box). */
  replace: (r: Route) => void;
  back: () => void;
  forward: () => void;
  canBack: boolean;
  canForward: boolean;
  /** Opens the page for a Spotify URI (playlist, album, artist, Liked Songs, a folder named `title`). */
  open: (uri: string, title?: string) => void;
};

const NavContext = createContext<Nav | null>(null);

export function useNav(): Nav {
  const n = useContext(NavContext);
  if (!n) throw new Error("useNav outside NavProvider");
  return n;
}

const same = (a: Route, b: Route) => JSON.stringify(a) === JSON.stringify(b);

const MAX_HISTORY = 200;

export function NavProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ stack: Route[]; at: number }>({ stack: [{ page: "home" }], at: 0 });
  const route = state.stack[state.at];

  const go = useCallback(
    (r: Route) =>
      setState((s) => {
        if (same(s.stack[s.at], r)) return s;
        const next = [...s.stack.slice(0, s.at + 1), r];
        const trimmed = next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
        return { stack: trimmed, at: trimmed.length - 1 };
      }),
    [],
  );

  const replace = useCallback(
    (r: Route) =>
      setState((s) =>
        same(s.stack[s.at], r) ? s : { stack: s.stack.map((x, i) => (i === s.at ? r : x)), at: s.at },
      ),
    [],
  );
  const back = useCallback(() => setState((s) => (s.at > 0 ? { ...s, at: s.at - 1 } : s)), []);
  const forward = useCallback(
    () => setState((s) => (s.at < s.stack.length - 1 ? { ...s, at: s.at + 1 } : s)),
    [],
  );
  const open = useCallback(
    (uri: string, title?: string) => {
      // A folder is spotify:user:<id>:folder:<id>, so it goes before the profile.
      if (/^spotify:user:[^:]+:folder:/.test(uri)) go({ page: "library", filter: "Playlists", folder: uri, title });
      else if (uri.startsWith("spotify:artist:")) go({ page: "artist", uri });
      else if (/^spotify:(playlist|album|collection)/.test(uri)) go({ page: "collection", uri });
      else if (uri.startsWith("spotify:page:")) go({ page: "browse", uri });
      else if (uri.startsWith("spotify:show:")) go({ page: "show", uri });
      else if (uri.startsWith("spotify:episode:")) go({ page: "episode", uri });
      else if (uri.startsWith("spotify:user:")) go({ page: "user", uri });
    },
    [go],
  );

  const canBack = state.at > 0;
  const canForward = state.at < state.stack.length - 1;
  const value = useMemo<Nav>(
    () => ({ route, go, replace, back, forward, canBack, canForward, open }),
    [route, go, replace, back, forward, canBack, canForward, open],
  );

  return <NavContext.Provider value={value}>{children}</NavContext.Provider>;
}
