// A profile page: yours (with your top artists and songs of the month) or anyone's, with their
// public playlists, the artists they played lately, and Follow.
import { useEffect, useState } from "react";
import { t } from "../i18n";
import { followUser, isFollowingUser, play, profile as loadProfile, topContent } from "../api/spotify";
import type { TopContent } from "../api/types";
import { Shelf } from "../components/Card";
import { useContextMenu } from "../components/ContextMenu";
import { copy, webLink } from "../components/menus";
import { MoreIcon } from "../components/icons";
import { TrackList } from "../components/TrackList";
import { toast } from "../state/toast";
import { formatCount } from "../util/format";
import { useAsync } from "../util/useAsync";
import { Failed, Loading } from "./common";

/** `uri`: a spotify:user: URI, or "me". */
export function ProfileView({ uri }: { uri: string }) {
  const username = uri === "me" ? null : uri.split(":")[2] ?? null;
  const { data: p, error, loading, retry } = useAsync(() => loadProfile(username), uri);
  const [top, setTop] = useState<TopContent | null>(null);
  const [following, setFollowing] = useState<boolean | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [allTracks, setAllTracks] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState<string | null>(null);
  const openMenu = useContextMenu();

  useEffect(() => {
    if (!p) return;
    let alive = true;
    if (p.isMe) topContent().then((d) => alive && setTop(d), () => alive && setTop(null));
    else isFollowingUser(p.uri).then((f) => alive && setFollowing(f), () => {});
    return () => {
      alive = false;
    };
  }, [p]);

  if (error) return <Failed error={error} onRetry={retry} />;
  if (loading || !p) return <Loading />;

  const toggleFollow = async () => {
    if (following === undefined) return;
    setBusy(true);
    try {
      await followUser(p.username, !following);
      setFollowing(!following);
    } catch (e) {
      toast(e);
    } finally {
      setBusy(false);
    }
  };

  // The counts as big thin numbers with a small label (public playlists only when there are some).
  const stats = [
    ...(p.playlistCount > 0 ? [{ label: t("Public playlists"), value: p.playlistCount }] : []),
    { label: t("Followers"), value: p.followers },
    { label: t("Following"), value: p.following },
  ];

  const copyLink = () => copy(webLink(p.uri));
  const shownTracks = top ? (allTracks ? top.tracks : top.tracks.slice(0, 5)) : [];

  return (
    <div className="page profile">
      {/* The profile in a floating card: the photo, the name as the big title, the counts, Follow
          (or Copy profile link on yours), and the menu in the card's corner button. */}
      <header className="profile-hero kit-card">
        {p.image && avatarFailed !== p.image ? (
          <img className="profile-avatar" src={p.image} alt="" decoding="async" onError={() => setAvatarFailed(p.image)} />
        ) : (
          <span className="profile-avatar">{p.name.slice(0, 1).toUpperCase()}</span>
        )}
        <div className="profile-text">
          <span className="hero-kind">{t("Profile")}</span>
          <h1 className="kit-title view-title profile-name">{p.name}</h1>
          <div className="view-stats profile-stats">
            {stats.map((s) => (
              <div key={s.label} className="kit-stat">
                <span className="kit-stat-label">{s.label}</span>
                <span className="kit-stat-value">{formatCount(s.value)}</span>
              </div>
            ))}
          </div>
          <div className="profile-actions">
            {p.isMe ? (
              <button className="pill-button" onClick={copyLink}>
                {t("Copy profile link")}
              </button>
            ) : (
              <button className={`save-btn ${following ? "on" : ""}`} disabled={following === undefined || busy} onClick={toggleFollow}>
                {following ? t("Following") : t("Follow")}
              </button>
            )}
          </div>
        </div>
        <button
          className="kit-corner-btn"
          aria-label={t("More options for {name}", { name: p.name })}
          title={t("More options")}
          onClick={(e) => openMenu(e, [{ label: t("Copy profile link"), onClick: copyLink }])}
        >
          <MoreIcon size={16} />
        </button>
      </header>
      {top && top.artists.length > 0 && <Shelf title={t("Top artists this month")} note={t("only you see this")} cards={top.artists} />}
      {top && top.tracks.length > 0 && (
        <section className="shelf">
          <div className="shelf-head">
            <h2>
              {t("Top tracks this month")}
              <span className="shelf-note">{t("only you see this")}</span>
            </h2>
          </div>
          <TrackList
            tracks={shownTracks}
            contextUri={null}
            showHeader={false}
            onPlay={(i) => play.tracks(top.tracks.map((t) => t.uri), i).catch(toast)}
          />
          {top.tracks.length > 5 && (
            <button className="link see-more" onClick={() => setAllTracks(!allTracks)}>
              {allTracks ? t("Show less") : t("See more")}
            </button>
          )}
        </section>
      )}
      <Shelf title={t("Public playlists")} cards={p.playlists} />
      <Shelf title={p.isMe ? t("Recently played artists") : t("Artists they played lately")} cards={p.recentArtists} />
      {p.playlists.length === 0 && p.recentArtists.length === 0 && !top && <p className="muted profile-none kit-card">{t("Nothing public here yet.")}</p>}
    </div>
  );
}
