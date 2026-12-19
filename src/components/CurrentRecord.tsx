import { play } from "../api/spotify";
import { t } from "../i18n";
import { useNav } from "../state/nav";
import { usePlayerNow, usePlayerSelect } from "../state/player";
import { knownSaved } from "../state/saved";
import { toast } from "../state/toast";
import { useContextMenu } from "./ContextMenu";
import { Cover } from "./Cover";
import { LikeButton } from "./LikeButton";
import { useTrackInfo } from "./Queue";
import { MoreIcon, MusicIcon, PauseIcon, PlayIcon, QueueIcon } from "./icons";
import { trackMenu } from "./menus";

/** The sleeve and the next four items follow the active Spotify device, just like the player bar. */
export function CurrentRecord({ onQueue, children }: { onQueue: () => void; children: React.ReactNode }) {
  const nav = useNav();
  const current = usePlayerNow();
  const song = usePlayerSelect(p => p.track);
  const playing = usePlayerSelect(p => p.playing);
  const queue = usePlayerSelect(p => p.queue);
  const first = song ? queue.slice(0, 4) : [];
  const tracks = useTrackInfo(first);
  const menu = useContextMenu();
  if (!song) return <section className="record">{children}</section>;
  const episode = song.uri.startsWith("spotify:episode:");
  const open = () => episode ? nav.open(song.uri) : nav.go({ page: "song" });
  const more = (e: React.MouseEvent) => menu(e, trackMenu({ ...song, album: song.album.uri ? song.album : null }, knownSaved(song.uri), nav));
  const subtitle = [song.artists.map(a => a.name).join(", "), song.album.name].filter(Boolean).join(" · ");

  return (
    <section className="record">
      <RecordStage title={song.name} subtitle={subtitle} image={song.image}
        label={playing ? t("Now playing") : t("Continue listening")}
        action={playing ? t("Pause") : t("Continue")} playing={playing}
        onPlay={() => current().toggle()} onOpen={open} onMore={episode ? undefined : more}
        likedUri={song.uri.startsWith("spotify:track:") ? song.uri : undefined} />
      {first.some(q => tracks.has(q.uri)) && <>
        <div className="record-heading">
          <h2>{t("Up next")}</h2>
          <button onClick={onQueue}>{t("Queue")} <QueueIcon size={15} /></button>
        </div>
        <div className="record-next">
          {first.map((q, index) => {
            const next = tracks.get(q.uri);
            return next && (
              <button key={q.uid || index} onClick={() => play.skipTo(q.uri, q.uid).catch(toast)} title={next.name}>
                <Cover src={next.image} />
                <b>{next.name}</b>
                <span>{next.artists.map(a => a.name).join(", ")}</span>
              </button>
            );
          })}
        </div>
      </>}
    </section>
  );
}

type RecordProps = {
  title: string;
  subtitle: string;
  image: string | null;
  label: string;
  action: string;
  playing?: boolean;
  onPlay: () => void;
  onOpen: () => void;
  onMore?: (event: React.MouseEvent) => void;
  likedUri?: string;
};

/** One stage for the active track, a paused session or a Spotify recommendation. */
export function RecordStage({ title, subtitle, image, label, action, playing, onPlay, onOpen, onMore, likedUri }: RecordProps) {
  return (
    <div className="record-stage">
      <div className="record-copy">
        <div className="record-label"><MusicIcon size={15} /> {label}</div>
        <button className="record-title" title={title} onClick={onOpen}>{title}</button>
        <div className="record-sub" title={subtitle}>{subtitle}</div>
        <div className="record-actions">
          <button className="record-play" onClick={onPlay}>
            {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
            {action}
          </button>
          {likedUri && <LikeButton uri={likedUri} />}
          {onMore && <button aria-label={t("More options")} onClick={onMore}><MoreIcon size={18} /></button>}
        </div>
      </div>
      <button className="sleeve" aria-label={title} onClick={onOpen} onContextMenu={onMore}>
        <span className="vinyl" />
        <Cover src={image} />
      </button>
    </div>
  );
}
