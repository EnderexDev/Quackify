# What no single page section could see: every page of the new layout inside the final shell,
# side by side. Dot-sourced by window-test.ps1 (Screens "final"): it uses that file's Eval,
# WaitFor, Reload, Check, SetSize, SetTheme, PageShot, RailJs, FakePlayingCfg, FakePlaying,
# FakePlayRow and $RAIL, and keeps its rule (no real mouse, key or focus; the app on its own
# desktop; nothing plays).
#
# The page loads with the fake player (FakePlayingCfg): the player state and the lyrics are
# answered here, so no real song and no real lyrics reach the screen, and a made-up song plays.
# Pages are reached by clicks inside the page with the Dev account's own data. Every playback
# command is held back by the recorder, and GraphQL writes (save, follow, recent searches) by the
# guard below, which proves itself with a probe first.
#
# Checks, at 1280x800 (Your Library and the queue open) and at 960x620, in dark and light:
#   - no sideways overflow, no block outside the page column
#   - one title style (.kit-title: weight, font, colour, its dim part's colour) on every page
#   - pills one height everywhere
#   - one card look: no Card or TrackList with the card look inside a .kit-card with it too
#   - the accent only on what is playing, the main play button, the like heart, the player's play
#     and the song's progress, a selected row and the dot of a control that is on (Astra palette,
#     19/12/26)
#   - .search-tabs is a floating pill bar, not a band across the column
# And at 1280 dark: navigation by the rail, back and forward (title bar path, page, open icon),
# and a playing row (FakePlayRow) on a playlist, an album and Liked Songs. Captures for the
# report go to <Out>\final.

$FIN_HOLD_OPS = @("addToLibrary", "removeFromLibrary", "removeFromPlaylist", "moveItemsInPlaylist", "addToPlaylist",
  "saveRecentSearches", "removeRecentSearches", "followUsers", "unfollowUsers", "__finprobe")

$script:finGuard = @'
(() => {
  if (window.__finWrites) return true;
  const W = __OPS__;
  const writes = (window.__finWrites = []);
  const prev = window.fetch;
  const text = (b) => (typeof b === "string" ? b : b instanceof ArrayBuffer || ArrayBuffer.isView(b) ? new TextDecoder().decode(b) : "");
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (/^(?:https?:\/\/ipc\.localhost|ipc:\/\/localhost)\/spotify_query/.test(url)) {
      let op = null;
      try { op = JSON.parse(text(init && init.body)).op; } catch (e) { op = "__unreadable__"; }
      if (W.includes(op) || op === "__unreadable__") {
        writes.push(op);
        return Promise.resolve(new Response("null", { headers: { "Tauri-Response": "ok", "Content-Type": "application/json" } }));
      }
    }
    return prev(input, init);
  };
  return true;
})()
'@

