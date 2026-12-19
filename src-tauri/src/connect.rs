// Spotify Connect, the part librespot's Spirc does not cover: the account's device list, what
// the active device is playing, remote control of another device, and transfers between them.
//
// The source of truth is the account's cluster (`GET /connect-state/v1/cluster`). The dealer
// pushes a message whenever it changes; each push, and each local player event, schedules one
// debounced re-read, so there is a single parser for the whole state.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use http::{header, HeaderMap, HeaderValue, Method};
use librespot_connect::{LoadContextOptions, LoadRequest, LoadRequestOptions, Options, PlayingTrack, Spirc};
use librespot_playback::{mixer::Mixer, player::Player};
use librespot_core::{dealer::protocol::Message, session::Session, spotify_uri::SpotifyUri, error::ErrorKind};
use librespot_metadata::{Episode, Metadata, Track};
use librespot_protocol::connect::ClusterUpdate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

const REFRESH_DEBOUNCE: Duration = Duration::from_millis(250);
// Sample the decoder at the cluster refresh cadence, without triggering any network reads.
pub const POSITION_INTERVAL: Duration = REFRESH_DEBOUNCE;
// The device registers itself shortly after start, and the server does not tell the device
// about its own registration: read the cluster again after this long.
const SETTLE_REREAD: Duration = Duration::from_secs(3);
// Nor about a change it publishes itself: a command sent to this device is read again after
// this long, in case the read right after it came before the player had published the change.
const OWN_COMMAND_REREAD: Duration = Duration::from_secs(1);
/// The cluster can still show the song before for a while after this device's player moved on
/// (seen: a gapless change whose cluster read came back with the old song, and no push after).
/// For this long after a local change, a cluster with another song is old and read again.
const CLUSTER_LAG_MAX: Duration = Duration::from_secs(10);
const LAGGING_REREAD: Duration = Duration::from_millis(750);
/// How long a queue edit waits, at most, for Spotify to show it (tries x step).
const QUEUE_SETTLE_TRIES: u32 = 12;
const QUEUE_SETTLE_STEP: Duration = Duration::from_millis(250);
/// How this device shows up in the other Spotify apps.

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Repeat {
    #[default]
    Off,
    All,
    One,
}

/// The shuffle and repeat a new context starts with.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
pub struct Modes {
    pub shuffle: bool,
    pub repeat: Repeat,
}

impl Modes {
    fn load_options(self) -> LoadContextOptions {
        LoadContextOptions::Options(Options {
            shuffle: self.shuffle,
            repeat: self.repeat != Repeat::Off,
            repeat_track: self.repeat == Repeat::One,
        })
    }

