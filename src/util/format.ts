import { locale, t } from "../i18n";

export function formatDuration(ms: number): string {
  if (!ms || ms < 0) return "0:00";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString(locale());
}

/** How long ago a date was, the way Spotify lists "Date added": "3 days ago", or the date past a month. */
export function formatAgo(iso: string | null): string {
  if (!iso) return "";
  const at = new Date(iso);
  const days = Math.floor((Date.now() - at.getTime()) / 86_400_000);
  if (Number.isNaN(days)) return "";
  if (days < 1) return t("Today");
  // "always", so a day ago reads "1 day ago" / "há 1 dia", not "yesterday".
  const ago = new Intl.RelativeTimeFormat(locale(), { numeric: "always" });
  if (days < 7) return ago.format(-days, "day");
  if (days < 30) return ago.format(-Math.floor(days / 7), "week");
  return at.toLocaleDateString(locale(), { month: "short", day: "numeric", year: "numeric" });
}

/** A list's length the way Spotify writes it: "2 h 41 min", "45 min". */
export function formatLength(ms: number): string {
  const { h, min } = lengthParts(ms);
  return h ? `${h} h ${min} min` : `${min} min`;
}

/** The hours and minutes formatLength writes, apart (a page's big number sets the units small). */
export function lengthParts(ms: number): { h: number; min: number } {
  const total = Math.round(ms / 60000);
  return { h: Math.floor(total / 60), min: total % 60 };
}