# The audit of the window as drawn now. Colours are compared as resolved by the page: the accent
# is read through a probe element painted with var(--accent), never parsed from the token's text.
$script:finAudit = @'
(() => {
  const main = document.querySelector('.main'); const M = main.getBoundingClientRect();
  const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); };
  const nums = (c) => (String(c).match(/[\d.]+/g) || []).map(Number);
  const key = (c) => { const n = nums(c); return n.length >= 3 && (n.length < 4 || n[3] > 0) ? n.slice(0, 3).join(',') : null; };
  const probe = (prop, val, parent) => { const i = document.createElement('i'); i.style[prop] = val; i.style.position = 'absolute'; (parent || document.body).appendChild(i); const v = getComputedStyle(i)[prop]; i.remove(); return v; };
  const accent = key(probe('color', 'var(--accent)', main));
  const accentRoot = key(probe('color', 'var(--accent)'));
  const text = probe('color', 'var(--text)', main);
  const name = (e) => { const c = typeof e.className === 'string' ? e.className : (e.className && e.className.baseVal) || ''; return (c.trim() ? c.trim().split(/\s+/).slice(0, 2).join('.') : e.tagName.toLowerCase()); };
  const where = (e) => { const p = e.closest('.main, .rail, .topbar, .sidebar, .queue, .playerbar'); return p ? name(p).split('.')[0] : 'other'; };
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const isSvg = (e) => e instanceof SVGElement;
  // What paints in the accent: background, border, text, svg fill and stroke, outline, shadow, and
  // the ::before and ::after of each element.
  const paints = (e, s, pseudo) => {
    const out = [];
    if (key(s.backgroundColor) === accent) out.push('background');
    if (parseFloat(s.borderTopWidth) > 0 && key(s.borderTopColor) === accent) out.push('border');
    if (parseFloat(s.outlineWidth) > 0 && s.outlineStyle !== 'none' && key(s.outlineColor) === accent) out.push('outline');
    if ((pseudo ? s.content !== 'none' && s.content !== 'normal' && s.content !== '""' : ownText(e)) && key(s.color) === accent) out.push('text');
    if (!pseudo && isSvg(e)) { if (s.fill !== 'none' && key(s.fill) === accent) out.push('fill'); if (s.stroke !== 'none' && key(s.stroke) === accent) out.push('stroke'); }
    if (s.boxShadow !== 'none' && (s.boxShadow.match(/rgba?\([^)]*\)/g) || []).some((c) => key(c) === accent)) out.push('shadow');
    return out;
  };
  const kind = (e) => {
    if (e.closest('.track-row.current, .queue-row.current, .side-leaf.playing, .side-pin.playing, .side-pin-big.playing, .episode-row.current, .peek-track.current, .devices-now-name, .eq, .episode-play.on')) return 'playing';
    if (e.closest('.like-btn, .row-like, .pb-like, .save-heart, .pill-btn.liked, .like-burst') || (e.closest('svg.accent'))) return 'heart';
    if (e.closest('.play-button, .top-play')) return 'play';
    if (e.closest('.pb-play, .playerbar .progress')) return 'player';
    if (e.closest('.track-row.selected')) return 'selection';
    if (e.closest('.icon-btn.on')) return 'on';
    return 'other';
  };
  const hits = [];
  for (const e of document.querySelectorAll('.shell *')) {
    if (!vis(e)) continue;
    const s = getComputedStyle(e);
    const p = paints(e, s, false);
    for (const ps of ['::before', '::after']) { const q = getComputedStyle(e, ps); if (q.content && q.content !== 'none') paints(e, q, true).forEach((x) => p.push(ps + ' ' + x)); }
    if (!p.length) continue;
    const box = e.closest('button, a') || e;
    hits.push({ k: kind(e), n: where(e) + ' ' + name(box) + (box.getAttribute('aria-label') ? '[' + box.getAttribute('aria-label') + ']' : ''), p: p.join('+') });
  }
  const uniq = (a) => [...new Set(a)];
  const plays = uniq(hits.filter((h) => h.k === 'play').map((h) => h.n));
  // The page column: overflow, blocks outside it, titles, pills, card looks.
  const blocks = [...main.querySelectorAll('.kit-card, .tracklist, .kit-title, .page-pills, .shelf, .search-tabs, .card-grid, .category-grid, .view-head, .page-head, .artist-hero, .genre-band')]
    .filter((e) => vis(e) && !e.closest('.shelf-row'));
  const outside = blocks.filter((e) => { const b = e.getBoundingClientRect(); return b.left < M.left - 1 || b.right > M.right + 1; }).map(name).slice(0, 6);
  const titles = [...main.querySelectorAll('.kit-title')].filter(vis).map((t) => {
    const s = getComputedStyle(t); const d = t.querySelector('.kit-dim');
    return { n: name(t), art: !!t.closest('.genre-band, .artist-hero'), size: s.fontSize, weight: s.fontWeight, font: s.fontFamily.split(',')[0].trim(), color: s.color, dim: !!d && vis(d), dimColor: d ? getComputedStyle(d).color : null };
  });
  // Filter pills (a .kit-pill, and a .kit-seg as a whole: its buttons sit 3px inside it) apart
  // from the pill-shaped action buttons (.pill-btn: Like, Add to playlist, New playlist).
  const pills = [...main.querySelectorAll('.kit-pill, .kit-seg')].filter(vis).map((e) => [name(e), Math.round(e.getBoundingClientRect().height)]);
  const pillBtns = [...main.querySelectorAll('.pill-btn')].filter(vis).map((e) => [name(e), Math.round(e.getBoundingClientRect().height)]);
  const look = (e) => { const s = getComputedStyle(e); return s.boxShadow !== 'none' || (key(s.backgroundColor) !== null && nums(s.backgroundColor)[3] !== 0 && parseFloat(s.borderTopLeftRadius) >= 12 && parseFloat(s.borderTopWidth) > 0); };
  const doubled = [...main.querySelectorAll('.card, .tracklist, .kit-card')].filter(vis).filter((e) => {
    const outer = e.parentElement && e.parentElement.closest('.kit-card');
    return outer && main.contains(outer) && look(e) && look(outer);
  }).map((e) => name(e) + ' in ' + name(e.parentElement.closest('.kit-card'))).slice(0, 6);
  // The search kinds: a floating pill bar, never a band across the column.
  const tabs = document.querySelector('.main .search-tabs');
  let band = null;
  if (tabs && vis(tabs)) {
    const b = tabs.getBoundingClientRect(), s = getComputedStyle(tabs);
    const wideBg = []; for (let x = tabs; x && x !== main; x = x.parentElement) { const xs = getComputedStyle(x), xb = x.getBoundingClientRect(); if (xb.width >= M.width - 20 && (nums(xs.backgroundColor)[3] ?? 1) > 0 && key(xs.backgroundColor)) wideBg.push(name(x)); for (const ps of ['::before', '::after']) { const q = getComputedStyle(x, ps); if (q.content !== 'none' && key(q.backgroundColor) && xb.width >= M.width - 20) wideBg.push(name(x) + ps); } }
    band = { w: Math.round(b.width), col: Math.round(M.width), radius: s.borderTopLeftRadius, bg: s.backgroundColor, wide: wideBg };
  }
  // No blur inside the page column (04/12/26): every element under .main and its ::before and
  // ::after, shown or not. The panels outside it keep theirs: the rail always, the library and the
  // queue when they show.
  const inMain = [...main.querySelectorAll('*')];
  const blurred = [];
  for (const e of inMain) for (const ps of [null, '::before', '::after']) {
    const s = getComputedStyle(e, ps);
    if (ps && (!s.content || s.content === 'none')) continue;
    if (s.backdropFilter && s.backdropFilter !== 'none') blurred.push(name(e) + (ps || '') + ' ' + s.backdropFilter);
  }
  const panels = ['.rail', '.sidebar', '.queue'].map((q) => document.querySelector(q)).filter((e) => e && vis(e)).map((e) => [name(e), getComputedStyle(e).backdropFilter]);
  const blur = { n: inMain.length, inMain: blurred.slice(0, 6), panels };
  return {
    blur,
    crumb: ((document.querySelector('.topbar-crumb b') || {}).innerText || '').trim(),
    on: [...document.querySelectorAll('.rail .rail-item.on')].map((e) => e.getAttribute('aria-label')),
    accent, accentRoot, text, w: innerWidth,
    overflow: main.scrollWidth - main.clientWidth, doc: document.documentElement.scrollWidth - innerWidth, outside,
    titles, pills, pillBtns, doubled, band,
    other: uniq(hits.filter((h) => h.k === 'other').map((h) => h.n + ' (' + h.p + ')')),
    allowed: uniq(hits.filter((h) => h.k !== 'other').map((h) => h.k + ': ' + h.n)),
    plays,
  };
})()
'@

