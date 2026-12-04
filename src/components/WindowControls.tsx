// The window's own title bar pieces, for a Tauri 2 window with decorations off: the three window
// buttons, the strip that holds them on a screen without a top bar, and the resize edge at the top.
// Written to be copied as is into the other Quack apps, with kit.css; its labels go through t().
import { useEffect, useState, type MouseEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { t } from "../i18n";

const win = getCurrentWindow();

/** Whether the window is maximised or fullscreen, kept up to date as it is resized. */
function useWindowState(): { max: boolean; full: boolean } {
  const [state, setState] = useState({ max: false, full: false });
  useEffect(() => {
    let alive = true;
    const read = () =>
      Promise.all([win.isMaximized(), win.isFullscreen()]).then(
        ([max, full]) => alive && setState((s) => (s.max === max && s.full === full ? s : { max, full })),
        () => {},
      );
    read();
    const off = win.onResized(read);
    return () => {
      alive = false;
      off.then((f) => f());
    };
  }, []);
  return state;
}

/**
 * Minimise, maximise (restore when maximised) and close, in place of Windows' own: the window has
 * no frame (decorations off in tauri.conf.json). Close asks the window to close, so it does what
 * the frame's close did (on_window_event decides).
 */
export function WindowControls() {
  const { max } = useWindowState();
  return (
    // The gaps between the buttons drag the window, as on Windows' own title bar; the buttons don't.
    <div className="window-controls" data-tauri-drag-region>
      <button className="kit-icon-btn" onClick={() => win.minimize()} aria-label={t("Minimize")} title={t("Minimize")}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <path d="M2 6h8" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      <button
        className="kit-icon-btn"
        onClick={() => win.toggleMaximize()}
        aria-label={max ? t("Restore") : t("Maximize")}
        title={max ? t("Restore") : t("Maximize")}
      >
        {max ? (
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.2">
            <rect x="1.8" y="3.8" width="6.4" height="6.4" rx="1.8" />
            <path d="M4 1.8h4.2a1.8 1.8 0 0 1 1.8 1.8V8" />
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
            <rect x="2" y="2" width="8" height="8" rx="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        )}
      </button>
      <button className="kit-icon-btn close" onClick={() => win.close()} aria-label={t("Close")} title={t("Close")}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
    </div>
  );
}

/** The top of a screen with no top bar (the splash, the login): a place to drag from, and the buttons. */
export function WindowStrip() {
  return (
    <div className="window-strip" data-tauri-drag-region>
      <WindowControls />
    </div>
  );
}

/**
 * Resizing from the top edge and its two corners, once per window (main.tsx). Windows resizes a
 * frameless Tauri window from the invisible margin around it (left, right, bottom), but the top has
 * no margin: Tauri lays a native strip there only when the page is the window's sole webview, which
 * it is not with Cargo feature "unstable" (a window that can hold several webviews). Where Tauri's
 * strip exists it covers this one, which then never gets a click. Gone while maximised or fullscreen.
 */
export function WindowEdges() {
  const { max, full } = useWindowState();
  if (max || full) return null;
  const grab = (direction: "North" | "NorthWest" | "NorthEast") => (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    win.startResizeDragging(direction).catch(() => {});
  };
  return (
    <>
      <div className="window-edge top" onMouseDown={grab("North")} aria-hidden />
      <div className="window-edge top-left" onMouseDown={grab("NorthWest")} aria-hidden />
      <div className="window-edge top-right" onMouseDown={grab("NorthEast")} aria-hidden />
    </>
  );
}
