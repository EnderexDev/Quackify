// The player's progress bar, in the three modes of Settings: Simple (the line), Wave (the song's
// waveform in thin bars, the played part white) and Live (thin bars across the whole bar that
// move with the sound, the lows in the middle, tapering to dots at the ends). Wave and Live draw
// on a canvas over the slider, which still takes the clicks and drags. While another device
// plays, it is Simple: Quackify does not hear that device's sound.
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { level, meterNow, onMeter, type ProgressMode } from "../state/meter";
import { liveFps } from "../state/prefs";
import { Slider } from "./Slider";

/** Bars of a waveform, across the whole song. */
const WAVE_BINS = 120;
const WAVE_PREFIX = "wave:";
/** Starts a saved waveform measured from the whole file (not learned while playing). */
const WAVE_FULL = "~";
const WAVE_INDEX = "waveIndex";
/** Songs whose waveform is kept; the least recently played goes first. */
const WAVE_KEEP = 300;
/** Wave: a saved bar counts as this many readings, so a new play refines it without wiping it. */
const WAVE_SAVED_WEIGHT = 4;
/** Wave: past this many readings a bar keeps learning, but slowly. */
const WAVE_MAX_WEIGHT = 40;
/** Live: about one bar every this many pixels, mirrored around the middle. */
const LIVE_PITCH = 5;
/** Live: a bar rises at once and falls by this share every 60th of a second (about 300 ms to
 * nothing), whatever the frame rate. */
const LIVE_FALL = 0.82;
/** The 60th of a second the Live bars' fall and drift are counted in, in ms. */
const LIVE_TICK = 1000 / 60;
/**
 * Live: each band is read against its own recent quietest and loudest (they drift back towards
 * the band by this much every 60th of a second, about 5 s to forget), since the lows sit around
 * 0.6 on the meter and the highs around 0.2.
 */
const LIVE_ADAPT = 0.0015;
/** Live: a band whose loudest stays under this is silence (the top octave of many songs). */
const LIVE_QUIET = 0.08;

/** What has played: the accent, read from the bar's panel (tokens.css pins the dark pink on the
 * player bar, the mini player and the cinema); this when there is none. */
const PLAYED = "#ff68b5";
const AHEAD = "rgba(255, 255, 255, 0.32)";

/** `version` goes up with every change to `bins`, so the drawing knows when to redraw. */
type Wave = { uri: string; bins: Float32Array; weight: Float32Array; dirty: boolean; version: number; topVersion: number; top: number };