    /// The same, as a remote device reads it in a play command.
    fn overrides(self) -> Value {
        json!({
            "shuffling_context": self.shuffle,
            "repeating_context": self.repeat != Repeat::Off,
            "repeating_track": self.repeat == Repeat::One,
        })
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Device {
    id: String,
    name: String,
    /// COMPUTER, SMARTPHONE, SPEAKER, TV... as Spotify names them.
    kind: String,
    /// 0..1
    volume: f64,
    is_active: bool,
    is_local: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Playback {
    track_uri: String,
    context_uri: Option<String>,
    /// Position of the track inside its context (for highlighting the right row).
    index: Option<u32>,
    is_playing: bool,
    /// Where the track was when the cluster was read; the UI extrapolates from there.
    position_ms: u64,
    duration_ms: u64,
    shuffle: bool,
    repeat: Repeat,
    /// What plays next: added to the queue first, then the rest of the context.
    next_tracks: Vec<QueuedTrack>,
    /// What played before in this playback, the latest first.
    prev_tracks: Vec<QueuedTrack>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct QueuedTrack {
    uri: String,
    /// Tells two copies of the same song apart when skipping to one.
    uid: String,
    /// "queue" for a track the user added, "context" or "autoplay" for the rest.
    provider: String,
}

const NOTHING_TO_RESUME: &str = "Nothing to pick up here: choose a song to play";

/// How many upcoming tracks the queue view gets.
const QUEUE_LIMIT: usize = 50;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct ConnectView {
    local_device_id: String,
    active_device_id: Option<String>,
    devices: Vec<Device>,
    playback: Option<Playback>,
    // While recovering, is_playing is the user's intent. The clock stays frozen.
    recovery: Option<Recovery>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Recovery {
    Offline,
    Checking,
    Loading,
}

struct AudioPosition {
    uri: String,
    ms: u64,
    at: Instant,
}

impl ConnectView {
    fn local(&self) -> bool {
        self.active_device_id.as_ref() == Some(&self.local_device_id)
    }

    fn advance(&mut self, elapsed: Duration) {
        if self.recovery.is_none() && let Some(p) = self.playback.as_mut().filter(|p| p.is_playing) {
            p.position_ms = p.position_ms.saturating_add(elapsed.as_millis() as u64);
            if p.duration_ms > 0 {
                p.position_ms = p.position_ms.min(p.duration_ms);
            }
        }
    }

    // Only the local decoder knows how much audio actually played. A slow cluster
    // response can be seconds behind it, even when it names the right song.
    fn sync_audio(&mut self, audio: Option<&AudioPosition>, now: Instant) {
        if self.local() && let Some(p) = &mut self.playback
            && let Some(audio) = audio.filter(|a| a.uri == p.track_uri)
        {
            p.position_ms = audio.ms;
            self.advance(now.saturating_duration_since(audio.at).min(POSITION_INTERVAL));
        }
    }

    fn interrupt(&mut self, elapsed: Duration, audio: Option<&AudioPosition>) {
        if self.local() && self.playback.as_ref().is_some_and(|p| p.is_playing || self.recovery.is_some()) {
            self.advance(elapsed);
            self.recovery = Some(Recovery::Offline);
            // No extrapolation across a stall, including the time spent detecting it.
            self.sync_audio(audio, Instant::now());
        }
    }

    fn recovery_for(&self, cluster: &Self) -> Option<Recovery> {
        // A different device took over. The new session must leave it alone.
        if cluster.active_device_id.is_some() && !cluster.local() { None } else { self.recovery }
    }

    fn set_recovery_intent(&mut self, playing: bool) -> bool {
        if matches!(self.recovery, Some(Recovery::Offline | Recovery::Checking))
            && let Some(p) = &mut self.playback
        {
            p.is_playing = playing;
            return true;
        }
        false
    }
}

#[derive(Serialize, Clone)]
pub struct Named {
    uri: String,
    name: String,
}

#[derive(Serialize, Clone)]
pub struct NowPlaying {
    uri: String,
    name: String,
    artists: Vec<Named>,
    album: Named,
    image: Option<String>,
    duration_ms: u32,
}

/// Maximum cached track metadata entries kept in memory.
const TRACK_CACHE_MAX: usize = 2000;

fn lock<T>(m: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn valid_device_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub struct Hub {
    app: AppHandle,
    session: Session,
    spirc: Arc<Spirc>,
    player: std::sync::Weak<Player>,
    mixer: Arc<dyn Mixer>,
    // View and the moment it was captured, under one lock so snapshots never mix timestamps.
    view: StdMutex<(ConnectView, Instant)>,
    now_playing: StdMutex<Option<NowPlaying>>,
    // The track whose metadata was last asked for: an older answer arriving late is dropped.
    wanted_track: StdMutex<Option<String>>,
    refresh_pending: AtomicBool,
    // This app's player stopped (the last song ended with nothing after it). librespot 0.8 then
    // leaves the playback it publishes as playing at 0:00, so the view says paused instead, and
    // play starts the song again (librespot ignores play while stopped).
    local_stopped: AtomicBool,
    // The song this app's player last loaded, and when: while it plays here it is the truth,
    // and a cluster that still shows another one is behind.
    local_track: StdMutex<Option<(String, Instant)>>,
    audio_position: StdMutex<Option<AudioPosition>>,
    retired: AtomicBool,
    // One cluster read at a time, in order, so an older answer never overwrites a newer one.
    refreshing: tokio::sync::Mutex<()>,
    // Queue edits one at a time, each on the queue the previous one left. It holds the songs
    // added since the last edit, each with how many times it was queued before, until an edit
    // has seen them land.
    editing_queue: tokio::sync::Mutex<Vec<(String, usize)>>,
    // Track metadata already fetched, for the queue and lists that only carry URIs.
    track_cache: StdMutex<std::collections::HashMap<String, NowPlaying>>,
    // The last playback the cluster showed, and when. While no device is active (the connection
    // dropped and came back, or Spotify let a paused device go), librespot ignores every command
    // but a load: play, skip and seek start this again on this device instead.
    last_playback: StdMutex<Option<(Playback, Instant)>>,
}

/// Before this far into a song, previous goes to the song before; after it, to the start.
const PREVIOUS_RESTARTS_AFTER_MS: u64 = 3000;

enum Target {
    Local,
    Remote(String),
}

impl Hub {
    pub fn start(app: AppHandle, session: Session, spirc: Arc<Spirc>, mixer: Arc<dyn Mixer>, player: &Arc<Player>) -> Arc<Self> {
        let hub = Arc::new(Self {
            app,
            view: StdMutex::new((
                ConnectView {
                    local_device_id: session.device_id().to_string(),
                    ..Default::default()
                },
                Instant::now(),
            )),
            session,
            spirc,
            player: Arc::downgrade(player),
            mixer,
            now_playing: StdMutex::new(None),
            wanted_track: StdMutex::new(None),
            refresh_pending: AtomicBool::new(false),
            local_stopped: AtomicBool::new(false),
            local_track: StdMutex::new(None),
            audio_position: StdMutex::new(None),
            retired: AtomicBool::new(false),
            refreshing: tokio::sync::Mutex::new(()),
            editing_queue: tokio::sync::Mutex::new(Vec::new()),
            track_cache: StdMutex::new(Default::default()),
            last_playback: StdMutex::new(None),
        });
        match hub
            .session
            .dealer()
            .listen_for("hm://connect-state/v1/cluster", Message::from_raw::<ClusterUpdate>)
        {
            Ok(mut updates) => {
                let weak = Arc::downgrade(&hub);
                tauri::async_runtime::spawn(async move {
                    while updates.next().await.is_some() {
                        let Some(hub) = weak.upgrade() else { break };
                        hub.schedule_refresh();
                    }
                });
            }
            Err(e) => log::warn!("connect: cluster subscription failed: {e}"),
        }
        hub.schedule_refresh();
        let later = hub.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SETTLE_REREAD).await;
            later.schedule_refresh();
        });
        hub
    }

    /// The last view read, with a playing position moved forward to now.
    pub fn view(&self) -> ConnectView {
        let (mut view, read_at) = {
            let guard = lock(&self.view);
            (guard.0.clone(), guard.1)
        };
        view.advance(read_at.elapsed());
        view
    }

    /// The context the cluster says `track_uri` plays from, while that is the track playing.
    pub fn context_of(&self, track_uri: &str) -> Option<String> {
        let guard = lock(&self.view);
        guard.0.playback.as_ref().filter(|p| p.track_uri == track_uri).and_then(|p| p.context_uri.clone())
    }

    pub fn now_playing(&self) -> Option<NowPlaying> {
        lock(&self.now_playing).clone()
    }

    /// Re-reads the cluster soon; a burst of triggers costs one read. A trigger that lands while
    /// a read is in flight schedules one more read, which waits for the first to finish.
    pub fn schedule_refresh(self: &Arc<Self>) {
        if self.retired() || self.refresh_pending.swap(true, Ordering::SeqCst) {
            return;
        }
        let hub = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(REFRESH_DEBOUNCE).await;
            let _turn = hub.refreshing.lock().await;
            hub.refresh_pending.store(false, Ordering::SeqCst);
            if let Err(e) = hub.refresh().await {
                log::warn!("connect: cluster read failed: {e}");
                if lock(&hub.view).0.recovery == Some(Recovery::Checking) {
                    tokio::time::sleep(SETTLE_REREAD).await;
                    hub.schedule_refresh();
                }
            }
        });
    }

    async fn refresh(self: &Arc<Self>) -> Result<(), String> {
        let bytes = self
            .session
            .spclient()
            .request(&Method::GET, "/connect-state/v1/cluster", None, None)
            .await
            .map_err(|e| e.to_string())?;
        let cluster: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let mut view = parse_cluster(&cluster, self.session.device_id());
        if self.cluster_behind(&view) {
            // Keep what is shown (the player's events already moved the clock) and look again.
            let hub = self.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(LAGGING_REREAD).await;
                hub.schedule_refresh();
            });
            return Ok(());
        }
        if self.local_stopped.load(Ordering::SeqCst)
            && view.active_device_id.as_deref() == Some(view.local_device_id.as_str())
            && let Some(p) = view.playback.as_mut()
        {
            p.is_playing = false;
            p.position_ms = 0;
        }
        // This device's volume is its mixer's: the cluster's copy can lag behind a change.
        let local_volume = f64::from(self.mixer.volume()) / f64::from(u16::MAX);
        for d in view.devices.iter_mut().filter(|d| d.is_local) {
            d.volume = local_volume;
        }
        // This device can always take the music, even before the cluster lists it.
        if !view.devices.iter().any(|d| d.is_local) {
            view.devices.insert(0, Device {
                id: view.local_device_id.clone(),
                name: crate::settings::current(&self.app).device_name(),
                kind: "COMPUTER".to_string(),
                volume: local_volume,
                is_active: false,
                is_local: true,
            });
        }

