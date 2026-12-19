// Run after npm run build with PLAYWRIGHT_CORE pointing at a playwright-core install.
// This exercises the built UI in Edge without opening a Spotify session or a Tauri profile.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
const dist = fileURLToPath(new URL("../dist/", import.meta.url));

function demoPlayer() {
  const calls = window.calls = [];
  const callbacks = {};
  let id = 0;
  const songs = Array.from({ length: 5 }, (_, i) => ({
    uri: "spotify:track:" + i, name: "Track " + i,
    artists: [{ name: "Artist", uri: "spotify:artist:1" }],
    album: { name: "Album", uri: "spotify:album:1" },
    image: "/favicon.png", duration_ms: 200000,
  }));
  localStorage.setItem("lang", "pt");
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    callbacks, convertFileSrc: s => s,
    transformCallback(fn) { callbacks[++id] = fn; return id; },
    unregisterCallback(key) { delete callbacks[key]; },
    async invoke(command, args = {}) {
      calls.push([command, args]);
      switch (command) {
        case "plugin:event|listen": return args.handler;
        case "plugin:app|identifier": return "quackify.dev";
        case "settings_get": return { settings: { progress_mode: "simple" } };
        case "spotify_restore": return { logged_in: true, username: "demo", profile: { display_name: "Test" } };
        case "spotify_player_state": return {
          connect: {
            recovery: null, local_device_id: "local", active_device_id: "local",
            devices: [{ id: "local", name: "Demo", is_local: true, is_active: true, volume: 0.65 }],
            playback: {
              track_uri: songs[0].uri, is_playing: false, position_ms: 10000, duration_ms: 200000,
              shuffle: false, repeat: "off", prev_tracks: [],
              next_tracks: songs.slice(1).map((s, i) => ({ uri: s.uri, uid: "next" + i, provider: "queue" })),
            },
          },
          now_playing: songs[0],
        };
        case "spotify_tracks": return songs.filter(s => args.uris.includes(s.uri));
        case "spotify_query": return { home: { greeting: { transformedLabel: "Home" } }, lookup: [{ data: { saved: false } }] };
        default: return command.startsWith("plugin:") ? false : null;
      }
    },
  };
}

const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage({ locale: "pt-BR", reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.addInitScript(demoPlayer);
  const origin = "https://quackify.invalid";
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (url.origin !== origin || !path.startsWith(resolve(dist) + sep)) return route.abort();
    return route.fulfill({ path });
  });

  for (const [width, height] of [[960, 620], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    await page.goto(origin);
    await page.locator(".record-play").waitFor();
    await page.evaluate(() => document.fonts.ready);
    const tabs = page.locator(".music-nav .tabs button");
    assert.deepEqual(await tabs.allTextContents(), ["Início", "Buscar", "Biblioteca"]);
    assert.equal(await page.locator(".rail").count(), 0);
    const sleeve = page.locator(".sleeve");
    await sleeve.hover();
    assert.equal(await sleeve.locator(".vinyl").count(), 0);
    assert.equal(await sleeve.locator(".cover").count(), 1);
    const bounds = await page.evaluate(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const art = box(".sleeve .cover");
      const stage = box(".record-stage");
      return [
        art.left >= box(".record-copy").right && art.right <= stage.right,
        art.top >= stage.top && art.bottom <= stage.bottom,
        box(".brand").right <= box(".music-nav").left,
        box(".music-nav").right <= box(".avatar-btn").left,
        box(".main").bottom <= box(".playerbar").top,
        document.documentElement.scrollWidth <= innerWidth,
      ];
    });
    assert.ok(bounds.every(Boolean), "Overlapping controls at " + width);

    await page.locator(".record-play").click();
    await page.waitForFunction(() => window.calls.some(([cmd]) => cmd === "spotify_resume"));
    await page.locator(".record-next button").nth(2).click();
    await page.waitForFunction(() => window.calls.some(([cmd, args]) => cmd === "spotify_skip_to" && args.uid === "next2"));
    await page.locator(".record-heading button").click();
    await page.locator(".queue-close").click();
    await page.keyboard.press("Control+b");
    await page.locator(".library-pop .sidebar").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".library-pop").waitFor({ state: "hidden" });
    await tabs.nth(2).click();
    await page.locator(".sidebar-title").click();
    await page.locator(".library-pop").waitFor({ state: "hidden" });
    await tabs.first().click();
    await tabs.nth(1).click();
    await page.locator(".palette-backdrop").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".palette-backdrop").waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
    console.log("Fita navigation passed at " + width);
  }
} finally {
  await browser.close();
}