export function ProgressBar({
  uri,
  duration,
  position,
  playing,
  mode,
  disabled,
  onSeek,
}: {
  uri: string | null;
  duration: number;
  position: () => number;
  playing: boolean;
  mode: ProgressMode;
  disabled: boolean;
  onSeek: (ms: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  // Read by the drawing loop, which outlives renders.
  const live = useRef({ position, duration, playing });
  live.current = { position, duration, playing };
  // Live: the frames a second chosen in Settings, read by the loop.
  const fps = liveFps.use();
  const fpsRef = useRef(fps);
  fpsRef.current = fps;
  // Asks the drawing loop for a frame when it is asleep (see below). Every render may have moved
  // something: where the song is, playing or paused.
  const wake = useRef<() => void>(() => {});
  useEffect(() => wake.current());

  // The waveform of the song playing. A song's whole waveform is measured from its file before it
  // plays (Rust waveform.rs, once, then kept), so the bar only lights up as the song goes. Until
  // it arrives, or for an episode, or if it fails, the bar learns it while playing: each bar the
  // average loudness of its stretch, saved every few seconds and when the window closes.
  const wave = useRef<Wave | null>(null);
  useEffect(() => {
    if (mode !== "wave" || !uri) {
      // Nothing playing: no waveform left from the song before.
      wave.current = null;
      return;
    }
    const { bins, full } = loadWave(uri);
    const w: Wave = { uri, bins, weight: bins.map((v) => (v > 0 ? WAVE_SAVED_WEIGHT : 0)), dirty: false, version: 0, topVersion: -1, top: 0 };
    wave.current = w;
    let whole = full;
    if (!whole && uri.startsWith("spotify:track:"))
      invoke<number[]>("spotify_waveform", { uri }).then(
        (rms) => {
          if (wave.current !== w || rms.length !== WAVE_BINS) return;
          // Same scale as the bars learned while playing.
          rms.forEach((r, i) => (w.bins[i] = r > 0 ? Math.max(1 / 35, level(r, -36, -6)) : 0));
          whole = true;
          w.version++;
          w.dirty = false;
          saveWave(uri, w.bins, true);
          wake.current();
        },
        (e) => console.warn("waveform not measured", uri, e),
      );
    const flush = () => {
      if (!w.dirty) return;
      saveWave(w.uri, w.bins);
      w.dirty = false;
    };
    const off = onMeter((f) => {
      const { position, duration, playing } = live.current;
      if (whole || !playing || !duration || f.rms <= 0) return;
      const ratio = position() / duration;
      if (!Number.isFinite(ratio)) return;
      const i = Math.max(0, Math.min(WAVE_BINS - 1, Math.floor(ratio * WAVE_BINS)));
      // Music sits between about -36 and -6 dB; the drawing stretches each song to its own range.
      const v = level(f.rms, -36, -6);
      const n = Math.min(w.weight[i], WAVE_MAX_WEIGHT);
      w.bins[i] = (w.bins[i] * n + v) / (n + 1);
      w.weight[i] = n + 1;
      w.dirty = true;
      w.version++;
    });
    const timer = window.setInterval(flush, 15000);
    window.addEventListener("beforeunload", flush);
    return () => {
      off();
      clearInterval(timer);
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, [mode, uri]);

  // The drawing loop, only in Wave and Live. It draws only when something changed (where the
  // song is, the size, the waveform, the sound), and it asks for frames only while something can
  // change: sound in Live, the song going in Wave. Otherwise it sleeps until a meter frame, a
  // render or a resize wakes it; awake for nothing, it ran 165 times a second (about 5% of a
  // core, 23/10/26). The browser stops it while the window is hidden.
  useEffect(() => {
    if (mode === "simple") return;
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    const playedColor = getComputedStyle(c).getPropertyValue("--accent").trim() || PLAYED;
    let heights = new Float32Array(0);
    const range = { lo: new Float32Array(0), hi: new Float32Array(0), out: new Float32Array(0) };
    let sounding = false;
    // What the canvas shows now: a Wave frame's inputs, or "idle" for a cleared Live bar.
    let shown = "";
    let raf = 0;
    // Live: when the last frame was drawn, and when the next one is due at the chosen rate.
    let drawnAt = 0;
    let dueAt = 0;
    /** Draws what changed; whether the next frame may show something new. */
    const draw = (): boolean => {
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = c.clientHeight;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        // Resizing clears the canvas.
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
        shown = "";
      }
      const { position, duration, playing } = live.current;
      const played = duration ? Math.min(1, position() / duration) * w : 0;
      if (mode === "wave") {
        const wv = wave.current;
        const inputs = `${Math.round(played * 2)}:${wv?.uri ?? ""}:${wv?.version ?? 0}`;
        if (inputs !== shown) {
          shown = inputs;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, w, h);
          drawWave(ctx, w, h, played, wv, playedColor);
        }
        return playing;
      }
      const half = Math.max(8, Math.floor(w / LIVE_PITCH / 2));
      if (heights.length !== half) heights = new Float32Array(half);
      const now = performance.now();
      const rate = fpsRef.current;
      if (rate !== "screen") {
        // A frame early by up to 3 ms still counts, so 60 on a 165 Hz screen averages 60.
        if (now < dueAt - 3) return true;
        const gap = 1000 / Number(rate);
        dueAt = now - dueAt > gap ? now + gap : dueAt + gap;
      }
      // The fall and the drift go by the time passed, so every rate moves the same; after a
      // sleep the bars just start from where the sound is.
      const ticks = drawnAt ? Math.min(6, (now - drawnAt) / LIVE_TICK) : 1;
      const bands = normalize(playing ? meterNow().bands : null, range, ticks);
      if (!bands && shown === "idle") {
        drawnAt = 0;
        return false;
      }
      drawnAt = now;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const loud = drawLive(ctx, w, h, played, heights, bands, ticks, playedColor);
      shown = loud ? "" : "idle";
      // While there is sound the bars are the bar; without it, the line comes back.
      if (loud !== sounding) {
        sounding = loud;
        box.current?.classList.toggle("sounding", loud);
      }
      return true;
    };
    const frame = () => {
      raf = 0;
      if (draw()) raf = requestAnimationFrame(frame);
    };
    wake.current = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };
    const offMeter = mode === "live" ? onMeter(() => wake.current()) : () => {};
    // The device pixels too, so moving to a screen of another scale redraws it sharp.
    const resized = new ResizeObserver(() => wake.current());
    resized.observe(c, { box: "device-pixel-content-box" });
    frame();
    return () => {
      cancelAnimationFrame(raf);
      wake.current = () => {};
      offMeter();
      resized.disconnect();
      box.current?.classList.remove("sounding");
    };
  }, [mode]);

  return (
    <div className={`progress progress-${mode}`} ref={box}>
      {mode !== "simple" && <canvas ref={canvas} className="progress-canvas" aria-hidden />}
      <Slider value={duration ? position() / duration : 0} onCommit={(f) => onSeek(f * duration)} disabled={disabled} />
    </div>
  );
}

/** Wave: how far under the song's loudest a bar can be and still show (about 25 dB of the 30 a bar's value spans). */
const WAVE_RANGE = 0.85;
/**
 * Wave: the curve over that range; above 1 it spreads out the small differences near the top.
 * Steeper made a song's quieter intro (6 to 10 dB under the rest) look like dots, the same as
 * silence and as stretches not heard yet.
 */
const WAVE_CURVE = 1.5;
/** Wave: the shortest heard bar, as a share of the height (an unheard one is a 2 px stub); only near silence gets it. */
const WAVE_MIN = 0.15;

function waveTop(wv: Wave | null): number {
  if (!wv) return 0;
  if (wv.topVersion === wv.version) return wv.top;
  const heard: number[] = [];
  for (let i = 0; i < wv.bins.length; i++) {
    const v = wv.bins[i];
    if (v > 0) heard.push(v);
  }
  heard.sort((a, b) => a - b);
  wv.top = heard.length ? heard[Math.min(heard.length - 1, Math.floor(heard.length * 0.98))] : 0;
  wv.topVersion = wv.version;
  return wv.top;
}

/**
 * Thin bars as tall as the song is loud there, in decibels under the song's own loudest (its
 * 2% loudest stretch), with a curve that spreads out the top: a loud master varies a dB or two
 * after its intro, and that still shows, while a quieter intro stays near half the height
 * rather than vanishing. A short stub where it has not been heard yet.
 */
function drawWave(ctx: CanvasRenderingContext2D, w: number, h: number, played: number, wv: Wave | null, playedColor: string) {
  const bins = wv?.bins ?? null;
  const top = waveTop(wv);
  const step = w / WAVE_BINS;
  const bar = Math.max(1.5, step * 0.5);
  const mid = h / 2;
  const halfBar = bar / 2;
  // Batch played and ahead bars into two fills instead of 120 separate beginPath/fill calls.
  for (let pass = 0; pass < 2; pass++) {
    const wantPlayed = pass === 0;
    ctx.beginPath();
    for (let i = 0; i < WAVE_BINS; i++) {
      const x = i * step + (step - bar) / 2;
      if ((x + halfBar <= played) !== wantPlayed) continue;
      const v = bins ? bins[i] : 0;
      let bh = 2;
      if (v > 0) {
        const t = Math.min(1, Math.max(0, (v - (top - WAVE_RANGE)) / WAVE_RANGE));
        bh = Math.max(3, Math.max(WAVE_MIN, Math.pow(t, WAVE_CURVE)) * (h - 2));
      }
      ctx.roundRect(x, mid - bh / 2, bar, bh, Math.min(halfBar, bh / 2));
    }
    ctx.fillStyle = wantPlayed ? playedColor : AHEAD;
    ctx.fill();
  }
}

/** Each band as 0 to 1 between its own recent quietest and loudest; null without sound. */
function normalize(
  bands: number[] | null,
  range: { lo: Float32Array; hi: Float32Array; out: Float32Array },
  ticks: number,
): Float32Array | null {
  if (!bands) return null;
  let any = false;
  for (let i = 0; i < bands.length; i++) {
    if (bands[i] > 0) {
      any = true;
      break;
    }
  }
  if (!any) return null;
  if (range.lo.length !== bands.length) {
    range.lo = Float32Array.from(bands, (b) => Math.max(0, b - 0.1));
    range.hi = Float32Array.from(bands, (b) => b + 0.1);
    range.out = new Float32Array(bands.length);
  }
  const adapt = LIVE_ADAPT * ticks;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    const lo = Math.min(b, range.lo[i] + adapt);
    const hi = Math.max(b, range.hi[i] - adapt);
    range.lo[i] = lo;
    range.hi[i] = hi;
    range.out[i] = hi < LIVE_QUIET ? 0 : Math.min(1, Math.max(0, (b - lo) / Math.max(0.12, hi - lo)));
  }
  return range.out;
}

