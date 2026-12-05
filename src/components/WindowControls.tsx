// The window's own title bar pieces, for a Tauri 2 window with decorations off: the three window
// buttons, the strip that holds them on a screen without a top bar, the resize edge at the top, and
// the layer that keeps the buttons and the drag area usable while a full-window overlay is open.
// Written to be copied as is into the other Quack apps, with kit.css; its labels go through t().
import { useEffect, useState, useSyncExternalStore, type MouseEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { t } from "../i18n";

// The window, read on first use, never at import: importing this module has no side effect, so an
// app that tests its UI in a browser with Tauri mocked inside the page (@tauri-apps/api/mocks) can
// import it before the mocks exist.
let current: ReturnType<typeof getCurrentWindow> | null = null;
const win = () => (current ??= getCurrentWindow());

// ---- A press anywhere, the title bar included, for a popup that closes on a click outside ----

type Press = WindowEventMap["mousedown"];

/**
 * Calls `handler` on every mousedown in the window, a press on the title bar included; returns the
 * remover. Tauri's drag script listens on document in the bubble phase and, over a drag region
 * (bare or "deep"), calls preventDefault and stopImmediatePropagation, so a bubble listener on
 * window (or on document, added after Tauri's) never hears a press on the bar. The handler still
 * runs in the bubble phase, so a press a popup's own stopPropagation keeps (a menu opened from it)
 * stays kept; a press the bubble phase never got and whose default was prevented (Tauri's drag)
 * reaches it once the event is over, through a capture listener.
 */
export function onPressAnywhere(handler: (e: Press) => void): () => void {
  let heard: Press | null = null;
  const timers = new Set<number>();
  const bubble = (e: Press) => {
    heard = e;
    handler(e);
  };
  const capture = (e: Press) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      if (heard !== e && e.defaultPrevented) handler(e);
    }, 0);
    timers.add(id);
  };
  window.addEventListener("mousedown", bubble);
  window.addEventListener("mousedown", capture, true);
  return () => {
    window.removeEventListener("mousedown", bubble);
    window.removeEventListener("mousedown", capture, true);
    timers.forEach((id) => window.clearTimeout(id));
  };
}

// ---- The window's state: one store and one Resized listener for every piece that shows it ----

type WindowState = { max: boolean; full: boolean };
let windowState: WindowState = { max: false, full: false };
const stateListeners = new Set<() => void>();
let resized: Promise<() => void> | null = null;
let reads = 0;

function readWindowState() {
  const mine = ++reads;
  Promise.all([win().isMaximized(), win().isFullscreen()]).then(
    ([max, full]) => {
      // Only the newest read counts: an older one landing late would show a state already gone.
      if (mine !== reads || (max === windowState.max && full === windowState.full)) return;
      windowState = { max, full };
      stateListeners.forEach((f) => f());
    },
    () => {},
  );
}

function subscribeWindowState(f: () => void) {
  stateListeners.add(f);
  if (!resized) {
    resized = win().onResized(readWindowState);
    readWindowState();
  }
  return () => {
    stateListeners.delete(f);
    if (stateListeners.size === 0 && resized) {
      const off = resized;
      resized = null;
      off.then((stop) => stop());
    }
  };
}

/** Whether the window is maximised or fullscreen, kept up to date as it is resized. */
const useWindowState = () => useSyncExternalStore(subscribeWindowState, () => windowState);

// ---- Full-window overlays (a dialog, a command palette): they cover the bar, so WindowLayer
// draws the buttons and the drag area above them while one is open ----

let modals = 0;
const modalListeners = new Set<() => void>();
const notifyModals = () => modalListeners.forEach((f) => f());

/**
 * Called by every overlay that covers the whole window (its backdrop), while it is open: the
 * window's buttons and drag area stay usable above it, as Windows' own frame was.
 */
export function useWindowModal(open = true) {
  useEffect(() => {
    if (!open) return;
    modals++;
    notifyModals();
    return () => {
      modals--;
      notifyModals();
    };
  }, [open]);
}

const useModalOpen = () =>
  useSyncExternalStore(
    (f) => {
      modalListeners.add(f);
      return () => modalListeners.delete(f);
    },
    () => modals > 0,
  );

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
      <button className="kit-icon-btn" onClick={() => win().minimize()} aria-label={t("Minimize")} title={t("Minimize")}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <path d="M2 6h8" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      <button
        className="kit-icon-btn"
        onClick={() => win().toggleMaximize()}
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
      <button className="kit-icon-btn close" onClick={() => win().close()} aria-label={t("Close")} title={t("Close")}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
    </div>
  );
}

/**
 * The top of a screen with no top bar (the splash, the login): a place to drag from, and the
 * buttons. Fixed to the window's top, so put it last in the screen: the screen's own controls come
 * first when tabbing.
 */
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
    win().startResizeDragging(direction).catch(() => {});
  };
  return (
    <>
      <div className="window-edge top" onMouseDown={grab("North")} aria-hidden />
      <div className="window-edge top-left" onMouseDown={grab("NorthWest")} aria-hidden />
      <div className="window-edge top-right" onMouseDown={grab("NorthEast")} aria-hidden />
    </>
  );
}

type Place = { bar: DOMRect; controls: DOMRect };

/**
 * Once per window (main.tsx), next to WindowEdges. While an overlay registered with useWindowModal
 * is open, it lays a drag area over the bar that holds the window buttons and a second set of
 * buttons exactly over the first, above every overlay. The bar is the outermost run of
 * data-tauri-drag-region elements around the screen's .window-controls.
 */
export function WindowLayer() {
  const open = useModalOpen();
  const [place, setPlace] = useState<Place | null>(null);
  useEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const measure = () => {
      const controls = [...document.querySelectorAll<HTMLElement>(".window-controls")].find((el) => !el.closest(".window-layer"));
      if (!controls) return setPlace(null);
      let bar: HTMLElement = controls;
      for (let el = controls.parentElement; el?.hasAttribute("data-tauri-drag-region"); el = el.parentElement) bar = el;
      setPlace({ bar: bar.getBoundingClientRect(), controls: controls.getBoundingClientRect() });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);
  if (!open || !place) return null;
  const { bar, controls } = place;
  return (
    <div className="window-layer">
      <div
        className="window-layer-drag"
        data-tauri-drag-region
        style={{ left: bar.left, top: bar.top, width: bar.width, height: bar.height }}
      />
      <div className="window-layer-controls" style={{ left: controls.left, top: controls.top }}>
        <WindowControls />
      </div>
    </div>
  );
}
