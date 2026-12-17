// Quackify's own audio output, for the Wave and Live progress bars: a librespot sink on cpal with
// the meter in the output callback, so what it measures is what leaves the speakers (librespot's
// rodio output keeps up to 400 ms of sound queued, too far ahead for bars on the beat). The
// player writes into a short queue; the callback resamples it to the device's rate, the same
// linear way rodio does, and keeps the last samples played for the meter. A thread reads them
// 30 times a second and sends the levels to the window as "audio-meter".
//
// The Simple bar keeps librespot's rodio output untouched: this one only runs in Wave and Live.
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use librespot_playback::audio_backend::{Sink, SinkError, SinkResult};
use librespot_playback::convert::Converter;
use librespot_playback::decoder::AudioPacket;
use librespot_playback::mixer::VolumeGetter;
use librespot_playback::{NUM_CHANNELS, SAMPLE_RATE};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// Frequency bands, low to high: enough for the Live bars to differ from their neighbours.
pub const BANDS: usize = 32;
/// Mono samples per spectrum: 46 ms of sound, bins about 22 Hz apart (1024 left the lowest bands
/// sharing the same two bins).
const FFT: usize = 2048;
const LOW_HZ: f32 = 50.0;
const HIGH_HZ: f32 = 16_000.0;
/// How often the levels go to the window.
const FRAME_EVERY: Duration = Duration::from_millis(33);
/// Peak and loudness are read over the sound of one frame.
const RECENT: usize = (SAMPLE_RATE as usize * 33) / 1000;
/// Most sound queued between the player and the device: 200 ms (interleaved values).
const QUEUE_MAX: usize = SAMPLE_RATE as usize * NUM_CHANNELS as usize / 5;
/// The longest a stop waits for the queued sound to finish playing.
const DRAIN_MAX: Duration = Duration::from_millis(1500);
/// A full queue that does not move for this long means the device stopped asking for sound.
const STALL_MAX: Duration = Duration::from_secs(2);

/// What the meter hears in one moment, with the volume taken back out.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Frame {
    pub peak: f32,
    pub rms: f32,
    /// 0 (silence, -60 dB or less) to 1 (full scale), low to high.
    pub bands: [f32; BANDS],
}

/// Precomputed Hann window, bit-reversal table, radix-2 FFT twiddle factors, and band bin ranges.
/// Built once instead of running ~340k trig calls and 3 heap allocations every second.
struct FftTables {
    hann: [f32; FFT],
    bitrev: [usize; FFT],
    /// Flat twiddle factors for stages half = 1, 2, 4, ..., FFT/2: offset for `half` is `half - 1`.
    twiddles: Vec<(f32, f32)>,
    bands: [(usize, usize); BANDS],
}

fn tables() -> &'static FftTables {
    static TABLES: OnceLock<FftTables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut hann = [0.0f32; FFT];
        for (i, slot) in hann.iter_mut().enumerate() {
            *slot = 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / FFT as f32).cos();
        }
        let mut bitrev = [0usize; FFT];
        let mut j = 0usize;
        for slot in bitrev.iter_mut() {
            *slot = j;
            let mut bit = FFT >> 1;
            while j & bit != 0 {
                j ^= bit;
                bit >>= 1;
            }
            j |= bit;
        }
        let mut twiddles = Vec::with_capacity(FFT - 1);
        let mut len = 2;
        while len <= FFT {
            let ang = -2.0 * std::f32::consts::PI / len as f32;
            for k in 0..len / 2 {
                twiddles.push((ang * k as f32).sin_cos());
            }
            len <<= 1;
        }
        let bin_hz = SAMPLE_RATE as f32 / FFT as f32;
        let mut bands = [(0usize, 0usize); BANDS];
        for (b, slot) in bands.iter_mut().enumerate() {
            let lo = LOW_HZ * (HIGH_HZ / LOW_HZ).powf(b as f32 / BANDS as f32);
            let hi = LOW_HZ * (HIGH_HZ / LOW_HZ).powf((b + 1) as f32 / BANDS as f32);
            let a = (lo / bin_hz) as usize;
            let z = ((hi / bin_hz) as usize).max(a + 1).min(FFT / 2);
            *slot = (a, z);
        }
        FftTables { hann, bitrev, twiddles, bands }
    })
}

