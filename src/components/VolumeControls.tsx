import { memo, useRef, useState } from "react";
import { t } from "../i18n";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { VolumeIcon } from "./icons";
import { Slider } from "./Slider";

/** How much one mouse wheel notch over the volume changes it. */
const VOLUME_STEP = 0.05;

/** The mouse wheel over a volume control: up raises it, down lowers it, VOLUME_STEP a notch. */
export function useVolumeWheel(p: { volume: number; setVolume: (v: number) => void }) {
  // The volume as last set here, so several wheel notches between renders add up.
  const volume = useRef(p.volume);
  volume.current = p.volume;
  return (e: React.WheelEvent) => {
    if (e.deltaY === 0) return;
    const next = Math.min(1, Math.max(0, volume.current - Math.sign(e.deltaY) * VOLUME_STEP));
    volume.current = next;
    p.setVolume(next);
  };
}

/** The volume as a percentage; click it to type one. Enter or leaving sets it, Escape cancels. */
export function VolumePercent({
  value,
  onCommit,
  onWheel,
}: {
  value: number;
  onCommit: (v: number) => void;
  onWheel: (e: React.WheelEvent) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = String(Math.round(value * 100));

  const commit = () => {
    if (text === null) return;
    // Without the % first: a lone "%" would be Number("") = 0 and mute.
    const typed = text.replace("%", "").replace(",", ".").trim();
    const n = Number(typed);
    setText(null);
    if (typed !== "" && Number.isFinite(n)) onCommit(Math.min(100, Math.max(0, n)) / 100);
  };

  return (
    <label className={`volume-pct ${text === null ? "" : "editing"}`} onWheel={text === null ? onWheel : undefined} title={t("Volume")}>
      <input
        value={text ?? shown}
        inputMode="numeric"
        maxLength={4}
        aria-label={t("Volume percent")}
        onFocus={(e) => {
          setText(shown);
          e.currentTarget.select();
        }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          // Keep keys here from reaching the app's shortcuts.
          e.stopPropagation();
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            const input = e.currentTarget;
            setText(null);
            // Cancelled: blur without committing, once the cleared text has rendered.
            setTimeout(() => input.blur());
          }
        }}
      />
      {/* While typing the box holds only the number, as in the Figma "volume % (editando)". */}
      {text === null && "%"}
    </label>
  );
}

/** Isolated mute button, slider and percent so volume changes re-render only these controls. */
export const VolumeCluster = memo(function VolumeCluster() {
  const volume = usePlayerSelect((p) => p.volume);
  const getPlayer = usePlayerNow();
  const [lastVolume, setLastVolume] = useState(0.5);
  const setVolume = (v: number) => getPlayer().setVolume(v);
  const onVolumeWheel = useVolumeWheel({ volume, setVolume });

  return (
    <>
      <button
        className="icon-btn"
        onWheel={onVolumeWheel}
        aria-label={volume === 0 ? t("Unmute") : t("Mute")}
        onClick={() => {
          if (volume > 0) {
            setLastVolume(volume);
            setVolume(0);
          } else setVolume(lastVolume || 0.5);
        }}
      >
        <VolumeIcon size={20} level={volume} />
      </button>
      <Slider value={volume} onCommit={setVolume} live className="volume" onWheel={onVolumeWheel} />
      <VolumePercent value={volume} onCommit={setVolume} onWheel={onVolumeWheel} />
    </>
  );
});
