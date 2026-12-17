// Reduce animations: System (follows Windows' "Animation effects") or On. Kept on this
// computer like the theme and put on <html> as the "reduce-motion" class before the first
// render; with it nothing loops and every transition becomes a short fade (motion.css).
import { useSyncExternalStore } from "react";

export type Motion = "system" | "on";

const KEY = "reduceMotion";
const query = window.matchMedia("(prefers-reduced-motion: reduce)");
const listeners = new Set<() => void>();

function read(): Motion {
  try {
    return localStorage.getItem(KEY) === "on" ? "on" : "system";
  } catch {
    return "system";
  }
}

let choice: Motion = read();

/** Whether animations are reduced now, by the choice here or by Windows. */
export const reducedMotion = () => choice === "on" || query.matches;

function apply() {
  document.documentElement.classList.toggle("reduce-motion", reducedMotion());
  listeners.forEach((f) => f());
}

apply();
query.addEventListener("change", apply);
window.addEventListener("storage", (e) => {
  if (e.key !== KEY && e.key !== null) return;
  const next = read();
  if (next === choice) return;
  choice = next;
  apply();
});

export function setMotion(m: Motion) {
  choice = m;
  try {
    if (m === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, m);
  } catch {
    // Storage full or unavailable.
  }
  apply();
}

/** The choice (System or On). */
export const useMotion = () =>
  useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => choice,
  );

/** Whether animations are reduced now, kept up to date. */
export const useReducedMotion = () =>
  useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    reducedMotion,
  );

// The loops that only decorate (the cover breathing, the equalizers) rest while the window is
// out of focus or hidden, like the aura: each one running made the window compose every frame
// at the screen's rate, about a third of a core at 165 Hz (23/10/26). "window-away" on <html>.
function away() {
  document.documentElement.classList.toggle("window-away", document.hidden || !document.hasFocus());
}
away();
window.addEventListener("focus", away);
window.addEventListener("blur", away);
document.addEventListener("visibilitychange", away);