/// Reusable scratch buffers for zero-allocation frame computation.
struct MeterScratch {
    ordered: [f32; FFT],
    re: [f32; FFT],
    im: [f32; FFT],
}

impl MeterScratch {
    fn new() -> Self {
        Self { ordered: [0.0; FFT], re: [0.0; FFT], im: [0.0; FFT] }
    }
}

/// The last FFT mono samples played, and the spectrum of them.
#[derive(Clone)]
pub struct Meter {
    ring: [f32; FFT],
    at: usize,
}

impl Meter {
    pub fn new() -> Self {
        Self { ring: [0.0; FFT], at: 0 }
    }

    fn push(&mut self, mono: f32) {
        self.ring[self.at] = mono;
        self.at = (self.at + 1) & (FFT - 1);
    }

    /// Takes interleaved stereo samples already scaled by `volume` and measures them.
    #[cfg(test)]
    pub fn feed(&mut self, samples: &[f64], volume: f64) -> Frame {
        for pair in samples.as_chunks::<{ NUM_CHANNELS as usize }>().0 {
            self.push(((pair[0] + pair[1]) * 0.5) as f32);
        }
        let n = samples.len() / NUM_CHANNELS as usize;
        self.frame(volume, n.clamp(1, FFT))
    }

    /// The levels of the last `recent` samples and the spectrum of the last FFT, with `volume`
    /// (what the player scaled them by) taken back out.
    #[cfg(test)]
    pub fn frame(&self, volume: f64, recent: usize) -> Frame {
        let mut scratch = MeterScratch::new();
        self.frame_into(volume, recent, &mut scratch)
    }

    fn frame_into(&self, volume: f64, recent: usize, scratch: &mut MeterScratch) -> Frame {
        let undo = if volume > 0.001 { (1.0 / volume) as f32 } else { 0.0 };
        let split = FFT - self.at;
        for (dst, src) in scratch.ordered[..split].iter_mut().zip(&self.ring[self.at..]) {
            *dst = *src * undo;
        }
        for (dst, src) in scratch.ordered[split..].iter_mut().zip(&self.ring[..self.at]) {
            *dst = *src * undo;
        }
        let tail = &scratch.ordered[FFT - recent.min(FFT)..];
        let mut peak = 0.0f32;
        let mut sum_sq = 0.0f64;
        for &s in tail {
            peak = peak.max(s.abs());
            sum_sq += f64::from(s) * f64::from(s);
        }
        let rms = (sum_sq / tail.len().max(1) as f64).sqrt() as f32;
        Frame { peak, rms, bands: spectrum_into(scratch) }
    }
}

fn spectrum_into(scratch: &mut MeterScratch) -> [f32; BANDS] {
    let t = tables();
    // Apply Hann window and bit-reversal permutation in a single pass.
    for (i, &j) in t.bitrev.iter().enumerate() {
        scratch.re[j] = scratch.ordered[i] * t.hann[i];
    }
    scratch.im.fill(0.0);
    fft_precomputed(&mut scratch.re, &mut scratch.im, &t.twiddles);
    let mut out = [0f32; BANDS];
    let scale = FFT as f32 / 4.0;
    for (&(a, z), slot) in t.bands.iter().zip(out.iter_mut()) {
        let mut max_sq = 0.0f32;
        for k in a..z {
            let sq = scratch.re[k] * scratch.re[k] + scratch.im[k] * scratch.im[k];
            if sq > max_sq {
                max_sq = sq;
            }
        }
        // A full-scale sine under a Hann window peaks at FFT / 4.
        let db = 20.0 * (max_sq.sqrt() / scale).max(1e-6).log10();
        *slot = ((db + 60.0) / 60.0).clamp(0.0, 1.0);
    }
    out
}

