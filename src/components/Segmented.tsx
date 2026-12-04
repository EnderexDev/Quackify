import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** A row of choices with a glass pill that slides to the one picked (the queue, Settings, a page's views):
 * the kit's segmented control (.kit-seg) with its sliding pill.
 * A label can be an icon; then `title` names it. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className = "",
  label,
}: {
  options: { id: T; label: ReactNode; title?: string }[];
  /** null when none of them is the page open: the pill hides. */
  value: T | null;
  onChange: (id: T) => void;
  className?: string;
  label?: string;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ x: number; w: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const el = row.current?.querySelector<HTMLElement>(".seg-btn.on");
      setPill(el ? { x: el.offsetLeft, w: el.offsetWidth } : null);
    };
    measure();
    // The labels change width when the font loads or the window shrinks.
    const ro = new ResizeObserver(measure);
    if (row.current) ro.observe(row.current);
    return () => ro.disconnect();
  }, [value, options.length]);

  return (
    <div ref={row} className={`segmented kit-seg ${className}`} role="tablist" aria-label={label}>
      {pill && <span className="seg-pill kit-seg-pill" style={{ transform: `translateX(${pill.x}px)`, width: pill.w }} />}
      {options.map((o) => (
        <button
          key={o.id}
          role="tab"
          aria-selected={value === o.id}
          aria-label={o.title}
          title={o.title}
          className={`seg-btn kit-seg-btn ${value === o.id ? "on" : ""}`}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
