// The mini player: a second window, small and always on top, made when first opened. It loads
// the same page as the main window, which draws the mini player when its label is "mini".
// Dropped near an edge of the screen's work area, it snaps to it; where it was, and whether it
// shows the lyrics (a taller window), is kept for next time.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const LABEL: &str = "mini";
const WIDTH: f64 = 330.0;
const HEIGHT: f64 = 162.0;
/// Taller, with the lyrics in the middle.
const LYRICS_HEIGHT: f64 = 220.0;
/// How far from an edge, in logical pixels, a dropped window snaps to it.
const SNAP: f64 = 24.0;
/// The gap kept between the window and the edge it snaps to.
const MARGIN: f64 = 12.0;
/// How long the window must stay still before it counts as dropped.
const SETTLE: Duration = Duration::from_millis(200);

/// Bumped by every move: only the last one of a drag snaps.
static MOVES: AtomicU64 = AtomicU64::new(0);
/// Ensures at most one settle task runs while the user drags the mini player.
static WATCHING: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize, Clone, Copy)]
struct Place {
    x: i32,
    y: i32,
    #[serde(default)]
    lyrics: bool,
}

fn height(lyrics: bool) -> f64 {
    if lyrics {
        LYRICS_HEIGHT
    } else {
        HEIGHT
    }
}

fn place_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("mini-player.json"))
}

fn saved_place(app: &AppHandle) -> Option<Place> {
    let text = std::fs::read_to_string(place_file(app)?).ok()?;
    serde_json::from_str(&text).ok()
}

fn save_place(app: &AppHandle, place: Place) {
    let Some(file) = place_file(app) else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string(&place) {
        let _ = std::fs::write(file, json);
    }
}

pub fn is_open(app: &AppHandle) -> bool {
    app.get_webview_window(LABEL).is_some_and(|w| w.is_visible().unwrap_or(false))
}

/// Opens the mini player, or brings it forward; says the main window so (its button lights up).
pub fn open(app: &AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        w.show().map_err(|e| e.to_string())?;
        let _ = w.set_focus();
        let _ = app.emit("mini-player", true);
        return Ok(());
    }
    let lyrics = saved_place(app).is_some_and(|p| p.lyrics);
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title(format!("{} mini player", crate::variant::name(app)))
        .inner_size(WIDTH, height(lyrics))
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    place(app, &window, lyrics);
    window.show().map_err(|e| e.to_string())?;
    let _ = window.set_focus();
    let _ = app.emit("mini-player", true);
    Ok(())
}

/// Puts the window where it was last time, if that is still on a screen; otherwise in the
/// bottom right corner of the main window's screen.
fn place(app: &AppHandle, window: &WebviewWindow, lyrics: bool) {
    if let Some(p) = saved_place(app)
        && window.monitor_from_point(p.x as f64, p.y as f64).ok().flatten().is_some()
    {
        let _ = window.set_position(PhysicalPosition::new(p.x, p.y));
        return;
    }
    let monitor = app
        .get_window("main")
        .and_then(|m| m.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let x = area.position.x + area.size.width as i32 - ((WIDTH + MARGIN) * scale) as i32;
    let y = area.position.y + area.size.height as i32 - ((height(lyrics) + MARGIN) * scale) as i32;
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

pub fn close(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.hide();
    }
    let _ = app.emit("mini-player", false);
}

pub fn toggle(app: &AppHandle) {
    if is_open(app) {
        close(app);
    } else if let Err(e) = open(app) {
        log::warn!("mini: {e}");
    }
}

/// The mini player's own events: closing it hides it (it opens again at once), and a move
/// snaps it once the drag is over.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            close(window.app_handle());
        }
        WindowEvent::Moved(_) => {
            MOVES.fetch_add(1, Ordering::SeqCst);
            if WATCHING.swap(true, Ordering::SeqCst) {
                return;
            }
            let window = window.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let seen = MOVES.load(Ordering::SeqCst);
                    tokio::time::sleep(SETTLE).await;
                    if MOVES.load(Ordering::SeqCst) != seen {
                        continue;
                    }
                    // Held still, but still held: not dropped yet.
                    if mouse_down() {
                        continue;
                    }
                    if window.is_visible().unwrap_or(false) {
                        snap(&window);
                    }
                    WATCHING.store(false, Ordering::SeqCst);
                    // A move that landed right before WATCHING cleared starts another cycle.
                    if MOVES.load(Ordering::SeqCst) != seen && !WATCHING.swap(true, Ordering::SeqCst) {
                        continue;
                    }
                    return;
                }
            });
        }
        _ => {}
    }
}

#[cfg(windows)]
fn mouse_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000 != 0 }
}

#[cfg(not(windows))]
fn mouse_down() -> bool {
    false
}