/// In-place iterative radix-2 FFT using precomputed twiddle factors; input is already bit-reversed.
fn fft_precomputed(re: &mut [f32; FFT], im: &mut [f32; FFT], twiddles: &[(f32, f32)]) {
    let mut half = 1usize;
    while half < FFT {
        let len = half << 1;
        let tw = &twiddles[half - 1..half - 1 + half];
        let mut start = 0;
        while start < FFT {
            for (k, &(s, c)) in tw.iter().enumerate() {
                let a = start + k;
                let b = a + half;
                let rb = re[b];
                let ib = im[b];
                let tr = rb * c - ib * s;
                let ti = rb * s + ib * c;
                let ra = re[a];
                let ia = im[a];
                re[b] = ra - tr;
                im[b] = ia - ti;
                re[a] = ra + tr;
                im[a] = ia + ti;
            }
            start += len;
        }
        half = len;
    }
}

/// What the player thread, the device's callback and the meter thread share.
struct Shared {
    /// Interleaved stereo at librespot's rate, waiting for the device.
    queue: VecDeque<f32>,
    /// Where the device is between the first two queued frames (0..1), when resampling.
    frac: f64,
    meter: Meter,
    /// Between start and stop: an empty queue then is a gap in the sound.
    running: bool,
    underruns: u32,
    /// Frames the device has taken, so a writer can tell a full queue from a dead device.
    played: u64,
    /// The device reported an error: the player gets one back instead of waiting forever.
    failed: Option<String>,
}

/// Queues a packet if there is room: Ok(false) when full, an error when the device failed.
fn try_queue(s: &mut Shared, samples: &[f32]) -> Result<bool, String> {
    if let Some(e) = &s.failed {
        return Err(e.clone());
    }
    if s.queue.len() >= QUEUE_MAX {
        return Ok(false);
    }
    s.queue.extend(samples.iter().copied());
    Ok(true)
}

/// The output for Wave and Live: cpal with the meter in the callback.
pub struct OutputSink {
    shared: Arc<Mutex<Shared>>,
    stream: cpal::Stream,
    alive: Arc<AtomicBool>,
}

fn sink_error(e: impl std::fmt::Display) -> SinkError {
    SinkError::OnWrite(format!("Quackify output: {e}"))
}

impl OutputSink {
    /// Opens the default output device; an error leaves the caller to fall back to rodio.
    pub fn open(app: AppHandle, volume: Box<dyn VolumeGetter + Send>) -> Result<Self, String> {
        let device = cpal::default_host().default_output_device().ok_or("no output device")?;
        let supported = device.default_output_config().map_err(|e| e.to_string())?;
        if supported.sample_format() != cpal::SampleFormat::F32 {
            return Err(format!("the device wants {:?} samples", supported.sample_format()));
        }
        let config: cpal::StreamConfig = supported.into();
        let channels = config.channels as usize;
        let step = SAMPLE_RATE as f64 / config.sample_rate.0 as f64;

        let shared = Arc::new(Mutex::new(Shared {
            queue: VecDeque::with_capacity(QUEUE_MAX * 2),
            frac: 0.0,
            meter: Meter::new(),
            running: false,
            underruns: 0,
            played: 0,
            failed: None,
        }));
        let feed = shared.clone();
        let errors = shared.clone();
        let stream = device
            .build_output_stream(
                &config,
                move |out: &mut [f32], _| {
                    let Ok(mut s) = feed.lock() else { return out.fill(0.0) };
                    fill(&mut s, out, channels, step);
                },
                move |e| {
                    log::warn!("[output] stream error: {e}");
                    if let Ok(mut s) = errors.lock() {
                        s.failed = Some(e.to_string());
                    }
                },
                None,
            )
            .map_err(|e| e.to_string())?;
        stream.pause().map_err(|e| e.to_string())?;
        log::info!("[output] {} Hz, {} channels", config.sample_rate.0, channels);

        let alive = Arc::new(AtomicBool::new(true));
        spawn_reader(app, shared.clone(), alive.clone(), volume);
        Ok(Self { shared, stream, alive })
    }
}