        let changed = {
            let mut current = lock(&self.view);
            if self.retired() {
                return Ok(());
            }
            // A local device with our id can still be the old session. Use the
            // cluster to detect a transfer, never to replace the frozen position.
            match current.0.recovery_for(&view) {
                Some(Recovery::Checking) => {
                    if let Some(p) = &current.0.playback {
                        self.load_saved(p, p.track_uri.clone(), p.position_ms, true, p.is_playing)?;
                        log::info!("connect: restoring at {} ms, playing={}", p.position_ms, p.is_playing);
                        current.0.recovery = Some(Recovery::Loading);
                    }
                    return Ok(());
                }
                Some(Recovery::Loading) => return Ok(()),
                _ => {}
            }
            let now = Instant::now();
            if !self.local_stopped.load(Ordering::SeqCst) {
                view.sync_audio(lock(&self.audio_position).as_ref(), now);
            }
            if let Some(p) = &view.playback {
                *lock(&self.last_playback) = Some((p.clone(), now));
            }
            let changed = current.0 != view;
            current.0 = view.clone();
            current.1 = now;
            if changed {
                let _ = self.app.emit("connect", &view);
            }
            changed
        };
        if changed {
            self.publish_media();
        }
        if let Some(p) = view.playback {
            self.announce_track(p.track_uri);
        }
        Ok(())
    }

    /// Tells Windows (media flyout, media keys, tray) what plays now. Until the playing track's
    /// metadata arrives, it keeps showing the previous one rather than a blank.
    fn publish_media(&self) {
        let view = self.view();
        let showing = match view.playback {
            None => None,
            Some(p) => {
                let np = lock(&self.now_playing).clone();
                match np {
                    Some(t) if t.uri == p.track_uri => Some(crate::media::Showing {
                        title: t.name,
                        artist: t.artists.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", "),
                        album: t.album.name,
                        cover: t.image,
                        duration_ms: u64::from(t.duration_ms),
                        playing: p.is_playing,
                        position_ms: p.position_ms,
                    }),
                    _ => return,
                }
            }
        };
        crate::media::publish(&self.app, showing);
    }

    /// Where the song playing is, in ms.
    pub fn position_ms(&self) -> u64 {
        self.view().playback.map_or(0, |p| p.position_ms)
    }

    pub async fn toggle(self: &Arc<Self>) -> Result<(), String> {
        if self.view().playback.is_some_and(|p| p.is_playing) {
            self.pause().await
        } else {
            self.resume().await
        }
    }

    fn cache_insert(&self, np: NowPlaying) {
        let mut cache = lock(&self.track_cache);
        if cache.len() >= TRACK_CACHE_MAX && !cache.contains_key(&np.uri) {
            cache.clear();
        }
        cache.insert(np.uri.clone(), np);
    }

    /// Fetches a track's metadata and tells the UI it is the one playing now.
    /// Asking again for the track already shown or already on the way does nothing.
    pub fn announce_track(self: &Arc<Self>, uri: String) {
        {
            let mut wanted = lock(&self.wanted_track);
            if wanted.as_deref() == Some(uri.as_str()) {
                return;
            }
            *wanted = Some(uri.clone());
        }
        if let Some(cached) = lock(&self.track_cache).get(&uri).cloned() {
            let wanted = lock(&self.wanted_track);
            if wanted.as_deref() == Some(uri.as_str()) {
                *lock(&self.now_playing) = Some(cached.clone());
                let _ = self.app.emit("now-playing", cached);
                drop(wanted);
                self.publish_media();
            }
            return;
        }
        let hub = self.clone();
        tauri::async_runtime::spawn(async move {
            let fetched = fetch_item(&hub.session, &uri).await;
            let Some(np) = fetched else {
                // Let a later trigger try this track again.
                let mut wanted = lock(&hub.wanted_track);
                if wanted.as_deref() == Some(uri.as_str()) {
                    *wanted = None;
                }
                return;
            };
            hub.cache_insert(np.clone());
            // Checked and published under one lock, so a newer track cannot be overwritten.
            let wanted = lock(&hub.wanted_track);
            if hub.retired() || wanted.as_deref() != Some(uri.as_str()) {
                return;
            }
            *lock(&hub.now_playing) = Some(np.clone());
            let _ = hub.app.emit("now-playing", np);
            drop(wanted);
            hub.publish_media();
        });
    }

    fn target(&self) -> Target {
        let guard = lock(&self.view);
        match &guard.0.active_device_id {
            Some(id) if *id != guard.0.local_device_id => Target::Remote(id.clone()),
            _ => Target::Local,
        }
    }

    async fn remote_command(self: &Arc<Self>, to: &str, mut command: Value) -> Result<(), String> {
        command["logging_params"] = json!({ "command_id": random_hex() });
        let body = json!({ "command": command }).to_string();
        self.send_remote(Method::POST, "player/command", to, &body).await
    }

    /// Sends `body` to `/connect-state/v1/{route}/from/{this}/to/{to}`. A 404 means `to` is no
    /// longer a device (the view still held an id the cluster dropped, like a device that
    /// restarted under a new one): the cluster is read again, and the request goes once more
    /// to the device playing now.
    async fn send_remote(self: &Arc<Self>, method: Method, route: &str, to: &str, body: &str) -> Result<(), String> {
        let from = self.session.device_id().to_string();
        let mut to = to.to_string();
        let mut retried = false;
        loop {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            let sent = self
                .session
                .spclient()
                .request(&method, &format!("/connect-state/v1/{route}/from/{from}/to/{to}"), Some(headers), Some(body.as_bytes()))
                .await;
            match sent {
                Ok(_) => break,
                Err(e) if !retried && e.kind == ErrorKind::NotFound => {
                    {
                        let _turn = self.refreshing.lock().await;
                        self.refresh().await?;
                    }
                    // Even when the one playing now is this device: the server delivers to it too.
                    let active = lock(&self.view).0.active_device_id.clone();
                    match active {
                        Some(now) if now != to => {
                            to = now;
                            retried = true;
                        }
                        _ => return Err(e.to_string()),
                    }
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        self.schedule_refresh();
        if to == from {
            let hub = self.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(OWN_COMMAND_REREAD).await;
                hub.schedule_refresh();
            });
        }
        Ok(())
    }

    fn local(&self, r: Result<(), librespot_core::Error>) -> Result<(), String> {
        r.map_err(|e| e.to_string())
    }

    /// No device holds the account's playback: librespot drops commands while not active, and
    /// still answers that they were sent.
    fn inactive(&self) -> bool {
        lock(&self.view).0.active_device_id.is_none()
    }

    /// The last playback seen, its position moved forward while it was playing. A song that
    /// would have ended meanwhile starts over: loading it at its end played nothing, and Play
    /// pressed after a dropped connection stayed silent (06/12/26).
    pub fn resume_point(&self) -> Option<Playback> {
        let (mut p, at) = lock(&self.last_playback).clone()?;
        if p.is_playing {
            p.position_ms = moved_on(p.position_ms, at.elapsed().as_millis() as u64, p.duration_ms);
        }
        Some(p)
    }

    /// Changes the last playback in place, for a command given while nothing is active.
    fn edit_resume_point(&self, edit: impl FnOnce(&mut Playback)) {
        if let Some(p) = self.resume_point() {
            let mut p = p;
            edit(&mut p);
            *lock(&self.last_playback) = Some((p, Instant::now()));
        }
    }

    pub fn retired(&self) -> bool {
        self.retired.load(Ordering::SeqCst)
    }

    pub fn note_audio(&self, uri: String, ms: u32) {
        *lock(&self.audio_position) = Some(AudioPosition { uri, ms: ms.into(), at: Instant::now() });
    }

    pub fn finish_loading(&self) {
        let mut current = lock(&self.view);
        if current.0.recovery == Some(Recovery::Loading) {
            current.0.recovery = None;
            current.1 = Instant::now();
        }
    }

    pub fn interrupt(&self) {
        {
            let mut current = lock(&self.view);
            if self.retired.swap(true, Ordering::SeqCst) {
                return;
            }
            // Buffered audio can outlive the session. Stop is also safe if the
            // decoder already stopped, and this player will never be reused.
            if let Some(player) = self.player.upgrade() {
                player.stop();
            }
            let elapsed = current.1.elapsed();
            current.0.interrupt(elapsed, lock(&self.audio_position).as_ref());
            if current.0.recovery.is_none() {
                return;
            }
            let _ = self.app.emit("connect", &current.0);
        }
        self.publish_media();
    }

    // Copy intent only when the replacement is ready. A pause during any
    // of the network retries must win over the state at disconnect.
    pub fn take_over(self: &Arc<Self>, old: &Hub) {
        let mut view = old.view();
        if view.recovery == Some(Recovery::Offline) {
            view.recovery = Some(Recovery::Checking);
            *lock(&self.now_playing) = old.now_playing();
            // Until the first live playback arrives, an inactive cluster can
            // still leave Play needing a saved position. Never age it offline.
            if let Some(mut p) = view.playback.clone() {
                p.is_playing = false;
                *lock(&self.last_playback) = Some((p, Instant::now()));
            }
            *lock(&self.view) = (view, Instant::now());
            self.schedule_refresh();
        } else if let Some(p) = old.resume_point() {
            *lock(&self.last_playback) = Some((p, Instant::now()));
        }
    }

    fn recovery_intent(&self, playing: bool) -> bool {
        if self.session.is_invalid() {
            self.interrupt();
        }
        {
            let mut current = lock(&self.view);
            if !current.0.set_recovery_intent(playing) {
                return false;
            }
            let _ = self.app.emit("connect", &current.0);
        }
        self.publish_media();
        true
    }

    fn local_playback(&self, playing: bool) -> Result<(), String> {
        if self.recovery_intent(playing) {
            return Ok(());
        }
        let result = if playing { self.spirc.play() } else { self.spirc.pause() };
        if result.is_err() {
            // The command channel can close before the session watcher wakes.
            self.interrupt();
            if self.recovery_intent(playing) {
                return Ok(());
            }
        }
        self.local(result)
    }

    /// Loads `track_uri` of the last playback on this device, from `position_ms`, playing. A
    /// song from the playback's album or playlist loads in it; one queued by hand loads alone.
    fn restore(self: &Arc<Self>, from: &Playback, track_uri: String, position_ms: u64, in_context: bool) -> Result<(), String> {
        self.load_saved(from, track_uri, position_ms, in_context, true)
    }

    fn load_saved(&self, from: &Playback, track_uri: String, position_ms: u64, in_context: bool, start_playing: bool) -> Result<(), String> {
        let options = LoadRequestOptions {
            start_playing,
            seek_to: position_ms.min(u64::from(u32::MAX)) as u32,
            context_options: Some(Modes { shuffle: from.shuffle, repeat: from.repeat }.load_options()),
            playing_track: None,
        };
        let context = from
            .context_uri
            .as_deref()
            // Discord's Listen Along loads "spotify:webapi:..." contexts, which the server answers 400.
            .filter(|c| in_context && c.starts_with("spotify:") && !c.starts_with("spotify:web-api") && !c.starts_with("spotify:webapi"));
        let request = match context {
            Some(context) => LoadRequest::from_context_uri(
                self.resolvable(context),
                LoadRequestOptions { playing_track: Some(PlayingTrack::Uri(track_uri)), ..options },
            ),
            None => LoadRequest::from_tracks(
                vec![track_uri],
                LoadRequestOptions { playing_track: Some(PlayingTrack::Index(0)), ..options },
            ),
        };
        self.local(self.spirc.activate())?;
        self.local(self.spirc.load(request))
    }

    pub async fn pause(self: &Arc<Self>) -> Result<(), String> {
        match self.target() {
            // Nothing plays: there is nothing to pause.
            Target::Local if self.inactive() => Ok(()),
            Target::Local => self.local_playback(false),
            Target::Remote(to) => self.remote_command(&to, json!({ "endpoint": "pause" })).await,
        }
    }

    /// What this app's player does, from its events: stopped, or loading and playing again.
    /// A change reads the cluster again: a read already on the way took the old flag, and with
    /// nothing else moving it stayed on screen. Discord's Listen Along stops this player when a
    /// song ends before the next one arrives, then plays that one a second later, and the page
    /// showed "paused at 0:00" over the music (05/12/26).
    pub fn set_local_stopped(self: &Arc<Self>, stopped: bool) {
        if stopped {
            *lock(&self.audio_position) = None;
        }
        if self.local_stopped.swap(stopped, Ordering::SeqCst) != stopped {
            self.schedule_refresh();
        }
    }

    /// This app's player has `uri`, the song asked of it (a preloaded, gapless one arrives with
    /// no Loading, only Playing). A new one is announced; the same one again changes nothing.
    pub fn local_track(self: &Arc<Self>, uri: String) {
        {
            let mut local = lock(&self.local_track);
            if local.as_ref().is_some_and(|(u, _)| *u == uri) {
                return;
            }
            *local = Some((uri.clone(), Instant::now()));
        }
        self.announce_track(uri);
    }

    /// The cluster says this device plays another song than its player loaded a moment ago.
    fn cluster_behind(&self, view: &ConnectView) -> bool {
        if view.active_device_id.as_deref() != Some(view.local_device_id.as_str()) {
            return false;
        }
        let Some(p) = &view.playback else { return false };
        matches!(&*lock(&self.local_track), Some((uri, at)) if *uri != p.track_uri && at.elapsed() < CLUSTER_LAG_MAX)
    }

    pub async fn resume(self: &Arc<Self>) -> Result<(), String> {
        match self.target() {
            // The song ended with nothing after it (it plays again from the start, the view says
            // 0:00), or nothing is active: play it again, in its album or playlist when it had one.
            Target::Local if self.inactive() || self.local_stopped.load(Ordering::SeqCst) => {
                let p = self.resume_point().ok_or(NOTHING_TO_RESUME)?;
                self.restore(&p, p.track_uri.clone(), p.position_ms, true)
            }
            Target::Local => self.local_playback(true),
            Target::Remote(to) => self.remote_command(&to, json!({ "endpoint": "resume" })).await,
        }
    }

    pub async fn next(self: &Arc<Self>) -> Result<(), String> {
        match self.target() {
            Target::Local if self.inactive() => {
                let p = self.resume_point().ok_or(NOTHING_TO_RESUME)?;
                let next = p.next_tracks.first().ok_or(NOTHING_TO_RESUME)?;
                self.restore(&p, next.uri.clone(), 0, next.provider == "context")
            }
            Target::Local => self.local(self.spirc.next()),
            Target::Remote(to) => self.remote_command(&to, json!({ "endpoint": "skip_next" })).await,
        }
    }

    pub async fn previous(self: &Arc<Self>) -> Result<(), String> {
        match self.target() {
            Target::Local if self.inactive() => {
                let p = self.resume_point().ok_or(NOTHING_TO_RESUME)?;
                match p.prev_tracks.first().filter(|_| p.position_ms < PREVIOUS_RESTARTS_AFTER_MS) {
                    Some(prev) => self.restore(&p, prev.uri.clone(), 0, prev.provider == "context"),
                    None => self.restore(&p, p.track_uri.clone(), 0, true),
                }
            }
            Target::Local => self.local(self.spirc.prev()),
            Target::Remote(to) => self.remote_command(&to, json!({ "endpoint": "skip_prev" })).await,
        }
    }

    pub async fn seek(self: &Arc<Self>, position_ms: u32) -> Result<(), String> {
        match self.target() {
            // Play starts it from there.
            Target::Local if self.inactive() => {
                self.edit_resume_point(|p| p.position_ms = u64::from(position_ms));
                Ok(())
            }
            Target::Local => self.local(self.spirc.set_position_ms(position_ms)),
            Target::Remote(to) => {
                self.remote_command(&to, json!({ "endpoint": "seek_to", "value": position_ms, "position": position_ms }))
                    .await
            }
        }
    }

    pub async fn shuffle(self: &Arc<Self>, on: bool) -> Result<(), String> {
        match self.target() {
            Target::Local if self.inactive() => {
                self.edit_resume_point(|p| p.shuffle = on);
                Ok(())
            }
            Target::Local => self.local(self.spirc.shuffle(on)),
            Target::Remote(to) => {
                self.remote_command(&to, json!({ "endpoint": "set_shuffling_context", "value": on }))
                    .await
            }
        }
    }

    pub async fn repeat(self: &Arc<Self>, repeat: Repeat) -> Result<(), String> {
        let (context, track) = match repeat {
            Repeat::Off => (false, false),
            Repeat::All => (true, false),
            Repeat::One => (true, true),
        };
        match self.target() {
            Target::Local if self.inactive() => {
                self.edit_resume_point(|p| p.repeat = repeat);
                Ok(())
            }
            Target::Local => {
                self.local(self.spirc.repeat(context))?;
                self.local(self.spirc.repeat_track(track))
            }
            Target::Remote(to) => {
                self.remote_command(&to, json!({ "endpoint": "set_repeating_context", "value": context }))
                    .await?;
                self.remote_command(&to, json!({ "endpoint": "set_repeating_track", "value": track }))
                    .await
            }
        }
    }

    /// `volume` goes from 0 to 1, for whichever device is playing.
    pub async fn set_volume(self: &Arc<Self>, volume: f64) -> Result<(), String> {
        if !volume.is_finite() {
            return Err("invalid volume".into());
        }
        let v = (volume.clamp(0.0, 1.0) * f64::from(u16::MAX)).round() as u16;
        match self.target() {
            Target::Local => {
                if let Some(cache) = self.session.cache() {
                    cache.save_volume(v);
                }
                self.local(self.spirc.set_volume(v))?;
                self.schedule_refresh();
                Ok(())
            }
            Target::Remote(to) => {
                self.send_remote(Method::PUT, "connect/volume", &to, &json!({ "volume": v }).to_string()).await
            }
        }
    }

    /// Plays a playlist, album, artist or Liked Songs from `track_uri`, on the active device
    /// (this one when nothing is playing anywhere).
    /// Plays a context, from `track_uri` when given and `position_ms` into it (Continue picks up
    /// where the user left). `modes` are the shuffle and repeat the player shows: a load resets
    /// them otherwise, and with shuffle on and no track it starts on a random one.
    pub async fn play_context(
        self: &Arc<Self>,
        context_uri: String,
        track_uri: Option<String>,
        position_ms: Option<u32>,
        modes: Modes,
    ) -> Result<(), String> {
        let context_uri = self.resolvable(&context_uri);
        match self.target() {
            Target::Local => {
                self.local(self.spirc.activate())?;
                self.local(self.spirc.load(LoadRequest::from_context_uri(
                    context_uri,
                    LoadRequestOptions {
                        start_playing: true,
                        seek_to: position_ms.unwrap_or(0),
                        context_options: Some(modes.load_options()),
                        playing_track: track_uri.map(PlayingTrack::Uri),
                    },
                )))
            }
            Target::Remote(to) => {
                let mut options = json!({ "player_options_override": modes.overrides() });
                if let Some(t) = track_uri {
                    options["skip_to"] = json!({ "track_uri": t });
                }
                if let Some(ms) = position_ms {
                    options["seek_to"] = json!(ms);
                }
                self.remote_command(
                    &to,
                    json!({
                        "endpoint": "play",
                        "context": { "uri": context_uri, "url": format!("context://{context_uri}") },
                        "play_origin": { "feature_identifier": "quackify" },
                        "options": options,
                    }),
                )
                .await
            }
        }
    }

    /// Plays a loose list of tracks (search results) from `index`.
    pub async fn play_tracks(self: &Arc<Self>, uris: Vec<String>, index: usize, modes: Modes) -> Result<(), String> {
        if uris.is_empty() {
            return Err("no tracks to play".into());
        }
        let index = index.min(uris.len() - 1);
        match self.target() {
            Target::Local => {
                self.local(self.spirc.activate())?;
                self.local(self.spirc.load(LoadRequest::from_tracks(
                    uris,
                    LoadRequestOptions {
                        start_playing: true,
                        context_options: Some(modes.load_options()),
                        playing_track: Some(PlayingTrack::Index(index as u32)),
                        ..Default::default()
                    },
                )))
            }
            Target::Remote(to) => {
                let tracks: Vec<Value> = uris.iter().map(|u| json!({ "uri": u })).collect();
                let first = uris[index].clone();
                self.remote_command(
                    &to,
                    json!({
                        "endpoint": "play",
                        "context": { "uri": first, "pages": [{ "tracks": tracks }] },
                        "play_origin": { "feature_identifier": "quackify" },
                        "options": {
                            "skip_to": { "track_index": index, "track_uri": first },
                            "player_options_override": modes.overrides(),
                        },
                    }),
                )
                .await
            }
        }
    }

    /// Adds a track to the queue of whatever device is playing.
    /// An edit made right after waits for it to land, or it would send back a queue without it.
    pub async fn add_to_queue(self: &Arc<Self>, uri: String) -> Result<(), String> {
        let mut added = self.editing_queue.lock().await;
        let (to, before) = {
            let guard = lock(&self.view);
            let v = &guard.0;
            let to = v.active_device_id.clone().ok_or("Nothing is playing right now")?;
            let queued = v.playback.as_ref().map_or(0, |p| {
                p.next_tracks.iter().filter(|t| t.provider == "queue" && t.uri == uri).count()
            });
            (to, queued + added.iter().filter(|(u, _)| *u == uri).count())
        };
        self.remote_command(
            &to,
            json!({
                "endpoint": "add_to_queue",
                "track": { "uri": uri, "metadata": { "is_queued": "true" }, "provider": "queue" },
            }),
        )
        .await?;
        added.push((uri, before));
        Ok(())
    }

    /// Changes what plays next on the device playing: the cluster is read fresh, edited and sent
    /// back whole, as Spotify's own apps do.
    pub async fn edit_queue(self: &Arc<Self>, edit: QueueEdit) -> Result<(), String> {
        // Each edit reads the queue, changes it and sends it whole: two at once would undo each
        // other, so they run in turn, and the next one waits for Spotify to show this one.
        let mut added = self.editing_queue.lock().await;
        let mut cluster = self.read_cluster().await?;
        for _ in 0..QUEUE_SETTLE_TRIES {
            if added.iter().all(|(uri, before)| times_queued(&cluster, uri) > *before) {
                break;
            }
            tokio::time::sleep(QUEUE_SETTLE_STEP).await;
            cluster = self.read_cluster().await?;
        }
        added.clear();
        // The device whose queue this is, not the one the last refresh saw.
        let to = cluster["active_device_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Nothing is playing right now")?
            .to_string();
        let ps = &cluster["player_state"];
        let next = ps["next_tracks"].as_array().cloned().unwrap_or_default();
        let edited = edit_next_tracks(&next, &edit);
        self.remote_command(
            &to,
            json!({
                "endpoint": "set_queue",
                "next_tracks": edited,
                "prev_tracks": ps["prev_tracks"].as_array().cloned().unwrap_or_default(),
                "queue_revision": ps["queue_revision"].as_str().unwrap_or_default(),
            }),
        )
        .await?;
        // Done when Spotify's queue starts the way the one sent does.
        let wanted = queue_head(&edited);
        for _ in 0..QUEUE_SETTLE_TRIES {
            tokio::time::sleep(QUEUE_SETTLE_STEP).await;
            if let Ok(c) = self.read_cluster().await {
                let now = c["player_state"]["next_tracks"].as_array().cloned().unwrap_or_default();
                if queue_head(&now) == wanted {
                    break;
                }
            }
        }
        Ok(())
    }

    async fn read_cluster(&self) -> Result<Value, String> {
        let bytes = self
            .session
            .spclient()
            .request(&Method::GET, "/connect-state/v1/cluster", None, None)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())
    }

    /// Jumps to a track further down the queue, dropping the ones before it.
    pub async fn skip_to(self: &Arc<Self>, uri: String, uid: String) -> Result<(), String> {
        let to = {
            let guard = lock(&self.view);
            guard.0.active_device_id.clone().ok_or("Nothing is playing right now")?
        };
        self.remote_command(&to, json!({ "endpoint": "skip_next", "track": { "uri": uri, "uid": uid } }))
            .await
    }

    /// Name, artists, album and cover for each URI, in order; unknown ones are left out.
    pub async fn tracks(self: &Arc<Self>, uris: Vec<String>) -> Vec<NowPlaying> {
        let missing: Vec<String> = {
            let cache = lock(&self.track_cache);
            let mut seen = std::collections::HashSet::new();
            uris.iter()
                .filter(|u| !cache.contains_key(*u) && seen.insert((*u).as_str()))
                .cloned()
                .collect()
        };
        let fetched = futures_util::future::join_all(missing.into_iter().map(|uri| {
            let session = self.session.clone();
            async move { fetch_item(&session, &uri).await }
        }))
        .await;
        let mut cache = lock(&self.track_cache);
        if cache.len().saturating_add(fetched.len()) > TRACK_CACHE_MAX {
            cache.clear();
        }
        for np in fetched.into_iter().flatten() {
            cache.insert(np.uri.clone(), np);
        }
        uris.iter().filter_map(|u| cache.get(u).cloned()).collect()
    }

    /// Moves playback to `device_id`: this device pulls it, another device gets it pushed.
    pub async fn transfer(self: &Arc<Self>, device_id: String) -> Result<(), String> {
        if !valid_device_id(&device_id) {
            return Err("invalid device id".into());
        }
        let (local, active) = {
            let guard = lock(&self.view);
            (guard.0.local_device_id.clone(), guard.0.active_device_id.clone())
        };
        if Some(&device_id) == active.as_ref() {
            return Ok(());
        }
        if device_id == local {
            self.local(self.spirc.transfer(None))?;
        } else {
            let from = active.unwrap_or_else(|| local.clone());
            self.session
                .spclient()
                .transfer(&from, &device_id, None)
                .await
                .map_err(|e| e.to_string())?;
        }
        self.schedule_refresh();
        Ok(())
    }

    /// Whether this device holds the account's playback: `Some(playing)` if so.
    pub fn active_here(&self) -> Option<bool> {
        let guard = lock(&self.view);
        let v = &guard.0;
        (v.active_device_id.as_deref() == Some(v.local_device_id.as_str()))
            .then(|| v.playback.as_ref().is_some_and(|p| p.is_playing))
    }

    /// The library's Liked Songs entry is the user's collection context.
    fn resolvable(&self, uri: &str) -> String {
        if uri.starts_with("spotify:collection") {
            format!("spotify:user:{}:collection", self.session.username())
        } else {
            uri.to_string()
        }
    }
}

