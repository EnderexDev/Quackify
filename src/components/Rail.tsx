import { useEffect, useRef } from "react";
import { t } from "../i18n";
import { carriesSongs } from "../state/drag";
import { useNav } from "../state/nav";
import { GridIcon, HeartOutlineIcon } from "./icons";
import { Sidebar } from "./Sidebar";
import { onPressAnywhere } from "./WindowControls";

type Props = { onSearch: () => void; libraryOpen: boolean; onLibrary: (open: boolean) => void };

/** The library tree opens under its tab. Drag a song over the tab to reveal playlist targets. */
export function Tabs({ onSearch, libraryOpen, onLibrary }: Props) {
  const nav = useNav();
  const anchor = useRef<HTMLDivElement>(null);
  const { page } = nav.route;
  const liked = nav.route.page === "collection" && nav.route.uri.startsWith("spotify:collection");

  useEffect(() => {
    if (!libraryOpen) return;
    const close = onPressAnywhere(e => {
      if (!anchor.current?.contains(e.target as Node)) onLibrary(false);
    });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onLibrary(false);
        anchor.current?.querySelector("button")?.focus();
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      close();
      window.removeEventListener("keydown", key);
    };
  }, [libraryOpen, onLibrary]);

  return (
    <nav className="music-nav" aria-label={t("Pages")}>
      <div className="tabs">
        <button aria-current={page === "home" && !libraryOpen ? "page" : undefined}
          onClick={() => nav.go({ page: "home" })}>{t("Home")}</button>
        <button aria-current={page === "search" && !libraryOpen ? "page" : undefined}
          onClick={onSearch} title={t("Search (Ctrl K)")}>{t("Search")}</button>
        <div ref={anchor}>
          <button aria-expanded={libraryOpen} aria-current={libraryOpen || page === "library" ? "page" : undefined}
            title={t("Expand Your Library (Ctrl B)")} onClick={() => onLibrary(!libraryOpen)}
            onDragEnter={e => { if (carriesSongs(e)) onLibrary(true); }}>
            {t("Library")}
          </button>
          {libraryOpen && <div className="library-pop"><Sidebar /></div>}
        </div>
      </div>
      <button className="round-btn" aria-label={t("Explore")} title={t("Explore")}
        aria-current={page === "explore" || page === "browse" ? "page" : undefined}
        onClick={() => nav.go({ page: "explore" })}><GridIcon size={16} /></button>
      <button className="round-btn" aria-label={t("Liked Songs")} title={t("Liked Songs")}
        aria-current={liked ? "page" : undefined} onClick={() => nav.open("spotify:collection:tracks")}>
        <HeartOutlineIcon size={16} />
      </button>
    </nav>
  );
}