/// The device's callback: the queued sound at the device's rate, each played frame to the meter.
fn fill(s: &mut Shared, out: &mut [f32], channels: usize, step: f64) {
    let same_rate = (step - 1.0).abs() < 1e-9;
    for frame in out.chunks_mut(channels) {
        // Whole frames still to skip (a slow device rate, or a queue that ran dry mid-step) go
        // first, so the interpolation never reaches past the next frame.
        while s.frac >= 1.0 && s.queue.len() >= 2 {
            pop_frame(s);
            s.frac -= 1.0;
        }
        let frames = s.queue.len() / 2;
        // Linear resampling looks one frame ahead.
        if frames < if same_rate { 1 } else { 2 } || s.frac >= 1.0 {
            if s.running && frames == 0 {
                s.underruns += 1;
                // The meter hears the gap too, so the bars fall instead of freezing.
                s.meter.push(0.0);
            }
            frame.fill(0.0);
            continue;
        }
        let t = s.frac as f32;
        let (l, r) = if same_rate {
            (s.queue[0], s.queue[1])
        } else {
            (s.queue[0] * (1.0 - t) + s.queue[2] * t, s.queue[1] * (1.0 - t) + s.queue[3] * t)
        };
        match channels {
            1 => frame[0] = (l + r) * 0.5,
            _ => {
                frame[0] = l;
                frame[1] = r;
                frame[2..].fill(0.0);
            }
        }
        s.frac += step;
        if s.frac >= 1.0 {
            pop_frame(s);
            s.frac -= 1.0;
        }
    }
}

/// The front frame leaves the queue for the meter.
fn pop_frame(s: &mut Shared) {
    let (a, b) = (s.queue.pop_front().unwrap_or(0.0), s.queue.pop_front().unwrap_or(0.0));
    s.meter.push((a + b) * 0.5);
    s.played += 1;
}

/// Whether at least one window that renders the progress bar / aura is currently visible.
fn meter_visible(app: &AppHandle) -> bool {
    let main_up = app
        .get_window("main")
        .is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
    if main_up {
        return true;
    }
    app.get_webview_window(crate::mini::LABEL).is_some_and(|w| w.is_visible().unwrap_or(false))
}

/// Reads the meter 30 times a second while sound plays and a window is visible, sending levels to
/// the UI; one silent frame when sound stops so the bars fall.
fn spawn_reader(app: AppHandle, shared: Arc<Mutex<Shared>>, alive: Arc<AtomicBool>, volume: Box<dyn VolumeGetter + Send>) {
    thread::spawn(move || {
        let mut was_running = false;
        let mut logged = Instant::now();
        let mut scratch = MeterScratch::new();
        let mut snap = Meter::new();
        while alive.load(Ordering::Relaxed) {
            thread::sleep(FRAME_EVERY);
            let visible = meter_visible(&app);
            let (has_snap, running, underruns) = {
                let Ok(mut s) = shared.lock() else { return };
                let u = std::mem::take(&mut s.underruns);
                let copy = s.running && visible;
                if copy {
                    snap.ring.copy_from_slice(&s.meter.ring);
                    snap.at = s.meter.at;
                }
                (copy, s.running, u)
            };
            if underruns > 0 && logged.elapsed() >= Duration::from_secs(1) {
                // Frames the device asked for while the queue was empty: a gap you can hear.
                log::warn!("[output] underrun: {underruns} frames of silence");
                logged = Instant::now();
            }
            if has_snap {
                let frame = snap.frame_into(volume.attenuation_factor(), RECENT, &mut scratch);
                let _ = app.emit("audio-meter", frame);
            } else if !running && was_running && visible {
                let _ = app.emit("audio-meter", Frame::default());
            }
            was_running = running;
        }
    });
}

impl Drop for OutputSink {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Relaxed);
    }
}

impl Sink for OutputSink {
    // Start and stop never return an error: librespot answers one with exit(1), closing the app.
    // A device that fails is kept in `failed`, and the next write returns that instead, which
    // librespot answers with a pause.
    fn start(&mut self) -> SinkResult<()> {
        let played = self.stream.play();
        if let Ok(mut s) = self.shared.lock() {
            s.running = true;
            if let Err(e) = &played {
                log::warn!("[output] could not start: {e}");
                s.failed = Some(e.to_string());
            }
        }
        Ok(())
    }