/// Where a song playing from `position_ms` is after `elapsed_ms`; back at 0 once it reached its
/// end (`duration_ms` 0 is unknown and never wraps).
fn moved_on(position_ms: u64, elapsed_ms: u64, duration_ms: u64) -> u64 {
    let at = position_ms.saturating_add(elapsed_ms);
    if duration_ms > 0 && at >= duration_ms { 0 } else { at }
}

fn random_hex() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn num(v: &Value) -> u64 {
    // The cluster sends 64-bit numbers as strings.
    v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(0)
}

/// Songs and episodes of a cluster track list (delimiters and the like left out), at most
/// QUEUE_LIMIT.
fn queued<'a>(list: impl Iterator<Item = &'a Value>) -> Vec<QueuedTrack> {
    list.filter_map(|t| {
        let uri = t["uri"].as_str()?;
        (uri.starts_with("spotify:track:") || uri.starts_with("spotify:episode:")).then(|| QueuedTrack {
            uri: uri.to_string(),
            uid: t["uid"].as_str().unwrap_or_default().to_string(),
            provider: t["provider"].as_str().unwrap_or("context").to_string(),
        })
    })
    .take(QUEUE_LIMIT)
    .collect()
}

/// How many times `uri` sits in the queue of a cluster (the songs queued by hand).
fn times_queued(cluster: &Value, uri: &str) -> usize {
    cluster["player_state"]["next_tracks"]
        .as_array()
        .map_or(0, |l| l.iter().filter(|t| t["uri"] == uri && t["provider"] == "queue").count())
}