/**
 * Bars from the middle out, mirrored: the lows at the centre, the highs towards the ends, each
 * bar reading the band at its distance (in between, a blend of the two nearest). They taper
 * towards the ends and stand as dots while the sound is quiet. Returns whether any sound shows.
 */
function drawLive(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  played: number,
  heights: Float32Array,
  bands: Float32Array | null,
  /** 60ths of a second since the last frame. */
  ticks: number,
  playedColor: string,
): boolean {
  const half = heights.length;
  const step = w / (half * 2);
  const bar = Math.max(1.5, Math.min(2.5, step * 0.45));
  const halfBar = bar / 2;
  const mid = h / 2;
  const dot = 2.5 / (h - 2);
  let sound = false;
  if (bands) {
    for (let i = 0; i < bands.length; i++) {
      if (bands[i] > 0) {
        sound = true;
        break;
      }
    }
  }
  const fall = Math.pow(LIVE_FALL, ticks);
  let anyTall = sound;
  for (let k = 0; k < half; k++) {
    const d = k / (half - 1);
    let target = 0;
    if (sound) {
      const at = d * (bands!.length - 1);
      const a = Math.floor(at);
      const raw = bands![a] + (bands![Math.min(a + 1, bands!.length - 1)] - bands![a]) * (at - a);
      target = (0.1 + 0.9 * Math.pow(raw, 1.4)) * (1 - 0.5 * d * d);
    }
    const next = Math.max(target, heights[k] * fall);
    heights[k] = next;
    if (next >= 0.01) anyTall = true;
  }
  if (!anyTall) return false;
  const center = w / 2;
  const offset = (step - bar) / 2;
  for (let pass = 0; pass < 2; pass++) {
    const wantPlayed = pass === 0;
    ctx.beginPath();
    for (let k = 0; k < half; k++) {
      const bh = Math.max(dot, heights[k]) * (h - 2);
      const r = Math.min(halfBar, bh / 2);
      const y = mid - bh / 2;
      const xLeft = center - (k + 1) * step + offset;
      if ((xLeft + halfBar <= played) === wantPlayed) ctx.roundRect(xLeft, y, bar, bh, r);
      const xRight = center + k * step + offset;
      if ((xRight + halfBar <= played) === wantPlayed) ctx.roundRect(xRight, y, bar, bh, r);
    }
    ctx.fillStyle = wantPlayed ? playedColor : AHEAD;
    ctx.fill();
  }
  return true;
}