    fn stop(&mut self) -> SinkResult<()> {
        // Let what is queued play out, as rodio's sink does, then pause the device.
        let until = Instant::now() + DRAIN_MAX;
        while Instant::now() < until && self.shared.lock().map(|s| s.queue.len() > 2).unwrap_or(false) {
            thread::sleep(Duration::from_millis(5));
        }
        if let Ok(mut s) = self.shared.lock() {
            s.running = false;
            s.queue.clear();
            s.frac = 0.0;
        }
        if let Err(e) = self.stream.pause() {
            log::warn!("[output] could not pause: {e}");
        }
        Ok(())
    }

    fn write(&mut self, packet: AudioPacket, converter: &mut Converter) -> SinkResult<()> {
        let samples = packet.samples().map_err(|e| sink_error(e.to_string()))?;
        let samples = converter.f64_to_f32(samples);
        // Wait while the device has enough queued: the player must not decode far ahead. A device
        // that failed, or stopped taking sound, ends the wait with an error.
        let mut seen = (u64::MAX, Instant::now());
        loop {
            {
                let mut s = self.shared.lock().map_err(|_| sink_error("lock poisoned"))?;
                if try_queue(&mut s, &samples).map_err(sink_error)? {
                    return Ok(());
                }
                if s.played != seen.0 {
                    seen = (s.played, Instant::now());
                } else if seen.1.elapsed() >= STALL_MAX {
                    return Err(sink_error("the device stopped taking sound"));
                }
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(hz: f32, secs: f32, amp: f32) -> Vec<f64> {
        let n = (SAMPLE_RATE as f32 * secs) as usize;
        (0..n)
            .flat_map(|i| {
                let v = (amp * (2.0 * std::f32::consts::PI * hz * i as f32 / SAMPLE_RATE as f32).sin()) as f64;
                [v, v]
            })
            .collect()
    }

    fn loudest(f: &Frame) -> usize {
        (0..BANDS).max_by(|a, b| f.bands[*a].total_cmp(&f.bands[*b])).unwrap()
    }

    fn shared() -> Shared {
        Shared { queue: VecDeque::new(), frac: 0.0, meter: Meter::new(), running: true, underruns: 0, played: 0, failed: None }
    }

    #[test]
    fn a_low_tone_lands_low_and_a_high_tone_lands_high() {
        let mut m = Meter::new();
        let low = m.feed(&sine(80.0, 0.1, 0.8), 1.0);
        let mut m = Meter::new();
        let high = m.feed(&sine(6000.0, 0.1, 0.8), 1.0);
        assert!(loudest(&low) <= BANDS / 5, "80 Hz should be in the first bands");
        assert!(loudest(&high) >= BANDS * 2 / 3, "6 kHz should be in the top bands");
        assert!(low.bands[loudest(&low)] > 0.85, "a loud tone should read near full scale");
    }

    #[test]
    fn the_volume_is_taken_back_out() {
        let mut m = Meter::new();
        let full = m.feed(&sine(440.0, 0.1, 0.5), 1.0);
        let mut m = Meter::new();
        let quiet: Vec<f64> = sine(440.0, 0.1, 0.5).iter().map(|s| s * 0.1).collect();
        let back = m.feed(&quiet, 0.1);
        assert!((full.peak - back.peak).abs() < 0.01, "{} vs {}", full.peak, back.peak);
    }

    #[test]
    fn silence_reads_as_nothing() {
        let mut m = Meter::new();
        let f = m.feed(&vec![0.0; 4096], 1.0);
        assert_eq!(f.peak, 0.0);
        assert!(f.bands.iter().all(|b| *b == 0.0));
    }

    #[test]
    fn at_the_same_rate_the_sound_passes_unchanged() {
        let mut s = shared();
        s.queue.extend([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
        let mut out = vec![0.0; 6];
        fill(&mut s, &mut out, 2, 1.0);
        assert_eq!(out, vec![0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
        assert!(s.queue.is_empty());
        assert_eq!(s.underruns, 0);
    }

    #[test]
    fn resampling_to_48k_keeps_the_pitch_and_the_level() {
        // One second of 1 kHz at 44.1 kHz, played at 48 kHz: 48000 frames of the same tone.
        let mut s = shared();
        s.queue.extend(sine(1000.0, 1.0, 0.5).iter().map(|v| *v as f32));
        let step = SAMPLE_RATE as f64 / 48_000.0;
        let mut out = vec![0.0; 47_000 * 2];
        fill(&mut s, &mut out, 2, step);
        let left: Vec<f32> = out.iter().step_by(2).copied().collect();
        let crossings = left.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
        // 47000 frames at 48 kHz is 0.979 s: about 979 cycles.
        assert!((975..=983).contains(&crossings), "{crossings} cycles");
        let peak = left.iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.49 && peak <= 0.5, "peak {peak}");
    }

    #[test]
    fn an_empty_queue_while_playing_counts_as_a_gap() {
        let mut s = shared();
        let mut out = vec![1.0; 8];
        fill(&mut s, &mut out, 2, 1.0);
        assert!(out.iter().all(|v| *v == 0.0));
        assert_eq!(s.underruns, 4);
        s.running = false;
        fill(&mut s, &mut out, 2, 1.0);
        assert_eq!(s.underruns, 4, "stopped, silence is not a gap");
    }

    #[test]
    fn the_meter_hears_what_was_played() {
        let mut s = shared();
        s.queue.extend(sine(80.0, 0.1, 0.8).iter().map(|v| *v as f32));
        let mut out = vec![0.0; 4410 * 2];
        fill(&mut s, &mut out, 2, 1.0);
        let f = s.meter.frame(1.0, RECENT);
        assert!(loudest(&f) <= BANDS / 5 && f.peak > 0.7, "{f:?}");
    }

    #[test]
    fn a_slow_device_never_reaches_past_the_next_frame() {
        // 22.05 kHz device: two source frames per output frame. The queue runs dry mid-step,
        // then refills; the next output must still lie between two real samples.
        let mut s = shared();
        s.queue.extend([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
        let mut out = vec![0.0; 2 * 4];
        fill(&mut s, &mut out, 2, 2.0);
        s.queue.extend([1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, -1.0]);
        let mut out = vec![0.0; 2 * 3];
        fill(&mut s, &mut out, 2, 2.0);
        assert!(s.frac < 1.0, "frac {}", s.frac);
        assert!(out.iter().all(|v| v.abs() <= 1.0), "{out:?}");
    }

    #[test]
    fn a_gap_brings_the_meter_down() {
        let mut s = shared();
        s.queue.extend(sine(80.0, 0.1, 0.8).iter().map(|v| *v as f32));
        let mut out = vec![0.0; 4410 * 2];
        fill(&mut s, &mut out, 2, 1.0);
        assert!(s.meter.frame(1.0, RECENT).peak > 0.7);
        let mut out = vec![0.0; 2 * RECENT];
        fill(&mut s, &mut out, 2, 1.0);
        assert_eq!(s.meter.frame(1.0, RECENT).peak, 0.0, "the last frame's worth of sound was a gap");
    }

    #[test]
    fn a_failed_device_refuses_sound_instead_of_waiting() {
        let mut s = shared();
        assert_eq!(try_queue(&mut s, &[0.1, 0.1]), Ok(true));
        s.queue.extend(std::iter::repeat_n(0.0, QUEUE_MAX));
        assert_eq!(try_queue(&mut s, &[0.1, 0.1]), Ok(false), "full: wait");
        s.failed = Some("device unplugged".into());
        assert!(try_queue(&mut s, &[0.1, 0.1]).is_err(), "failed: give up");
    }

    #[test]
    fn measuring_is_cheap() {
        let mut m = Meter::new();
        m.feed(&sine(440.0, 0.1, 0.5), 0.7);
        let t = Instant::now();
        for _ in 0..300 {
            m.frame(0.7, RECENT);
        }
        let per = t.elapsed().as_micros() as f64 / 300.0;
        // 30 frames a second: each must take a tiny share of its 33 ms.
        assert!(per < 33_000.0 * 0.05, "{per} us per frame");
    }
}