/// The first tracks of a queue, by uri and provider, to tell whether an edit has landed.
fn queue_head(list: &[Value]) -> Vec<(String, String)> {
    list.iter()
        .filter(|t| t["uri"].as_str().is_some_and(|u| u.starts_with("spotify:track:") || u.starts_with("spotify:episode:")))
        .take(10)
        .map(|t| (t["uri"].as_str().unwrap_or_default().to_string(), t["provider"].as_str().unwrap_or_default().to_string()))
        .collect()
}

/// A track of the queue as the panel saw it. librespot gives queued songs new uids on every
/// change, so a uid seen a moment ago may be gone: then the song is found by its URI.
#[derive(serde::Deserialize, Debug, Clone, PartialEq)]
pub struct QueueRef {
    pub uid: String,
    pub uri: String,
}

/// A change to what plays next.
#[derive(serde::Deserialize, Debug, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueueEdit {
    /// Takes these tracks out.
    Remove { tracks: Vec<QueueRef> },
    /// Moves these tracks to just before `before`, or to the end of the songs you added.
    Move { tracks: Vec<QueueRef>, before: Option<QueueRef> },
    /// Takes out every song you added, leaving the rest of the context.
    Clear,
}

/// Where each ref is in `list`: by uid, else the first not yet taken copy of its URI (the songs
/// you added first). Refs not found are left out.
fn find_refs(list: &[Value], refs: &[QueueRef]) -> Vec<usize> {
    fn uid(t: &Value) -> &str {
        t["uid"].as_str().unwrap_or_default()
    }
    fn uri(t: &Value) -> &str {
        t["uri"].as_str().unwrap_or_default()
    }
    let mut taken: Vec<usize> = vec![];
    for r in refs {
        let by_uid = (!r.uid.is_empty())
            .then(|| list.iter().position(|t| uid(t) == r.uid))
            .flatten()
            .filter(|i| !taken.contains(i));
        let by_uri = || {
            let free = |i: &usize| !taken.contains(i) && uri(&list[*i]) == r.uri;
            // A song you added before one from the rest of the list.
            (0..list.len())
                .filter(free)
                .find(|i| list[*i]["provider"].as_str() == Some("queue"))
                .or_else(|| (0..list.len()).find(free))
        };
        if let Some(i) = by_uid.or_else(by_uri) {
            taken.push(i);
        }
    }
    taken
}

