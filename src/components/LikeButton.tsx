import { memo, useState } from "react";
import { t } from "../i18n";
import { useSaved } from "../state/saved";
import { HeartIcon, HeartOutlineIcon } from "./icons";

/** Presentational heart when the caller already reads `useSaved`, avoiding duplicate store subscriptions. */
export const LikeButtonView = memo(function LikeButtonView({
  saved,
  onToggle,
  size = 18,
  className = "",
}: {
  saved: boolean | undefined;
  onToggle: () => void;
  size?: number;
  className?: string;
}) {
  // Bumped on each like: a new key replays the pop and the sparks. The two keys differ: siblings
  // with the same key leave the old heart in the DOM on each unlike (one more heart every time).
  const [burst, setBurst] = useState(0);
  return (
    <button
      className={`like-btn ${saved ? "on" : ""} ${burst && saved ? "pop" : ""} ${className}`}
      aria-label={saved ? t("Remove from Liked Songs") : t("Save to Liked Songs")}
      title={saved ? t("Remove from Liked Songs") : t("Save to Liked Songs")}
      disabled={saved === undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (!saved) setBurst((n) => n + 1);
        onToggle();
      }}
    >
      {saved ? <HeartIcon key={`heart-${burst}`} size={size} /> : <HeartOutlineIcon size={size} />}
      {burst > 0 && saved && (
        <span className="like-burst" key={`sparks-${burst}`} aria-hidden>
          {Array.from({ length: 6 }, (_, i) => (
            <i key={i} />
          ))}
        </span>
      )}
    </button>
  );
});

/** The heart: saves a song to Liked Songs (or an album, playlist or artist to the library).
 * Liking makes it pop and throw six sparks (motion.css). */
export const LikeButton = memo(function LikeButton({ uri, size = 18, className = "" }: { uri: string; size?: number; className?: string }) {
  const [saved, toggle] = useSaved(uri);
  return <LikeButtonView saved={saved} onToggle={toggle} size={size} className={className} />;
});

/** "Save" / "Saved" for albums and playlists, "Follow" / "Following" for artists. */
export function SaveButton({ uri, kind }: { uri: string; kind: "album" | "playlist" | "artist" | "show" }) {
  const [saved, toggle] = useSaved(uri);
  const follows = kind === "artist" || kind === "show";
  const label = follows ? (saved ? t("Following") : t("Follow")) : saved ? t("Saved") : t("Save");
  // Albums and playlists save with a heart, white (the accent stays for liked songs).
  if (!follows) {
    const name = saved ? t("Remove from Your Library") : t("Save to Your Library");
    return (
      <button className={`icon-btn big save-heart ${saved ? "on" : ""}`} disabled={saved === undefined} onClick={toggle} aria-label={name} title={name}>
        {saved ? <HeartIcon size={24} /> : <HeartOutlineIcon size={24} />}
      </button>
    );
  }
  return (
    <button className={`save-btn ${saved ? "on" : ""}`} disabled={saved === undefined} onClick={toggle}>
      {label}
    </button>
  );
}