/// Moves the window to the edges it was dropped near, kept inside the work area, and saves
/// where it ended.
fn snap(window: &tauri::Window) {
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else { return };
    let center = (pos.x as f64 + size.width as f64 / 2.0, pos.y as f64 + size.height as f64 / 2.0);
    let Some(monitor) = window.monitor_from_point(center.0, center.1).ok().flatten() else { return };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let (snap, margin) = (SNAP * scale, (MARGIN * scale) as i32);
    let (left, top) = (area.position.x, area.position.y);
    let right = left + area.size.width as i32 - size.width as i32;
    let bottom = top + area.size.height as i32 - size.height as i32;
    let pull = |at: i32, low: i32, high: i32| {
        if ((at - low) as f64) < snap + margin as f64 {
            low + margin
        } else if ((high - at) as f64) < snap + margin as f64 {
            high - margin
        } else {
            at
        }
        .clamp(low, high.max(low))
    };
    let (x, y) = (pull(pos.x, left, right), pull(pos.y, top, bottom));
    if (x, y) != (pos.x, pos.y) {
        // Its own move event comes back and lands here again, where nothing changes.
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    let lyrics = shows_lyrics(window.app_handle());
    save_place(window.app_handle(), Place { x, y, lyrics });
}

// Async: a window made from a synchronous command blocks the thread that has to make it, on
// Windows (the mini player came up blank and the main window stopped answering).
#[tauri::command]
pub async fn mini_player_toggle(app: AppHandle) {
    toggle(&app);
}

#[tauri::command]
pub async fn mini_player_open(app: AppHandle) -> Result<(), String> {
    open(&app)
}

#[tauri::command]
pub fn mini_player_close(app: AppHandle) {
    close(&app);
}

#[tauri::command]
pub fn mini_player_is_open(app: AppHandle) -> bool {
    is_open(&app)
}

/// Keeps the mini player over other windows, or lets it go behind them.
#[tauri::command]
pub fn mini_player_on_top(app: AppHandle, on: bool) -> Result<(), String> {
    let w = app.get_webview_window(LABEL).ok_or("The mini player is not open")?;
    w.set_always_on_top(on).map_err(|e| e.to_string())
}

fn shows_lyrics(app: &AppHandle) -> bool {
    saved_place(app).is_some_and(|p| p.lyrics)
}

/// Whether the mini player shows the lyrics (saved with its place).
#[tauri::command]
pub fn mini_player_lyrics(app: AppHandle) -> bool {
    shows_lyrics(&app)
}

/// Switches the mini player between the compact card and the lyrics, and saves the choice.
/// `tall` is false when the song has no lyrics to show: the mode is saved as on, but the window
/// keeps the compact size and the card says so.
#[tauri::command]
pub fn mini_player_set_lyrics(app: AppHandle, on: bool, tall: bool) -> Result<(), String> {
    let w = app.get_window(LABEL).ok_or("The mini player is not open")?;
    let pos = w.outer_position().map_err(|e| e.to_string())?;
    // Saved first: the snap that follows the resize keeps it.
    let place = saved_place(&app).unwrap_or(Place { x: pos.x, y: pos.y, lyrics: false });
    save_place(&app, Place { lyrics: on, ..place });
    if let Err(e) = resize(&w, on && tall) {
        // Still the old size: so is the saved mode.
        save_place(&app, place);
        return Err(e);
    }
    Ok(())
}

/// With the lyrics on, the window is tall while the song has lyrics and compact while it has
/// none (an instrumental, an episode). The saved mode stays as it is.
#[tauri::command]
pub fn mini_player_fit(app: AppHandle, tall: bool) -> Result<(), String> {
    let w = app.get_window(LABEL).ok_or("The mini player is not open")?;
    resize(&w, tall)
}

/// The window grows or shrinks keeping the edge nearest the screen's middle where it was (a
/// window on the bottom half grows up), then snaps back inside the work area.
fn resize(w: &tauri::Window, tall: bool) -> Result<(), String> {
    let scale = w.scale_factor().map_err(|e| e.to_string())?;
    let pos = w.outer_position().map_err(|e| e.to_string())?;
    let before = w.outer_size().map_err(|e| e.to_string())?;
    let center = pos.y as f64 + before.height as f64 / 2.0;
    let low = w
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| center > m.work_area().position.y as f64 + m.work_area().size.height as f64 / 2.0)
        .unwrap_or(true);
    w.set_size(LogicalSize::new(WIDTH, height(tall))).map_err(|e| e.to_string())?;
    if low {
        // The size it really took: at 125% a computed one is a pixel off, and the bottom
        // edge crept a pixel down at every switch.
        let after = w.outer_size().map(|s| s.height).unwrap_or((height(tall) * scale) as u32);
        let grown = after as i32 - before.height as i32;
        let _ = w.set_position(PhysicalPosition::new(pos.x, pos.y - grown));
    }
    snap(w);
    Ok(())
}

/// From the mini player: the main window comes forward and is told what to show.
#[tauri::command]
pub fn mini_player_show_main(app: AppHandle, what: String) {
    crate::desktop::show_window(&app);
    let _ = app.emit_to("main", "mini-player-show", what);
}
