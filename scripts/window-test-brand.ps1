# The brand and the accent in the places the other sections pass by: the logo of the build under
# test (Dev or official), the Dev mark in the title bar, the player with a pink cover (the accent on
# the cover's own colours), a selected song, a focus ring, Settings > About and the mini player's
# own window. Dot-sourced by window-test.ps1 (Screens "brand"): it uses that file's Eval, Send,
# WaitFor, Reload, Check, SetSize, SetTheme, PageShot, Force, RailJs, FakeCover, FakePlayingCfg,
# FakePlaying and $RAIL, and keeps its rule (no real mouse, key or focus; the app on its own
# desktop; nothing plays). The mini player opens for real (mini_player_open, a window on the test
# desktop) and is closed by mini_player_close before the section ends.
#
# Captures go to <Out>\brand, the numbers to the checks: the colours as the page resolves them.

$script:brandJs = @'
(() => {
  const q = (s) => document.querySelector(s);
  const cs = (e, p) => (e ? getComputedStyle(e, p || null) : null);
  const probe = (val) => { const i = document.createElement('i'); i.style.color = val; document.body.appendChild(i); const v = getComputedStyle(i).color; i.remove(); return v; };
  const lum = (c) => { const n = (String(c).match(/[\d.]+/g) || []).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return n.length < 3 ? null : 0.2126 * n[0] + 0.7152 * n[1] + 0.0722 * n[2]; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); if (x === null || y === null) return null; return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 10) / 10; };
  const logo = q('.topbar .brand .app-logo'), name = q('.topbar .brand-name');
  const play = q('.playerbar .pb-play'), fill = q('.playerbar .progress .slider-fill'), page = q('.main .play-button');
  const sel = q('.main .track-row.selected'), check = q('.main .track-row.selected .row-check');
  const on = q('.playerbar .icon-btn.on');
  return {
    dev: document.documentElement.classList.contains('dev'),
    theme: document.documentElement.dataset.theme,
    accent: probe('var(--accent)'), bg: probe('var(--bg)'),
    accentOnBg: ratio(probe('var(--accent)'), probe('var(--bg)')),
    logo: logo ? (cs(logo).backgroundImage.match(/logo[-\w]*\.png/) || [cs(logo).backgroundImage.slice(-30)])[0] : null,
    name: name ? name.innerText : null,
    devMark: cs(q('.topbar .brand'), '::after') ? cs(q('.topbar .brand'), '::after').content : null,
    favicon: (q('link[rel="icon"]') || {}).href ? q('link[rel="icon"]').href.split('/').pop() : null,
    play: play ? { bg: cs(play).backgroundColor, fg: cs(play).color, ratio: ratio(cs(play).backgroundColor, cs(play).color) } : null,
    fill: fill ? cs(fill).backgroundColor : null,
    pagePlay: page ? { bg: cs(page).backgroundColor, fg: cs(page).color, ratio: ratio(cs(page).backgroundColor, cs(page).color) } : null,
    selected: sel ? { bg: cs(sel).backgroundColor, border: cs(sel).borderTopColor, shadow: cs(sel).boxShadow, check: check ? cs(check).backgroundColor : null } : null,
    on: on ? { dot: cs(on, '::after').backgroundColor } : null,
  };
})()
'@

# The account's own library on screen (its playlist names, songs, covers, avatar) is swapped for
# test text and a grey square before each capture: the captures go into reports.
$script:brandScrub = @'
(() => {
  let n = 0;
  const grey = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#55525c"/></svg>');
  const boxes = document.querySelectorAll('.sidebar .side-leaf, .sidebar .side-pin, .sidebar .side-pin-big, .main .track-row:not(.track-head), .avatar-btn, .rail .side-pin');
  for (const b of boxes) {
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) if (t.nodeValue.trim() && !/^[\d:.,\s]+$/.test(t.nodeValue)) { t.nodeValue = 'Item de teste ' + (++n); }
    b.querySelectorAll('img').forEach((i) => { i.src = grey; i.srcset = ''; });
    b.querySelectorAll('[style*="background-image"]').forEach((e) => { e.style.backgroundImage = 'url("' + grey + '")'; });
  }
  return n;
})()
'@