/// The next tracks after `edit`, from the cluster's own list (so tracks keep every field
/// Spotify gave them, and the ones not shown are kept too).
pub fn edit_next_tracks(next: &[Value], edit: &QueueEdit) -> Vec<Value> {
    let added = |t: &Value| t["provider"].as_str() == Some("queue");
    match edit {
        QueueEdit::Remove { tracks } => {
            let gone = find_refs(next, tracks);
            next.iter().enumerate().filter(|(i, _)| !gone.contains(i)).map(|(_, t)| t.clone()).collect()
        }
        QueueEdit::Clear => next.iter().filter(|t| !added(t)).cloned().collect(),
        QueueEdit::Move { tracks, before } => {
            let picked = find_refs(next, tracks);
            let mut moving: Vec<Value> = picked.iter().map(|i| next[*i].clone()).collect();
            let mut rest: Vec<Value> = next.iter().enumerate().filter(|(i, _)| !picked.contains(i)).map(|(_, t)| t.clone()).collect();
            let at = match before {
                Some(b) => find_refs(&rest, std::slice::from_ref(b)).first().copied().unwrap_or(rest.len()),
                // The end of the songs you added: right after the last one.
                None => rest.iter().rposition(added).map_or(0, |i| i + 1),
            };
            // Dropped among the songs you added (or at their end), a song becomes one of them:
            // it stays there and goes with Clear queue. Dropped further down, among the rest of
            // the list, it becomes part of that and plays in that place.
            let into_added = before.is_none() || rest.get(at).is_some_and(added) || (at > 0 && added(&rest[at - 1]));
            for t in &mut moving {
                if into_added {
                    t["provider"] = Value::from("queue");
                    t["metadata"]["is_queued"] = Value::from("true");
                } else if added(t) {
                    t["provider"] = Value::from("context");
                    if let Some(m) = t["metadata"].as_object_mut() {
                        m.remove("is_queued");
                    }
                }
            }
            rest.splice(at..at, moving);
            rest
        }
    }
}

