import type { ReactNode } from "react";
import { t } from "../i18n";
import { useNav } from "../state/nav";
import { GridIcon, HeartOutlineIcon, HomeIcon, SearchIcon, SettingsIcon } from "./icons";
import { RailLibrary } from "./Sidebar";

const LIKED_URI = "spotify:collection:tracks";

/** One icon of the rail: its name in the tooltip and for a screen reader, white while its page is open. */
function Item({ label, on, onClick, children }: { label: string; on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className={`kit-rail-item rail-item ${on ? "on" : ""}`} aria-label={label} title={label} aria-current={on ? "page" : undefined} onClick={onClick}>
      {children}
    </button>
  );
}

/**
 * The column of icons on the left, from the title bar to the bottom of the window: Home, Search
 * (the palette), Explore and Liked Songs, Settings at the bottom. With Your Library collapsed
 * (Ctrl B, or a window below 1100px) its icons come in under a line: one column of icons.
 */
export function Rail({ collapsed, onSearch, onExpand }: { collapsed: boolean; onSearch: () => void; onExpand: () => void }) {
  const nav = useNav();
  const route = nav.route;
  return (
    <nav className="rail kit-rail kit-panel" aria-label={t("Pages")}>
      <Item label={t("Home")} on={route.page === "home"} onClick={() => nav.go({ page: "home" })}>
        <HomeIcon size={19} />
      </Item>
      <Item label={t("Search")} on={route.page === "search"} onClick={onSearch}>
        <SearchIcon size={19} />
      </Item>
      <Item label={t("Explore")} on={route.page === "explore" || route.page === "browse"} onClick={() => nav.go({ page: "explore" })}>
        <GridIcon size={19} />
      </Item>
      <Item label={t("Liked Songs")} on={route.page === "collection" && route.uri.startsWith("spotify:collection")} onClick={() => nav.open(LIKED_URI)}>
        <HeartOutlineIcon size={19} />
      </Item>
      {collapsed ? (
        <>
          <span className="kit-rail-sep" />
          <RailLibrary onExpand={onExpand} />
        </>
      ) : (
        <span className="kit-rail-fill" />
      )}
      <Item label={t("Settings")} on={route.page === "settings"} onClick={() => nav.go({ page: "settings" })}>
        <SettingsIcon size={19} />
      </Item>
    </nav>
  );
}
