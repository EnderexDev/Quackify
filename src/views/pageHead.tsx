// The pieces the headers of the collection pages share (album, playlist, Liked Songs, artist,
// podcast, episode, the song page), in the layout of the spec "Layout novo" (04/12/26): a count as a
// big thin number with a small label (kit.css .kit-stat), and a row of pills for tabs, filters and
// view modes (kit.css .kit-pill, the one picked white).
import type { MouseEvent, ReactNode } from "react";
import { MoreIcon } from "../components/icons";
import { t } from "../i18n";
import { lengthParts } from "../util/format";

/** The header card of a collection page: the cover, the kind, the big title (its secondary part in a
 *  .kit-dim span), the lines under it (`children`), the counts at the right, the actions under them
 *  (the main play first) and More options in the card's corner. */
export function PageHead({
  cover,
  kind,
  title,
  long = false,
  stats,
  actions,
  more,
  className = "",
  children,
}: {
  cover: ReactNode;
  kind: string;
  title: ReactNode;
  /** A long title is set smaller. */
  long?: boolean;
  stats?: ReactNode;
  actions?: ReactNode;
  more?: { label: string; onClick: (e: MouseEvent) => void };
  className?: string;
  children?: ReactNode;
}) {
  return (
    <header className={`kit-card page-head ${more ? "with-corner" : ""} ${className}`}>
      <div className="head-grid">
        {cover}
        <div className="head-text">
          <span className="hero-kind">{kind}</span>
          <h1 className={`kit-title head-title ${long ? "long" : ""}`}>{title}</h1>
          {children}
        </div>
        {stats && <div className="head-stats">{stats}</div>}
        {actions && <div className="head-actions">{actions}</div>}
      </div>
      {more && (
        <button className="kit-corner-btn head-more" aria-label={more.label} title={t("More options")} onClick={more.onClick}>
          <MoreIcon size={16} />
        </button>
      )}
    </header>
  );
}

/** A big thin number with its label above it; `unit` is set small after the number. */
export function Stat({ label, value, unit, className = "" }: { label: string; value: ReactNode; unit?: string; className?: string }) {
  return (
    <div className={`kit-stat ${className}`}>
      <span className="kit-stat-label">{label}</span>
      <span className="kit-stat-value">
        {value}
        {unit && <small>{unit}</small>}
      </span>
    </div>
  );
}

/** A length as a big number: "2 h 41 min" with the units small, as formatLength writes it. */
export function LengthStat({ label, ms }: { label: string; ms: number }) {
  const { h, min } = lengthParts(ms);
  return (
    <div className="kit-stat">
      <span className="kit-stat-label">{label}</span>
      <span className="kit-stat-value">
        {h > 0 && (
          <>
            {h}
            <small>h</small>{" "}
          </>
        )}
        {min}
        <small>min</small>
      </span>
    </div>
  );
}

/** One row of pills, one of them picked (white). A label can be an icon; then `title` names it. */
export function Pills<T extends string>({
  options,
  value,
  onChange,
  label,
  className = "",
}: {
  options: { id: T; label: ReactNode; title?: string }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div className={`page-pills ${className}`} role="tablist" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          role="tab"
          aria-selected={value === o.id}
          aria-label={o.title}
          title={o.title}
          className={`kit-pill ${value === o.id ? "on" : ""}`}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