pub fn parse_cluster(c: &Value, local_device_id: &str) -> ConnectView {
    let active = c["active_device_id"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let mut devices: Vec<Device> = c["devices"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter(|(_, d)| d["can_play"].as_bool().unwrap_or(true))
                .map(|(id, d)| Device {
                    id: id.clone(),
                    name: d["name"].as_str().unwrap_or("Unknown device").to_string(),
                    kind: d["device_type"].as_str().unwrap_or("UNKNOWN").to_string(),
                    volume: num(&d["volume"]) as f64 / f64::from(u16::MAX),
                    is_active: Some(id) == active.as_ref(),
                    is_local: id == local_device_id,
                })
                .collect()
        })
        .unwrap_or_default();
    // This device first, then the active one, then by name.
    devices.sort_by(|a, b| {
        b.is_local
            .cmp(&a.is_local)
            .then(b.is_active.cmp(&a.is_active))
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let ps = &c["player_state"];
    let track_uri = ps["track"]["uri"].as_str().unwrap_or_default();
    let playback = (active.is_some() && !track_uri.is_empty()).then(|| {
        let is_playing = ps["is_playing"].as_bool().unwrap_or(false) && !ps["is_paused"].as_bool().unwrap_or(false);
        let duration_ms = num(&ps["duration"]);
        let mut position_ms = num(&ps["position_as_of_timestamp"]);
        if is_playing {
            let at = num(&ps["timestamp"]);
            let server_now = num(&c["server_timestamp_ms"]);
            if at > 0 && server_now > at {
                position_ms = position_ms.saturating_add(server_now - at);
            }
        }
        if duration_ms > 0 {
            position_ms = position_ms.min(duration_ms);
        }
        let o = &ps["options"];
        let repeat = if o["repeating_track"].as_bool().unwrap_or(false) {
            Repeat::One
        } else if o["repeating_context"].as_bool().unwrap_or(false) {
            Repeat::All
        } else {
            Repeat::Off
        };
        Playback {
            track_uri: track_uri.to_string(),
            context_uri: ps["context_uri"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
            index: ps["index"]["track"].as_u64().map(|i| i as u32),
            is_playing,
            position_ms,
            duration_ms,
            shuffle: o["shuffling_context"].as_bool().unwrap_or(false),
            repeat,
            next_tracks: queued(ps["next_tracks"].as_array().into_iter().flatten()),
            prev_tracks: queued(ps["prev_tracks"].as_array().into_iter().flatten().rev()),
        }
    });

    ConnectView {
        local_device_id: local_device_id.to_string(),
        active_device_id: active,
        devices,
        playback,
        recovery: None,
    }
}

/// What plays, for the player bar: a song, or a podcast episode (its show stands in for the
/// album and the artist).
async fn fetch_item(session: &Session, uri: &str) -> Option<NowPlaying> {
    let id = SpotifyUri::from_uri(uri).ok()?;
    match id {
        SpotifyUri::Episode { .. } => Some(episode_playing(&Episode::get(session, &id).await.ok()?, uri.to_string())),
        _ => Some(now_playing(&Track::get(session, &id).await.ok()?, uri.to_string())),
    }
}

fn largest_cover(covers: &librespot_metadata::image::Images) -> Option<String> {
    covers
        .iter()
        .max_by_key(|i| i.width)
        .and_then(|i| i.id.to_base16().ok())
        .map(|hex| format!("https://i.scdn.co/image/{hex}"))
}

fn episode_playing(e: &Episode, uri: String) -> NowPlaying {
    // The episode's metadata names its show but not the show's URI; the pages look it up.
    let show = Named { uri: String::new(), name: e.show_name.clone() };
    NowPlaying {
        uri,
        name: e.name.clone(),
        artists: vec![show.clone()],
        album: show,
        image: largest_cover(&e.covers),
        duration_ms: e.duration.max(0) as u32,
    }
}

fn now_playing(t: &Track, uri: String) -> NowPlaying {
    let image = largest_cover(&t.album.covers);
    NowPlaying {
        uri,
        name: t.name.clone(),
        artists: t
            .artists
            .iter()
            .map(|a| Named { uri: a.id.to_string(), name: a.name.clone() })
            .collect(),
        album: Named { uri: t.album.id.to_string(), name: t.album.name.clone() },
        image,
        duration_ms: t.duration.max(0) as u32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        json!({
            "active_device_id": "pc",
            "server_timestamp_ms": "10000",
            "devices": {
                "pc": { "name": "PC-ENDEREX", "device_type": "COMPUTER", "can_play": true, "volume": 65535 },
                "me": { "name": "Quackify", "device_type": "COMPUTER", "can_play": true, "volume": 32768 },
                "tv": { "name": "Todo lugar", "device_type": "SPEAKER", "can_play": true, "volume": 0 },
                "ghost": { "name": "Cannot play", "device_type": "SPEAKER", "can_play": false }
            },
            "player_state": {
                "timestamp": "8000",
                "position_as_of_timestamp": "1000",
                "duration": "237262",
                "is_playing": true,
                "is_paused": false,
                "track": { "uri": "spotify:track:141ldaB3OVfIcklQmUj12O" },
                "context_uri": "spotify:playlist:37i9dQZF1F5p3rmiWPIYgZ",
                "index": { "page": 0, "track": 7 },
                "options": { "shuffling_context": true, "repeating_context": true, "repeating_track": false },
                "next_tracks": [
                    { "uri": "spotify:track:queued", "provider": "queue" },
                    { "uri": "spotify:delimiter", "provider": "context" },
                    { "uri": "spotify:track:next", "provider": "context" }
                ]
            }
        })
    }

    fn t(uid: &str, provider: &str) -> Value {
        json!({ "uri": format!("spotify:track:{uid}"), "uid": uid, "provider": provider })
    }
    fn uids(list: &[Value]) -> Vec<&str> {
        list.iter().map(|t| t["uid"].as_str().unwrap()).collect()
    }
    fn r(uid: &str) -> QueueRef {
        QueueRef { uid: uid.into(), uri: format!("spotify:track:{uid}") }
    }
    fn rs(list: &[&str]) -> Vec<QueueRef> {
        list.iter().map(|u| r(u)).collect()
    }

    #[test]
    fn queue_edits() {
        let next = vec![t("q1", "queue"), t("q2", "queue"), t("c1", "context"), t("c2", "context")];
        let rm = edit_next_tracks(&next, &QueueEdit::Remove { tracks: rs(&["q2"]) });
        assert_eq!(uids(&rm), ["q1", "c1", "c2"]);
        let clear = edit_next_tracks(&next, &QueueEdit::Clear);
        assert_eq!(uids(&clear), ["c1", "c2"]);
        let up = edit_next_tracks(&next, &QueueEdit::Move { tracks: rs(&["q2"]), before: Some(r("q1")) });
        assert_eq!(uids(&up), ["q2", "q1", "c1", "c2"]);
        // A context song moved into the queue goes after the added ones, as one of them.
        let into = edit_next_tracks(&next, &QueueEdit::Move { tracks: rs(&["c2"]), before: None });
        assert_eq!(uids(&into), ["q1", "q2", "c2", "c1"]);
        assert_eq!(into[2]["provider"], "queue");
        assert_eq!(uids(&edit_next_tracks(&into, &QueueEdit::Clear)), ["c1"]);
        // A track without a uid is never removed by a remove meant for another.
        let mut odd = next.clone();
        odd.push(json!({ "uri": "spotify:track:x", "provider": "context" }));
        odd.push(json!({ "uri": "spotify:track:y", "uid": "", "provider": "context" }));
        // A uid that is gone (librespot renumbers queued songs) falls back to the song itself.
        let stale = QueueRef { uid: "q99".into(), uri: "spotify:track:q2".into() };
        assert_eq!(uids(&edit_next_tracks(&next, &QueueEdit::Remove { tracks: vec![stale] })), ["q1", "c1", "c2"]);
        // Nothing matching removes nothing.
        let none = QueueRef { uid: "".into(), uri: "spotify:track:zz".into() };
        assert_eq!(edit_next_tracks(&odd, &QueueEdit::Remove { tracks: vec![none] }).len(), 6);
        let down = edit_next_tracks(&next, &QueueEdit::Move { tracks: rs(&["q1"]), before: Some(r("c2")) });
        assert_eq!(uids(&down), ["q2", "c1", "q1", "c2"]);
        // An added song moved down among the rest becomes part of it, where it was put.
        assert_eq!(down[2]["provider"], "context");
        assert_eq!(uids(&edit_next_tracks(&down, &QueueEdit::Clear)), ["c1", "q1", "c2"]);
        // Fields Spotify sent come back untouched.
        assert_eq!(rm[0], next[0]);
    }

    #[test]
    fn reads_devices_and_the_remote_playback() {
        let v = parse_cluster(&sample(), "me");
        let names: Vec<&str> = v.devices.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["Quackify", "PC-ENDEREX", "Todo lugar"], "this device, the active one, then by name; unplayable dropped");
        assert!(v.devices[0].is_local && !v.devices[0].is_active);
        assert!(v.devices[1].is_active);
        assert!((v.devices[0].volume - 0.5).abs() < 0.001);
        let p = v.playback.unwrap();
        assert_eq!(p.position_ms, 3000, "1000 at t=8000, read at t=10000 while playing");
        assert_eq!(p.index, Some(7));
        assert!(p.shuffle);
        assert_eq!(p.repeat, Repeat::All);
        let queue: Vec<(&str, &str)> = p.next_tracks.iter().map(|t| (t.uri.as_str(), t.provider.as_str())).collect();
        assert_eq!(queue, [("spotify:track:queued", "queue"), ("spotify:track:next", "context")], "delimiters are not tracks");
    }

    #[test]
    fn a_paused_track_does_not_move_and_no_active_device_means_no_playback() {
        let mut c = sample();
        c["player_state"]["is_paused"] = json!(true);
        assert_eq!(parse_cluster(&c, "me").playback.unwrap().position_ms, 1000);
        c["active_device_id"] = json!("");
        assert!(parse_cluster(&c, "me").playback.is_none());
    }

    fn local_sample() -> (ConnectView, AudioPosition) {
        let mut view = parse_cluster(&sample(), "pc");
        let p = view.playback.as_mut().unwrap();
        p.track_uri = "spotify:track:fake-local".into();
        let audio = AudioPosition { uri: p.track_uri.clone(), ms: 47_000, at: Instant::now() };
        (view, audio)
    }

    #[test]
    fn late_cluster_reads_follow_the_local_decoder_including_a_backward_seek() {
        let (mut view, mut audio) = local_sample();
        view.sync_audio(Some(&audio), audio.at + Duration::from_millis(100));
        assert_eq!(view.playback.as_ref().unwrap().position_ms, 47_100);
        audio.ms = 11_000;
        view.sync_audio(Some(&audio), audio.at);
        assert_eq!(view.playback.as_ref().unwrap().position_ms, 11_000);
        audio.uri = "spotify:track:fake-other".into();
        audio.ms = 4_000;
        view.sync_audio(Some(&audio), audio.at);
        assert_eq!(view.playback.unwrap().position_ms, 11_000);
    }

    #[test]
    fn an_outage_freezes_the_audio_position_and_keeps_pause_through_retries() {
        let (mut view, audio) = local_sample();
        view.interrupt(Duration::from_secs(3), Some(&audio));
        assert_eq!(view.recovery, Some(Recovery::Offline));
        assert!(view.playback.as_ref().unwrap().is_playing);
        view.advance(Duration::from_secs(10));
        assert!(view.set_recovery_intent(false));
        view.advance(Duration::from_secs(19));
        view.recovery = Some(Recovery::Checking);
        // Even a stale cluster naming our own id must not replace the saved track.
        assert_eq!(view.recovery_for(&parse_cluster(&sample(), "pc")), Some(Recovery::Checking));
        assert_eq!(view.recovery_for(&ConnectView::default()), Some(Recovery::Checking));
        let p = view.playback.as_ref().unwrap();
        assert!(!p.is_playing);
        assert_eq!((p.track_uri.as_str(), p.position_ms), ("spotify:track:fake-local", 47_000));
        assert!(view.set_recovery_intent(true));
        view.advance(Duration::from_secs(2));
        assert_eq!(view.playback.as_ref().unwrap().position_ms, 47_000);
        assert!(view.playback.as_ref().unwrap().is_playing);
        view.recovery = Some(Recovery::Loading);
        assert!(!view.set_recovery_intent(false), "the new player now owns pause");
    }

    #[test]
    fn another_device_wins_during_recovery_and_never_uses_local_progress() {
        let (mut view, audio) = local_sample();
        view.interrupt(Duration::ZERO, Some(&audio));
        view.recovery = Some(Recovery::Checking);
        let mut remote = view.clone();
        remote.active_device_id = Some("phone".into());
        remote.recovery = None;
        remote.playback.as_mut().unwrap().position_ms = 9_000;
        remote.sync_audio(Some(&audio), audio.at);
        remote.interrupt(Duration::from_secs(2), Some(&audio));
        assert_eq!(remote.recovery, None);
        assert_eq!(view.recovery_for(&remote), None);
        assert_eq!(remote.playback.unwrap().position_ms, 9_000);
    }

    #[test]
    fn a_song_that_ended_while_away_resumes_from_the_start() {
        assert_eq!(moved_on(100_000, 20_000, 131_564), 120_000, "still inside the song");
        assert_eq!(moved_on(105_000, 30_000, 131_564), 0, "the 06/12/26 case, past the end");
        assert_eq!(moved_on(100_000, 50_000, 0), 150_000, "unknown length never wraps");
    }

    #[test]
    fn repeat_track_wins_over_repeat_context() {
        let mut c = sample();
        c["player_state"]["options"]["repeating_track"] = json!(true);
        assert_eq!(parse_cluster(&c, "me").playback.unwrap().repeat, Repeat::One);
    }

    #[test]
    fn validates_device_id_and_unique_command_ids() {
        assert!(valid_device_id("4a9f8c2d-1234_5678.ab"));
        assert!(!valid_device_id(""));
        assert!(!valid_device_id("../other"));
        assert!(!valid_device_id("abc/def"));
        assert!(!valid_device_id("abc?foo=1"));
        assert_ne!(random_hex(), random_hex());
        assert_eq!(moved_on(u64::MAX - 5, 100, 0), u64::MAX);
    }
}