function FinalRun {
  "--- final: every page in the final shell"
  $finDir = Join-Path $Out "final"
  New-Item -ItemType Directory -Force $finDir | Out-Null
  $hold = $BLOCK_DRAG + $WINDOW_CMDS + $PLAY_CMDS
  $Cr = [char]0xED; $Cu = [char]0xFA; $Cc = [char]0xE7; $Co = [char]0xF5
  # What the title bar path names each page (TopBar pageName), in Portuguese.
  $CRUMB = @{ home = "In${Cr}cio"; explore = "Explorar"; genre = "Explorar"; search = "Buscar"; liked = "M${Cu}sicas Curtidas"; album = "$([char]0xC1)lbum"; playlist = "Playlist"; artist = "Artista"; settings = "Configura${Cc}${Co}es"; profile = "Perfil"; song = "M${Cu}sica"; podcast = "Podcast"; episode = "Epis$([char]0xF3)dio" }

  function FJ([string]$expr) { Eval "JSON.stringify($expr)" | ConvertFrom-Json }
  function FCheck { Check @args | Out-Host }
  function Guard {
    Eval ($script:finGuard.Replace("__OPS__", ($FIN_HOLD_OPS | ConvertTo-Json -Compress))) | Out-Null
    $held = [bool](Eval "(async () => { await window.__TAURI_INTERNALS__.invoke('spotify_query', { op: '__finprobe', variables: {}, locale: 'pt' }).catch(() => {}); return __finWrites.includes('__finprobe'); })()")
    if (-not $held) { FCheck "final" "write guard holds the probe" $false; throw "the write guard did not hold the probe op back: stopping before any click" }
    $held
  }
  function Mark { Eval "document.querySelectorAll('.main > *, .main .page, .main .page-head, .main .artist-hero').forEach((e) => e.setAttribute('data-fin-old', '1'))" | Out-Null }
  # Runs $js, then waits for $ready (a selector not marked old) to show; true when it did.
  function Go([string]$js, [string]$ready, [int]$s = 25, [switch]$Open) {
    if ($Open) { $ok = WaitFor "!!document.querySelector('$ready')" $s; Start-Sleep -Milliseconds 1200; return $ok }
    Mark
    Eval $js | Out-Null
    $ok = WaitFor "(() => { const e = document.querySelector('$ready'); return !!e && !e.closest('[data-fin-old]') && !e.hasAttribute('data-fin-old'); })()" $s
    Start-Sleep -Milliseconds 1200
    $ok
  }
  # From Liked Songs, an album with eight songs or more (a single has one): the rows' album links
  # are tried in turn, back to Liked Songs by the back arrow after each short one.
  function OpenAlbum {
    for ($i = 0; $i -lt 12; $i++) {
      if (-not (Go "document.querySelectorAll('.main .track-row:not(.track-head) .track-album a')[$i]?.click()" $NAV.album.ready)) { return $false }
      WaitFor "document.querySelectorAll('.main .track-row:not(.track-head)').length > 7" 6 | Out-Null
      if ([int](Eval "document.querySelectorAll('.main .track-row:not(.track-head)').length") -gt 7) { return $true }
      Go "document.querySelectorAll('.nav-arrows button')[0].click()" $NAV.liked.ready | Out-Null
      WaitFor "document.querySelectorAll('.main .track-row:not(.track-head)').length > $i" 10 | Out-Null
    }
    $false
  }
  $kind = "(re) => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => re.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); return !!k; }"
  $NAV = [ordered]@{
    home     = @{ js = (RailJs $RAIL.home); ready = ".main .home-title" }
    explore  = @{ js = (RailJs "Explorar"); ready = ".main .explore .category" }
    genre    = @{ js = "document.querySelector('.main .category')?.click()"; ready = ".main .genre-band" }
    showall  = @{ js = "(async () => { $(RailJs $RAIL.home); await new Promise((r) => setTimeout(r, 2500)); document.querySelector('.main .show-all')?.click(); })()"; ready = ".main .cards-page" }
    search   = @{ js = "(async () => { document.querySelector('.topbar-search').click(); await new Promise((r) => setTimeout(r, 400)); const i = document.querySelector('.palette input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'rock'); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 900)); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); })()"; ready = ".main .search-tabs" }
    library  = @{ js = "(document.querySelector('.sidebar .sidebar-title') || document.querySelector('.rail .side-kind')).click()"; ready = ".main .library-page .kit-stat" }
    liked    = @{ js = (RailJs $RAIL.liked); ready = ".main .page-head .kit-title" }
    album    = @{ js = "document.querySelector('.main .track-row:not(.track-head) .track-album a')?.click()"; ready = ".main .page-head .kit-title" }
    artist   = @{ js = "(document.querySelector('.main .head-dim .head-link') || document.querySelector('.main .track-artists a'))?.click()"; ready = ".main .artist-hero .kit-title" }
    playlist = @{ js = "(async () => { ($kind)(/Playlists/); await new Promise((r) => setTimeout(r, 2500)); const items = [...document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head))')]; const it = items.find((e) => !/Curtidas/.test(e.textContent)); it?.click(); })()"; ready = ".main .page-head .kit-title" }
    profile  = @{ js = "(async () => { document.querySelector('.avatar-btn').click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector('.avatar-menu-head').click(); })()"; ready = ".main .profile .kit-title" }
    settings = @{ js = (RailJs $RAIL.settings); ready = ".main .settings .kit-title" }
    song     = @{ js = "window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR', key: 'R', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))"; ready = ".main .song-info .kit-title" }
    podcast  = @{ js = "(async () => { ($kind)(/Podcasts/); await new Promise((r) => setTimeout(r, 2500)); document.querySelector('.main :is(.card, .library-row:not(.library-row-head))')?.click(); })()"; ready = ".main .show .page-head .kit-title" }
    episode  = @{ js = "document.querySelector('.main .episode-row')?.click()"; ready = ".main .episode-page .page-head .kit-title" }
  }

  $titleStyle = @{ dark = @(); light = @() }; $artStyle = @{ dark = @(); light = @() }; $pillH = @{}; $pillBtnH = @{}; $titleSizes = @{}
  foreach ($size in "1280", "960") {
    if ($size -eq "1280") { SetSize 1280 800; $st = @{ sidebarCollapsed = "0"; panel = "queue"; playerLyrics = "both" } }
    else { SetSize 960 620; $st = @{ sidebarCollapsed = $null; panel = $null; playerLyrics = "both" } }
    Reload (FakePlayingCfg "pt" "simple" $st) ".rail"
    Guard | Out-Null
    $heard = FakePlaying @{}
    FCheck "final" "$size fake player wired" ($heard -eq 2) "listeners that heard it: $heard"
    $seen = @()
    foreach ($p in $NAV.Keys) {
      $n = $NAV[$p]
      if ($p -eq "episode" -and $seen -notcontains "podcast") { continue }
      # A reload lands on Home: it is already open, so its title is not a new one.
      $ok = if ($p -eq "home") { Go $n.js $n.ready -Open } elseif ($p -eq "album") { OpenAlbum } else { Go $n.js $n.ready }
      if (-not $ok -and ($p -eq "podcast" -or $p -eq "episode")) { "  $size ${p}: not reachable from this account's library, left to the collections section"; continue }
      FCheck "final" "$size $p reached" $ok "crumb '$((FJ "document.querySelector('.topbar-crumb').innerText") -replace '\s+', ' ')'"
      if (-not $ok) { continue }
      $seen += $p
      if ($size -eq "1280") {
        if ($p -eq "home") { PageShot "final\home" | Out-Null; SetTheme "light"; PageShot "final\home-light" | Out-Null; SetTheme "dark" }
        if (@("album", "artist", "song", "library", "search", "explore", "profile", "settings") -contains $p) { Eval "document.querySelector('.main').scrollTop = 0" | Out-Null; PageShot "final\$p" | Out-Null }
      } elseif ($p -eq "home") { PageShot "final\home-960" | Out-Null }
      foreach ($theme in "dark", "light") {
        SetTheme $theme
        $a = FJ $script:finAudit
        $tag = "$size $theme $p"
        FCheck "final" "$tag fits the column" ($a.overflow -le 0 -and $a.doc -le 0 -and @($a.outside).Count -eq 0) "main $($a.overflow), page $($a.doc), outside: $(@($a.outside) -join ', ')"
        FCheck "final" "$tag one card look" (@($a.doubled).Count -eq 0) "doubled: $(@($a.doubled) -join ', ')"
        $pb = @($a.blur.panels)
        FCheck "final" "$tag no blur in the page column, panels blurred" ($a.blur.n -gt 0 -and @($a.blur.inMain).Count -eq 0 -and $pb.Count -ge 1 -and @($pb | ? { $_[1] -notmatch "blur" }).Count -eq 0) "$($a.blur.n) elements; blurred: $(@($a.blur.inMain) -join '; '); panels: $(($pb | % { "$($_[0]) $($_[1])" }) -join ', ')"
        FCheck "final" "$tag accent only playing, play, heart" (@($a.other).Count -eq 0 -and $a.accent) "accent $($a.accent): other $(@($a.other) -join '; ') | allowed $(@($a.allowed) -join '; ')"
        FCheck "final" "$tag one main play in the accent" (@($a.plays).Count -le 1) "accent plays: $(@($a.plays) -join '; ')"
        $t = @($a.titles)
        $tt = if ($t.Count) { $t[0] } else { $null }
        FCheck "final" "$tag one page title" ($t.Count -eq 1) (($t | % { "$($_.n) $($_.size)/$($_.weight) $($_.font) dim=$($_.dim)" }) -join "; ")
        if ($tt) {
          $style = "${p}=$($tt.weight)|$($tt.font)|$($tt.color)|$(if ($tt.dim) { $tt.dimColor })"
          # A title over the art (a genre's band, an artist's photo) is white in both themes, as
          # text over a picture must be; every other title is --text.
          if ($tt.art) {
            $artStyle[$theme] += $style
            FCheck "final" "$tag title over the art is white" ($tt.color -eq "rgb(255, 255, 255)") "title $($tt.color)"
          } else {
            $titleStyle[$theme] += $style
            FCheck "final" "$tag title colour is --text" ($tt.color -eq $a.text) "title $($tt.color), --text $($a.text)"
          }
          $titleSizes["$size $p"] = $tt.size
        }
        foreach ($ph in @($a.pills)) { $pillH["$($ph[1])"] = @($pillH["$($ph[1])"]) + "$tag $($ph[0])" }
        foreach ($ph in @($a.pillBtns)) { $pillBtnH["$($ph[1])"] = @($pillBtnH["$($ph[1])"]) + "$tag $($ph[0])" }
        if ($a.band) { FCheck "final" "$tag search kinds float, no band" ($a.band.w -lt $a.band.col - 8 -and [int]($a.band.radius -replace 'px', '') -ge 18 -and @($a.band.wide).Count -eq 0) "bar $($a.band.w)px of $($a.band.col)px, radius $($a.band.radius), bg $($a.band.bg), wide painted parents: $(@($a.band.wide) -join ', ')" }
        if ($theme -eq "dark" -and $size -eq "1280" -and $p -eq "home") { FCheck "final" "accent token resolved" ($a.accent -and $a.accent -eq $a.accentRoot) "page column $($a.accent), root $($a.accentRoot)" }
      }
      SetTheme "dark"
    }
  }

  # One title style: the same weight, font, colour and dim colour on every page, per theme (the
  # titles over art apart, one style among themselves).
  foreach ($set in @(@{ name = "title style"; s = $titleStyle }, @{ name = "title over art style"; s = $artStyle })) {
    foreach ($theme in "dark", "light") {
      $styles = @($set.s[$theme] | % { ($_ -split "=", 2)[1] })
      $base = @($styles | % { ($_ -split "\|")[0..2] -join "|" } | Select-Object -Unique)
      $dims = @($styles | % { ($_ -split "\|")[3] } | ? { $_ } | Select-Object -Unique)
      FCheck "final" "$theme $($set.name) one on every page" ($styles.Count -gt 0 -and $base.Count -eq 1 -and $dims.Count -le 1) "$($styles.Count) pages; weight|font|colour: $($base -join ' / '); dim colours: $($dims -join ' / ')"
    }
  }
  # Sizes: the kit's 34, and the smaller steps a long or narrow header takes (pageHead, Song).
  $sizes = @($titleSizes.Values | Select-Object -Unique)
  FCheck "final" "title sizes from the kit's steps" (@($sizes | ? { @("34px", "30px", "28px", "24px", "22px") -notcontains $_ }).Count -eq 0) (($titleSizes.Keys | Sort-Object | % { "$_ $($titleSizes[$_])" }) -join ", ")
  # Pills: one height for the filter pills, one for the pill buttons, on every page.
  FCheck "final" "filter pills one height everywhere" (@($pillH.Keys).Count -eq 1) (($pillH.Keys | % { "${_}px: $(@($pillH[$_]).Count) ($((@($pillH[$_]) | Select-Object -Unique -First 4) -join ', '))" }) -join "; ")
  FCheck "final" "pill buttons one height everywhere" (@($pillBtnH.Keys).Count -le 1) (($pillBtnH.Keys | % { "${_}px: $(@($pillBtnH[$_]).Count) ($((@($pillBtnH[$_]) | Select-Object -Unique -First 4) -join ', '))" }) -join "; ")

  # ---- Navigation at 1280 dark: rail, title bar path, back and forward, the open icon ----
  SetSize 1280 800
  Reload (FakePlayingCfg "pt" "simple" @{ sidebarCollapsed = "0"; panel = "queue" }) ".rail"
  Guard | Out-Null
  FakePlaying @{} | Out-Null
  $steps = @(
    @{ p = "home"; on = $RAIL.home }, @{ p = "explore"; on = "Explorar" }, @{ p = "liked"; on = $RAIL.liked },
    @{ p = "album"; on = $null }, @{ p = "artist"; on = $null }, @{ p = "settings"; on = $RAIL.settings }
  )
  function NavState([string]$tag, $s) {
    $r = FJ "({ crumb: ((document.querySelector('.topbar-crumb b') || {}).innerText || '').trim(), on: [...document.querySelectorAll('.rail .rail-item.on')].map((e) => e.getAttribute('aria-label')), root: !!document.querySelector('$($NAV[$s.p].ready)'), back: !document.querySelectorAll('.nav-arrows button')[0].disabled, fwd: !document.querySelectorAll('.nav-arrows button')[1].disabled })"
    $onOk = if ($s.on) { @($r.on).Count -eq 1 -and $r.on[0] -eq $s.on } else { @($r.on).Count -eq 0 }
    FCheck "final" "nav $tag $($s.p)" ($r.crumb -eq $CRUMB[$s.p] -and $r.root -and $onOk) "path '$($r.crumb)' (want '$($CRUMB[$s.p])'), page shown $($r.root), open icon '$(@($r.on) -join ',')' (want '$($s.on)'), back $($r.back) forward $($r.fwd)"
    $r
  }
  foreach ($s in $steps) { Go $NAV[$s.p].js $NAV[$s.p].ready | Out-Null; NavState "go" $s | Out-Null }
  for ($i = $steps.Count - 2; $i -ge 0; $i--) {
    Go "document.querySelectorAll('.nav-arrows button')[0].click()" $NAV[$steps[$i].p].ready | Out-Null
    $r = NavState "back" $steps[$i]
  }
  for ($i = 1; $i -lt $steps.Count; $i++) {
    Go "document.querySelectorAll('.nav-arrows button')[1].click()" $NAV[$steps[$i].p].ready | Out-Null
    $r = NavState "forward" $steps[$i]
  }
  FCheck "final" "nav forward ends with forward off" (-not $r.fwd) "forward enabled $($r.fwd)"

  # ---- A playing row on a playlist, an album and Liked Songs (FakePlayRow), never the first ----
  foreach ($p in "liked", "album", "playlist") {
    if ($p -eq "album") {
      Go $NAV.liked.js $NAV.liked.ready | Out-Null
      $ok = OpenAlbum
    } else { $ok = Go $NAV[$p].js $NAV[$p].ready }
    WaitFor "document.querySelectorAll('.main .track-row:not(.track-head)').length > 6" 15 | Out-Null
    $rows = [int](Eval "document.querySelectorAll('.main .track-row:not(.track-head)').length")
    $n = [Math]::Min(4, [Math]::Max(1, $rows - 2))
    $set = FakePlayRow $n
    Start-Sleep -Milliseconds 800
    $r = FJ "(() => { const rows = [...document.querySelectorAll('.main .track-row:not(.track-head)')]; const cur = rows.filter((e) => e.classList.contains('current')); const i = document.createElement('i'); i.style.color = 'var(--accent)'; document.querySelector('.main').appendChild(i); const acc = getComputedStyle(i).color; i.remove(); const c = cur[0]; const nm = c && c.querySelector('.track-name'); const eq = c && c.querySelector('.eq'); const r0 = rows[0] && rows[0].querySelector('.track-name'); return { rows: rows.length, cur: cur.length, at: c ? rows.indexOf(c) : -1, eq: !!eq && eq.checkVisibility(), nameColor: nm ? getComputedStyle(nm).color : null, acc, firstColor: r0 ? getComputedStyle(r0).color : null, firstCur: rows[0] ? rows[0].classList.contains('current') : null, bar: (document.querySelector('.playerbar .pb-title') || {}).innerText }; })()"
    FCheck "final" "playing row on $p" ($ok -and $set -and $r.cur -eq 1 -and $r.at -eq $n -and $r.eq -and $r.nameColor -eq $r.acc -and -not $r.firstCur -and $r.firstColor -ne $r.acc) "asked row $n of $($r.rows) (context $($set.context), index $($set.index)): current rows $($r.cur) at $($r.at), equaliser $($r.eq), name $($r.nameColor) vs accent $($r.acc); row 0 current $($r.firstCur) colour $($r.firstColor)"
    if ($p -eq "playlist") { Eval "document.querySelector('.main').scrollTop = 0" | Out-Null; PageShot "final\playlist" | Out-Null }
    if ($p -eq "liked") { PageShot "final\player-playing" | Out-Null }
  }
  $w = Eval "JSON.stringify(window.__finWrites || [])"
  "  writes held back by the guard: $w"

  # ---- The login screen, for the report ----
  Reload (Cfg $SURFACES.login "pt" ($BLOCK_DRAG + $WINDOW_CMDS)) $READY.login
  PageShot "final\login" | Out-Null
  $files = @(Get-ChildItem $finDir -Filter *.png | % { "$($_.Name) $([Math]::Round($_.Length / 1kb))kb" })
  "  captures in ${finDir}: $($files -join ', ')"
}