function BrandRun {
  "--- brand: logo, Dev mark, accent, selection, focus, About, mini player"
  $bd = Join-Path $Out "brand"
  New-Item -ItemType Directory -Force $bd | Out-Null
  function BJ([string]$expr) { Eval "JSON.stringify($expr)" | ConvertFrom-Json }
  function BCheck { Check @args | Out-Host }
  function Scrub { Eval $script:brandScrub | Out-Null }
  $keptCovers = $script:fakeCovers
  # A pink and magenta cover: the accent over the cover's own colours, the case most likely to blend.
  $script:fakeCovers = @((FakeCover "#ff4fae" "#7a0a4a"), (FakeCover "#1fb6a6" "#203a8f"))
  try {
    SetSize 1280 800
    Reload (FakePlayingCfg "pt" "simple" @{ sidebarCollapsed = "0"; panel = $null; playerLyrics = "both" }) ".rail"
    $heard = FakePlaying @{}
    BCheck "brand" "fake player wired" ($heard -eq 2) "listeners that heard it: $heard"
    Eval "(() => { const b = document.querySelector('.playerbar .pb-shuffle') || document.querySelectorAll('.playerbar .pb-buttons > button')[0]; b.classList.add('on'); return true; })()" | Out-Null
    foreach ($theme in "dark", "light") {
      SetTheme $theme
      $b = BJ $script:brandJs
      BCheck "brand" "$theme logo of this build" ($b.logo -match $(if ($b.dev) { '^logo-dev[-.]' } else { '^logo-(?!dev)' })) "dev $($b.dev), logo $($b.logo), favicon $($b.favicon)"
      BCheck "brand" "$theme title bar" ($b.name -match "Quackify" -and (-not $b.dev -or $b.devMark -match "DEV")) "name '$($b.name)', Dev mark $($b.devMark)"
      BCheck "brand" "$theme accent on --bg, AA" ($b.accentOnBg -ge 4.5) "accent $($b.accent) on $($b.bg): $($b.accentOnBg):1"
      BCheck "brand" "$theme player play" ($b.play -and $b.play.ratio -ge 4.5) "play $($b.play.bg) / $($b.play.fg) $($b.play.ratio):1, progress fill $($b.fill), shuffle dot $($b.on.dot)"
      Scrub; PageShot "brand\player-$theme" | Out-Null
    }
    SetTheme "dark"
    # A song selected in Liked Songs (a ctrl+click, the list's own selection), then a focus ring.
    Eval (RailJs $RAIL.liked) | Out-Null
    if (WaitFor "document.querySelectorAll('.main .track-row:not(.track-head)').length > 4" 25) {
      Start-Sleep -Milliseconds 1200
      Eval "(() => { const r = document.querySelectorAll('.main .track-row:not(.track-head)')[2]; r.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })); return true; })()" | Out-Null
      Start-Sleep -Milliseconds 500
      foreach ($theme in "dark", "light") {
        SetTheme $theme
        $b = BJ $script:brandJs
        BCheck "brand" "$theme selected row" ([bool]$b.selected) "bg $($b.selected.bg), border $($b.selected.border), shadow $($b.selected.shadow), tick $($b.selected.check); page play $($b.pagePlay.bg) / $($b.pagePlay.fg) $($b.pagePlay.ratio):1"
        Scrub; PageShot "brand\selected-$theme" | Out-Null
      }
      SetTheme "dark"
      Eval "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))" | Out-Null
    } else { BCheck "brand" "Liked Songs reached" $false "no rows" }
    foreach ($theme in "dark", "light") {
      SetTheme $theme
      foreach ($f in @(".topbar-search", ".main .play-button")) {
        try {
          Force $f "focus-visible"
          $r = BJ "(() => { const e = document.querySelector('$f'); const s = getComputedStyle(e); return { style: s.outlineStyle, color: s.outlineColor, width: s.outlineWidth }; })()"
          BCheck "brand" "$theme focus ring $f" ($r.style -ne "none") "$($r.style) $($r.width) $($r.color)"
        } catch { BCheck "brand" "$theme focus ring $f" $false "$_" }
      }
      Scrub; PageShot "brand\focus-$theme" | Out-Null
      foreach ($f in @(".topbar-search", ".main .play-button")) { try { Force $f $null } catch { } }
    }
    SetTheme "dark"
    # Settings > About: the logo and the line under it.
    Eval (RailJs $RAIL.settings) | Out-Null
    if (WaitFor "!!document.querySelector('.main .settings-about')" 20) {
      Eval "document.querySelector('.main .settings-about').scrollIntoView({ block: 'center' })" | Out-Null
      Start-Sleep -Milliseconds 700
      foreach ($theme in "dark", "light") { SetTheme $theme; Scrub; PageShot "brand\about-$theme" | Out-Null }
      SetTheme "dark"
    } else { BCheck "brand" "Settings About reached" $false "" }

    # The mini player: its own window, opened for real on the test desktop, the fake song sent to it.
    $main = $script:cdp; $mainRec = $script:recorderId
    Eval "window.__TAURI_INTERNALS__.invoke('mini_player_open').then(() => true, (e) => String(e))" | Out-Null
    $mini = $null
    for ($i = 0; $i -lt 20 -and -not $mini; $i++) {
      Start-Sleep -Milliseconds 700
      $targets = @()
      try { $raw = Invoke-RestMethod "http://127.0.0.1:$Port/json" -TimeoutSec 3; $targets = @($raw | ? { $_.type -eq "page" }) } catch { }
      foreach ($t in $targets) {
        $c = [Cdp]::new([string]$t.webSocketDebuggerUrl)
        $script:cdp = $c
        $label = $null
        try { $label = Eval "window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? null" } catch { }
        if ($label -eq "mini") { $mini = $c; break }
        $c.Dispose()
      }
      $script:cdp = $main
    }
    BCheck "brand" "mini player window" ([bool]$mini) ""
    if ($mini) {
      try {
        $script:cdp = $mini; $script:recorderId = $null; $script:root = $null
        Reload (FakePlayingCfg "pt" "simple" @{ playerLyrics = "both" }) ".mini"
        $heard = FakePlaying @{}
        $m = BJ "(() => { const p = document.querySelector('.mini-play'); const f = document.querySelector('.mini .progress .slider-fill'); const s = p && getComputedStyle(p); return { heard: $heard, play: s ? s.backgroundColor + ' / ' + s.color : null, fill: f ? getComputedStyle(f).backgroundColor : null, logo: !!document.querySelector('.mini-logo') }; })()"
        BCheck "brand" "mini player drawn" ($m.heard -ge 1) "heard $($m.heard), play $($m.play), progress fill $($m.fill)"
        foreach ($theme in "dark", "light") { SetTheme $theme; PageShot "brand\mini-$theme" | Out-Null }
      } finally {
        $mini.Dispose()
        $script:cdp = $main; $script:recorderId = $mainRec; $script:root = $null
        Eval "window.__TAURI_INTERNALS__.invoke('mini_player_close').then(() => true, () => false)" | Out-Null
      }
    }
  } finally {
    $script:fakeCovers = $keptCovers
  }
}