/** A waveform saved as one base-36 digit per bar; a song played again moves to the front of the kept ones. */
export function loadWave(uri: string): { bins: Float32Array; full: boolean } {
  const bins = new Float32Array(WAVE_BINS);
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(WAVE_PREFIX + uri);
  } catch {
    return { bins, full: false };
  }
  const full = !!saved?.startsWith(WAVE_FULL);
  if (full) saved = saved!.slice(WAVE_FULL.length);
  if (saved && saved.length === WAVE_BINS) {
    for (let i = 0; i < WAVE_BINS; i++) bins[i] = parseInt(saved[i], 36) / 35 || 0;
    keepRecent(uri);
    return { bins, full };
  }
  return { bins, full: false };
}

function saveWave(uri: string, bins: Float32Array, full = false) {
  const text = (full ? WAVE_FULL : "") + Array.from(bins, (v) => Math.round(Math.min(1, v) * 35).toString(36)).join("");
  try {
    localStorage.setItem(WAVE_PREFIX + uri, text);
    keepRecent(uri);
  } catch {
    // Storage full: the waveform is simply not kept.
  }
}

/** Puts `uri` first among the kept waveforms and drops the oldest past WAVE_KEEP. */
function keepRecent(uri: string) {
  let index: string[] = [];
  try {
    const parsed = JSON.parse(localStorage.getItem(WAVE_INDEX) ?? "[]");
    if (Array.isArray(parsed)) index = parsed.filter((u): u is string => typeof u === "string");
  } catch {}
  index = [uri, ...index.filter((u) => u !== uri)];
  try {
    for (const old of index.splice(WAVE_KEEP)) localStorage.removeItem(WAVE_PREFIX + old);
    localStorage.setItem(WAVE_INDEX, JSON.stringify(index));
  } catch {}
}
