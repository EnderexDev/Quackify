# The collection pages of the layout spec "Layout novo" (04/12/26): playlist, Liked Songs, album,
# artist, podcast, episode and the song page. Dot-sourced by window-test.ps1 (Screens
# "collections"): it uses that file's Eval, WaitFor, Reload, Check, Shot, SetSize and SetTheme, and
# keeps its rule (no real mouse, key or focus; the app on its own desktop).
#
# Every page is reached by clicks inside the page, with the Dev account's real data. Nothing plays
# and nothing is written to the account: the recorder holds back every command that would play,
# change the queue or the playlists ($T3_HOLD), and a second wrapper (window.__t3) holds back the
# GraphQL writes by their op name (save, follow, remove, move). "Fires" means the command (or op)
# the click sent, as the recorder saw it. The song page is reached with a player state given in the
# app's place (a real song, or a made-up one for the lyrics states Spotify cannot be made to answer:
# none, error, not synced); those are named as made up in the report.

$T3_HOLD = @("spotify_play_context", "spotify_play_tracks", "spotify_resume", "spotify_pause", "spotify_seek", "spotify_set_shuffle",
  "spotify_set_repeat", "spotify_set_volume", "spotify_add_to_queue", "spotify_edit_queue", "spotify_transfer", "spotify_skip_to",
  "spotify_next", "spotify_previous", "spotify_song_radio", "spotify_edit_playlist", "spotify_rootlist_change", "spotify_create_playlist",
  "jam_start")

# The page sees nothing playing but what a check gives it: the account may be playing on another
# device during a run (its owner listening), and that playback would turn a page's play into a
# pause. The player's events from Rust are answered by the recorder (cfg.events), never heard.
$T3_IDLE = @{ connect = @{ local_device_id = "t3-local"; active_device_id = $null; devices = @(); playback = $null }; now_playing = $null }
$T3_EVENTS = @("connect", "now-playing", "player-event")

# Installed after each reload, around the recorder's fetch: GraphQL writes held back by op (logged in
# __t3.ops), answers and failures given in the app's place per command (__t3.answer, __t3.fail), and
# the page measures the checks read.
$script:t3lib = @'
(() => {
  if (window.__t3) return "kept";
  const ok = (v) => new Response(JSON.stringify(v === undefined ? null : v), { headers: { "Tauri-Response": "ok", "Content-Type": "application/json" } });
  const err = (v) => new Response(JSON.stringify(v), { headers: { "Tauri-Response": "error", "Content-Type": "application/json" } });
  const w = (window.__t3 = { ops: [], hold: ["addToLibrary", "removeFromLibrary", "removeFromPlaylist", "moveItemsInPlaylist", "addToPlaylist"], answer: {}, fail: {} });
  const inner = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const m = /^(?:https?:\/\/ipc\.localhost|ipc:\/\/localhost)\/([^?#]+)/.exec(url);
    if (m) {
      const cmd = decodeURIComponent(m[1]);
      if (cmd === "spotify_query") {
        let op = null;
        try { op = JSON.parse(init.body).op; } catch {}
        w.ops.push(op);
        if (w.hold.includes(op)) return Promise.resolve(ok(null));
      }
      if (cmd === "spotify_lyrics") {
        let uri = "";
        try { uri = JSON.parse(init.body).uri; } catch {}
        if (uri in w.fail) return Promise.resolve(err(w.fail[uri]));
        if (uri in w.answer) return Promise.resolve(ok(w.answer[uri]));
      }
    }
    return inner(input, init);
  };
  const r = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
  const hit = (a, b) => a.w > 0 && b.w > 0 && a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1;
  const rgb = (c) => { const d = document.createElement("span"); d.style.color = c; document.body.appendChild(d); const v = getComputedStyle(d).color; d.remove(); return v; };
  const name = (e) => (typeof e.className === "string" && e.className ? e.className : e.tagName).split(" ").slice(0, 2).join(".");
  const shown = (e) => e.getClientRects().length > 0;
  w.colors = () => { const s = getComputedStyle(document.documentElement); return { accent: rgb(s.getPropertyValue("--accent").trim()), text: rgb(s.getPropertyValue("--text").trim()) }; };
  // The header: card, title (34/600, its dim part), the big numbers, the corner button.
  w.head = () => {
    const h = document.querySelector(".main .page-head, .main .artist-hero, .main .song-info");
    if (!h) return null;
    const title = h.querySelector(".kit-title");
    const cs = title && getComputedStyle(title);
    const dim = title && title.querySelector(".kit-dim");
    return {
      card: h.classList.contains("kit-card"),
      kind: ((h.querySelector(".hero-kind, .song-kind, .verified") || {}).innerText || "").trim(),
      title: title ? title.innerText.replace(/\s+/g, " ").trim() : null,
      size: cs && cs.fontSize, weight: cs && cs.fontWeight,
      dim: dim ? dim.innerText.trim() : null,
      dimColor: dim && getComputedStyle(dim).color, titleColor: cs && cs.color,
      stats: [...h.querySelectorAll(".kit-stat")].filter(shown).map((s) => {
        const v = s.querySelector(".kit-stat-value"), vs = getComputedStyle(v);
        return [s.querySelector(".kit-stat-label").innerText.trim(), v.innerText.replace(/\s+/g, " ").trim(), vs.fontWeight, vs.fontSize];
      }),
      corner: [...h.querySelectorAll(".kit-corner-btn")].map((b) => [b.getAttribute("aria-label"), Math.round(r(b).w), Math.round(r(b).h)]),
      play: (() => { const p = document.querySelector(".main .page-head .play-button, .main .artist-bar .play-button"); return p ? getComputedStyle(p).backgroundColor : null; })(),
    };
  };
  // Nothing wider than the page column, no block out of it, nothing under a corner button, and
  // no two floating blocks over each other.
  w.layout = () => {
    const main = document.querySelector(".main"), m = r(main);
    const out = [...main.querySelectorAll(".kit-card, .tracklist, .page-head *, .artist-bar > *, .page-bar > *, .kit-stat, .song-lyrics *")]
      .filter((e) => shown(e) && !e.closest(".shelf-row, .song-lyrics-body"))
      .filter((e) => { const b = r(e); return b.w > 0 && (b.r > m.r + 1 || b.l < m.l - 1); })
      .map(name);
    const over = [];
    for (const c of main.querySelectorAll(".kit-corner-btn")) {
      const cb = r(c), card = c.closest(".kit-card");
      for (const e of card.querySelectorAll(".head-title, .head-stats .kit-stat, .head-actions > *, .head-desc, .head-meta, .artist-hero-text, .artist-stats .kit-stat, .song-head, .song-actions > :not(.kit-corner-btn), .song-artists"))
        if (shown(e) && hit(cb, r(e))) over.push(name(e));
    }
    const blocks = [...main.querySelectorAll(".kit-card, .tracklist")].filter((e) => shown(e) && !e.parentElement.closest(".kit-card, .tracklist"));
    const pairs = [];
    for (let i = 0; i < blocks.length; i++) for (let j = i + 1; j < blocks.length; j++) if (hit(r(blocks[i]), r(blocks[j]))) pairs.push(name(blocks[i]) + "/" + name(blocks[j]));
    return { overflow: main.scrollWidth - main.clientWidth, doc: document.documentElement.scrollWidth - innerWidth, out, over, pairs, w: Math.round(m.w) };
  };
  // The floating blocks: the kit's card corners and a shadow, and none of them inside another.
  w.cards = () => [...document.querySelectorAll(".main .kit-card, .main .tracklist")].filter(shown).map((e) => {
    const cs = getComputedStyle(e);
    const nested = !!e.parentElement.closest(".kit-card, .tracklist");
    return [name(e), cs.borderTopLeftRadius, cs.boxShadow !== "none", nested];
  });
  // Each row of pills: one picked (white, never the accent), 30 high, as tabs.
  w.pills = () => [...document.querySelectorAll(".main .page-pills")].filter(shown).map((p) => {
    const on = [...p.querySelectorAll(".kit-pill.on")];
    return { label: p.getAttribute("aria-label"), n: p.querySelectorAll(".kit-pill").length, on: on.length, sel: p.querySelectorAll("[aria-selected=true]").length,
      bg: on[0] ? getComputedStyle(on[0]).backgroundColor : null, h: on[0] ? Math.round(r(on[0]).h) : 0, role: p.getAttribute("role") };
  });
  w.esc = () => { for (const t of [document.activeElement || document.body, document, window]) t.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true })); };
  w.closeMenu = () => { w.esc(); document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); };
  w.input = (sel, v) => { const i = document.querySelector(sel); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, v); i.dispatchEvent(new Event("input", { bubbles: true })); return true; };
  w.select = (sel, v) => { const s = document.querySelector(sel); if (!s) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, v); s.dispatchEvent(new Event("change", { bubbles: true })); return true; };
  w.rows = () => [...document.querySelectorAll(".main .track-row:not(.track-head)")];
  // textContent: a row not drawn yet (off screen) has an empty innerText.
  w.names = () => w.rows().map((e) => ((e.querySelector(".track-name") || {}).textContent || "").trim());
  w.pill = (label) => { const p = [...document.querySelectorAll(".main .page-pills .kit-pill")].find((b) => (b.innerText.trim() || b.getAttribute("aria-label")) === label); if (p) p.click(); return !!p; };
  w.top = () => { document.querySelector(".main").scrollTop = 0; };
  return "installed";
})()
'@

function CollectionsRun {
  "--- collections"
  $hold = $BLOCK_DRAG + $WINDOW_CMDS + $T3_HOLD
  $kept = Eval "JSON.stringify({ lyricsSize: localStorage.lyricsSize ?? null, discographyView: localStorage.discographyView ?? null, panel: localStorage.panel ?? null, sidebarCollapsed: localStorage.sidebarCollapsed ?? null })" | ConvertFrom-Json
  "  profile storage before: lyricsSize=$($kept.lyricsSize) discographyView=$($kept.discographyView)"

  function Lib { Eval $script:t3lib | Out-Null }
  function JJ([string]$body) { Eval "(async () => { const w = window.__t3; return JSON.stringify(await (async () => { $body })()); })()" | ConvertFrom-Json }
  function Act([string]$body, [int]$ms = 900) { Eval "(async () => { const w = window.__t3; $body })()" | Out-Null; Start-Sleep -Milliseconds $ms }
  # Runs $body (a click) and returns the commands and GraphQL ops the page sent, and whether a menu
  # or a dialog is open after it.
  function Fires([string]$body, [int]$ms = 1000) {
    $n = Eval "JSON.stringify([window.__qtCalls.length, window.__t3.ops.length])" | ConvertFrom-Json
    Eval "(async () => { const w = window.__t3; $body })()" | Out-Null
    Start-Sleep -Milliseconds $ms
    Eval "JSON.stringify({ calls: window.__qtCalls.slice($($n[0])), ops: window.__t3.ops.slice($($n[1])), menu: !!document.querySelector('.menu'), dialog: !!document.querySelector('.dialog') })" | ConvertFrom-Json
  }
  function MarkOld { Eval "document.querySelectorAll('.main .page-head, .main .artist-hero, .main .song-info, .main .card, .main .library-row').forEach((e) => e.setAttribute('data-t3-old', '1'))" | Out-Null }
  function WaitHead([int]$s = 25) { $ok = WaitFor "!!document.querySelector('.main :is(.page-head, .artist-hero):not([data-t3-old])')" $s; Start-Sleep -Milliseconds 700; $ok }
  function Back { MarkOld; Act "document.querySelector('.nav-arrows button')?.click()" 400; WaitHead | Out-Null }
  function Crumb { (Eval "document.querySelector('.topbar-crumb').innerText") -replace "\s+", " " }
  function Shots([string]$name) {
    Act "w.top()" 300
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "t3-$name-$size-$theme" }
    SetTheme "dark"
  }
  function Has($list, [string]$item) { @($list) -contains $item }
  # A check printed to the log from inside a function whose output is its value.
  function CheckH { Check @args | Out-Host }

  # The checks every page shares. $o: dim (the title has a dim part), stats (fewest numbers), corner.
  function PageChecks([string]$tag, $o) {
    $g = JJ "return { head: w.head(), lay: w.layout(), pills: w.pills(), col: w.colors(), cards: w.cards() }"
    $h = $g.head
    if (-not $h) { CheckH "collections" "$tag header" $false "no header"; return $g }
    $sizeOk = @("34px", "30px", "28px", "24px", "22px") -contains $h.size
    CheckH "collections" "$tag header card" ($h.card -and $h.title -and $sizeOk -and $h.weight -eq "600") "card=$($h.card) kind '$($h.kind)' title '$($h.title)' $($h.size)/$($h.weight)"
    if ($null -ne $o.dim) {
      $dimOk = if ($o.dim) { [bool]$h.dim -and $h.dimColor -ne $h.titleColor } else { -not $h.dim }
      CheckH "collections" "$tag title dim part" $dimOk "dim '$($h.dim)' colour $($h.dimColor) vs title $($h.titleColor)"
    }
    $thin = @($h.stats | ? { $_[2] -eq "300" -and [int]($_[3] -replace "px", "") -ge 30 }).Count
    CheckH "collections" "$tag big thin numbers" (@($h.stats).Count -ge $o.stats -and $thin -eq @($h.stats).Count) (($h.stats | % { "$($_[0]): $($_[1]) ($($_[2]) $($_[3]))" }) -join "; ")
    if ($null -ne $o.corner) {
      $c = @($h.corner)
      CheckH "collections" "$tag corner button" ($(if ($o.corner) { $c.Count -eq 1 -and $c[0][1] -eq 28 -and $c[0][0] } else { $c.Count -eq 0 })) (($c | % { "'$($_[0])' $($_[1])x$($_[2])" }) -join ", ")
    }
    if ($h.play) { CheckH "collections" "$tag main play is the accent" ($h.play -eq $g.col.accent) "play $($h.play), accent $($g.col.accent)" }
    $l = $g.lay
    CheckH "collections" "$tag no overflow" ($l.overflow -le 0 -and $l.doc -le 0 -and @($l.out).Count -eq 0) "column $($l.w)px, main $($l.overflow), page $($l.doc), outside: $(@($l.out) -join ', ')"
    CheckH "collections" "$tag no overlap" (@($l.over).Count -eq 0 -and @($l.pairs).Count -eq 0) "under a corner button: $(@($l.over) -join ', '); blocks over each other: $(@($l.pairs) -join ', ')"
    # A release's songs list sits inside the release's card without a card look of its own (artist.css).
    $badCards = @($g.cards | ? { -not ($_[3] -and $_[0] -match "tracklist") } | ? { -not $_[2] -or ($_[1] -ne "18px" -and $_[1] -ne "20px") -or $_[3] })
    $innerLists = @($g.cards | ? { $_[3] -and $_[0] -match "tracklist" -and $_[2] })
    if ($innerLists.Count) { $badCards += $innerLists }
    CheckH "collections" "$tag floating blocks" (@($g.cards).Count -ge 1 -and $badCards.Count -eq 0) "$(@($g.cards).Count) blocks; off: $(($badCards | % { "$($_[0]) r=$($_[1]) shadow=$($_[2]) nested=$($_[3])" }) -join '; ')"
    foreach ($p in @($g.pills)) {
      CheckH "collections" "$tag pills '$($p.label)'" ($p.role -eq "tablist" -and $p.on -eq 1 -and $p.sel -eq 1 -and $p.bg -eq $g.col.text -and $p.bg -ne $g.col.accent -and $p.h -eq 30) "$($p.n) pills, picked $($p.on) bg $($p.bg) (text $($g.col.text), accent $($g.col.accent)) h $($p.h)"
    }
    $g
  }

  foreach ($size in "1280", "960") {
    if ($size -eq "1280") {
      # Your Library and the queue open: the narrowest page column at this size.
      SetSize 1280 800
      Reload @{ block = $hold; fake = @{ spotify_player_state = $T3_IDLE }; events = $T3_EVENTS; storage = @{ lang = "pt"; sidebarCollapsed = "0"; panel = "queue" } } ".rail"
    } else {
      SetSize 960 620
      Reload @{ block = $hold; fake = @{ spotify_player_state = $T3_IDLE }; events = $T3_EVENTS; storage = @{ lang = "pt"; sidebarCollapsed = $null; panel = $null } } ".rail"
    }
    Lib

    # ---- Playlists: a long one (100 songs or more) and one of the user's own, from Your Library ----
    $long = $null; $own = $null; $tried = @()
    for ($i = 0; $i -lt 10 -and (-not $long -or -not $own); $i++) {
      MarkOld
      Eval "(() => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => /Playlists/.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); return !!k; })()" | Out-Null
      if (-not (WaitFor "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head)):not([data-t3-old])').length > $i" 15)) { break }
      Start-Sleep -Milliseconds 500
      MarkOld
      Eval "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head))')[$i]?.click()" | Out-Null
      if (-not (WaitHead)) { continue }
      $p = JJ "const h = w.head(); return { kind: h.kind, title: h.title, n: h.stats.length ? Number(h.stats[0][1].replace(/\D/g, '')) : 0, own: !!document.querySelector('.main .head-title .editable'), crumb: document.querySelector('.topbar-crumb').innerText }"
      $tried += "$($p.title) [$($p.kind), $($p.n)$(if ($p.own) { ', own' })]"
      if ($p.kind -notmatch "Playlist" -or $p.title -eq "M$([char]0xFA)sicas Curtidas") { continue }
      if (-not $long -and $p.n -ge 100) { $long = @{ i = $i; title = $p.title; n = $p.n; own = $p.own } }
      if (-not $own -and $p.own) { $own = @{ i = $i; title = $p.title; n = $p.n } }
    }
    Check "collections" "$size reach a long playlist" ([bool]$long) "tried: $($tried -join '; ')"

    if ($long) {
      MarkOld
      Eval "(() => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => /Playlists/.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); })()" | Out-Null
      WaitFor "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head)):not([data-t3-old])').length > $($long.i)" 15 | Out-Null
      Start-Sleep -Milliseconds 500; MarkOld
      Eval "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head))')[$($long.i)]?.click()" | Out-Null
      WaitHead | Out-Null
      WaitFor "window.__t3.rows().length > 5" 15 | Out-Null
      $g = PageChecks "$size playlist" @{ dim = $true; stats = 1; corner = $true }
      $tools = JJ "return { sort: !!document.querySelector('.main .page-bar .list-sort'), search: !!document.querySelector('.main .page-bar .list-search input'), list: document.querySelectorAll('.main .tracklist').length }"
      Check "collections" "$size playlist list tools" ($tools.sort -and $tools.search -and $tools.list -eq 1) "sort $($tools.sort), search $($tools.search), lists $($tools.list)"
      Shots "playlist"
      if ($size -eq "1280") {
        $f = Fires "document.querySelector('.main .page-head .play-button')?.click()"
        Check "collections" "playlist play fires" (Has $f.calls "spotify_play_context") ($f.calls -join ", ")
        $f = Fires "document.querySelector('.main .page-head .icon-btn.big')?.click()"
        Check "collections" "playlist shuffle fires" (Has $f.calls "spotify_set_shuffle") ($f.calls -join ", ")
        Act "document.querySelector('.main .page-head .icon-btn.big')?.click()" 600
        $f = Fires "document.querySelector('.main .page-head .head-more')?.click()" 600
        Check "collections" "playlist corner opens More options" $f.menu "menu=$($f.menu)"
        Act "w.closeMenu()" 400
        if (-not $long.own) {
          $f = Fires "document.querySelector('.main .page-head .save-heart')?.click()"
          Check "collections" "playlist save fires" (@($f.ops | ? { $_ -match "addToLibrary|removeFromLibrary" }).Count -ge 1 -or (Has $f.calls "spotify_rootlist_change")) "calls $($f.calls -join ', '); ops $($f.ops -join ', ')"
          Act "document.querySelector('.main .page-head .save-heart')?.click()" 800
        }
        # The owner, the title's dim part, opens the owner's page.
        $before = Crumb
        MarkOld; Act "document.querySelector('.main .head-dim .head-link')?.click()" 300
        Start-Sleep -Milliseconds 1800
        $after = Crumb
        Check "collections" "playlist owner link opens the profile" ($after -ne $before) "crumb '$before' to '$after'"
        Back
        WaitFor "window.__t3.rows().length > 5" 15 | Out-Null
        # Sort: by title loads every page and orders by name; the length shows once all are known.
        $first = JJ "return w.names().slice(0, 3)"
        Act "w.select('.main .list-sort', 'title')" 400
        WaitFor "!document.querySelector('.main .collection > .more')" 90 | Out-Null
        Start-Sleep -Milliseconds 800
        $sorted = JJ "const n = w.names(); const k = n.slice(0, 30).findIndex((x, i, a) => i > 0 && a[i - 1].localeCompare(x, undefined, { sensitivity: 'base' }) > 0); return { pair: k > 0 ? n[k - 1] + ' > ' + n[k] : '', first: n.slice(0, 3), bad: n.slice(0, 30).findIndex((x, i, a) => i > 0 && a[i - 1].localeCompare(x, undefined, { sensitivity: 'base' }) > 0), stats: w.head().stats.map((s) => s[0] + ' ' + s[1]) }"
        Check "collections" "playlist sort by title" ($sorted.bad -lt 0) "before $($first -join ' | '), after $($sorted.first -join ' | '), first out of order at row $($sorted.bad): $($sorted.pair)"
        Check "collections" "playlist duration once all loaded" (@($sorted.stats | ? { $_ -match "Dura" }).Count -eq 1) ($sorted.stats -join "; ")
        Shots "playlist-sorted"
        Act "w.select('.main .list-sort', 'custom')" 800
        $q = JJ "const all = w.rows().length; const word = (w.names()[0] || 'a').split(' ')[0].slice(0, 4); w.input('.main .page-bar .list-search input', word); await new Promise((r) => setTimeout(r, 600)); const some = w.rows().length; const each = w.rows().every((e) => e.innerText.toLowerCase().includes(word.toLowerCase())); w.input('.main .page-bar .list-search input', ''); await new Promise((r) => setTimeout(r, 400)); return { all, word, some, each, back: w.rows().length }"
        Check "collections" "playlist search in the list" ($q.some -ge 1 -and $q.some -le $q.all -and $q.each -and $q.back -ge $q.some) "'$($q.word)': $($q.all) rows to $($q.some), all matching $($q.each), cleared $($q.back)"
        # Multi-selection: a click, then a Shift click two rows down.
        $s = JJ "const r = w.rows(); r[1].dispatchEvent(new MouseEvent('click', { bubbles: true })); await new Promise((x) => setTimeout(x, 200)); r[3].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })); await new Promise((x) => setTimeout(x, 500)); const bar = document.querySelector('.selection-bar'); return { bar: !!bar, text: bar ? bar.innerText.replace(/\s+/g, ' ') : '', sel: document.querySelectorAll('.main .track-row.selected').length }"
        Check "collections" "playlist multi-selection bar" ($s.bar -and $s.sel -eq 3) "selected $($s.sel), bar '$($s.text)'"
        Shots "playlist-selection"
        Act "const c = document.querySelector('.selection-close'); if (c) c.click()" 500
        Check "collections" "playlist selection cleared" (-not [bool](Eval "!!document.querySelector('.selection-bar')"))
        # The playing row in yellow and an unavailable row dimmed: tracklist.css, unchanged here,
        # read inside the new card by giving a row the class the list gives it.
        $y = JJ "const r = w.rows()[0]; r.classList.add('current'); const c = getComputedStyle(r.querySelector('.track-name')).color; r.classList.remove('current'); const u = w.rows()[1]; u.classList.add('unplayable'); const o = getComputedStyle(u).opacity; u.classList.remove('unplayable'); return { c, o, accent: w.colors().accent }"
        Check "collections" "playing row yellow, unavailable dimmed (class given)" ($y.c -eq $y.accent -and [double]$y.o -lt 1) "playing name $($y.c) (accent $($y.accent)), unavailable opacity $($y.o)"
      }
    }

    if ($own -and $size -eq "1280") {
      MarkOld
      Eval "(() => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => /Playlists/.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); })()" | Out-Null
      WaitFor "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head)):not([data-t3-old])').length > $($own.i)" 15 | Out-Null
      Start-Sleep -Milliseconds 500; MarkOld
      Eval "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head))')[$($own.i)]?.click()" | Out-Null
      WaitHead | Out-Null
      $f = Fires "document.querySelector('.main .head-title .editable')?.click()" 700
      Check "collections" "own playlist: title opens Edit details" $f.dialog "playlist '$($own.title)', dialog=$($f.dialog)"
      Act "const c = document.querySelector('.dialog-actions .secondary') || document.querySelector('.dialog button'); if (c) c.click(); w.esc()" 600
      Check "collections" "own playlist: dialog closes" (-not [bool](Eval "!!document.querySelector('.dialog')"))
      if ($own.n -ge 3) {
        WaitFor "window.__t3.rows().length >= 3" 15 | Out-Null
        $d = JJ "const r = w.rows(); const dt = new DataTransfer(); const ev = (t, e, y) => e.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y })); const b = r[2].getBoundingClientRect(); const before = w.names().slice(0, 3); ev('dragstart', r[0], r[0].getBoundingClientRect().top + 5); await new Promise((x) => setTimeout(x, 100)); ev('dragover', r[2], b.bottom - 4); await new Promise((x) => setTimeout(x, 100)); ev('drop', r[2], b.bottom - 4); ev('dragend', r[0], 0); await new Promise((x) => setTimeout(x, 800)); return { before, after: w.names().slice(0, 3), ops: window.__t3.ops.slice(-3) }"
        Check "collections" "own playlist: drag to reorder fires" (Has $d.ops "moveItemsInPlaylist") "before $($d.before -join ' | '), after $($d.after -join ' | '), ops $($d.ops -join ', ') (held back: nothing moved on Spotify)"
      } else {
        Check "collections" "own playlist: drag to reorder fires" $false "'$($own.title)' has fewer than 3 songs"
      }
    } elseif ($size -eq "1280") {
      Check "collections" "own playlist reached" $false "none of the first 10 items of Your Library is the user's own playlist"
    }

    # ---- Liked Songs, from the rail ----
    MarkOld
    Eval "document.querySelector('.rail .kit-rail-item[aria-label=`"M$([char]0xFA)sicas Curtidas`"]')?.click()" | Out-Null
    $okLiked = WaitHead
    WaitFor "window.__t3.rows().length > 3" 15 | Out-Null
    Check "collections" "$size reach Liked Songs" $okLiked (Crumb)
    PageChecks "$size liked" @{ dim = $false; stats = 1; corner = $true } | Out-Null
    Shots "liked"

    # ---- An album, from the first song's album link ----
    MarkOld
    Eval "document.querySelector('.main .track-row:not(.track-head) .track-album a')?.click()" | Out-Null
    $okAlbum = WaitHead
    Check "collections" "$size reach an album" $okAlbum (Crumb)
    if ($okAlbum) {
      WaitFor "window.__t3.head().stats.length >= 2" 10 | Out-Null
      PageChecks "$size album" @{ dim = $true; stats = 2; corner = $true } | Out-Null
      $bar = [bool](Eval "!!document.querySelector('.main .page-bar')")
      Check "collections" "$size album has no list tools" (-not $bar) "page-bar=$bar"
      Shots "album"
      if ($size -eq "1280") {
        $f = Fires "document.querySelector('.main .page-head .save-heart')?.click()"
        Check "collections" "album save fires" (@($f.ops | ? { $_ -match "addToLibrary|removeFromLibrary" }).Count -ge 1) "ops $($f.ops -join ', ')"
        Act "document.querySelector('.main .page-head .save-heart')?.click()" 800
        $f = Fires "document.querySelector('.main .page-head .play-button')?.click()"
        Check "collections" "album play fires" (Has $f.calls "spotify_play_context") ($f.calls -join ", ")
        $f = Fires "document.querySelector('.main .page-head .head-more')?.click()" 600
        Check "collections" "album corner opens More options" $f.menu "menu=$($f.menu)"
        Act "w.closeMenu()" 400
      }
    }

    # ---- The album's artist, from the title's dim part ----
    MarkOld
    Eval "(document.querySelector('.main .head-dim .head-link') || document.querySelector('.main .track-artists a'))?.click()" | Out-Null
    $okArtist = WaitHead
    Check "collections" "$size reach an artist" $okArtist (Crumb)
    if ($okArtist) {
      WaitFor "window.__t3.rows().length > 0" 10 | Out-Null
      PageChecks "$size artist" @{ dim = $null; stats = 1; corner = $true } | Out-Null
      $side = JJ "const s = document.querySelector('.main .artist-side'), p = document.querySelector('.main .artist-popular'); if (!s || !p) return null; const a = s.getBoundingClientRect(), b = p.getBoundingClientRect(); return { beside: a.left >= b.right - 1, under: a.top >= b.bottom - 1, cards: s.querySelectorAll('.kit-card').length }"
      if ($side) { Check "collections" "$size artist side cards" (($side.beside -or $side.under) -and $side.cards -ge 1) "beside=$($side.beside) under=$($side.under), cards $($side.cards)" }
      Shots "artist"
      if ($size -eq "1280") {
        $f = Fires "document.querySelector('.main .artist-bar .play-button')?.click()"
        Check "collections" "artist play fires" ((Has $f.calls "spotify_play_tracks") -or (Has $f.calls "spotify_play_context")) ($f.calls -join ", ")
        $f = Fires "document.querySelector('.main .artist-bar .icon-btn.big')?.click()"
        Check "collections" "artist shuffle fires" (Has $f.calls "spotify_set_shuffle") ($f.calls -join ", ")
        Act "document.querySelector('.main .artist-bar .icon-btn.big')?.click()" 600
        $f = Fires "document.querySelector('.main .artist-bar .save-btn')?.click()"
        Check "collections" "artist follow fires" (@($f.ops | ? { $_ -match "addToLibrary|removeFromLibrary" }).Count -ge 1) "ops $($f.ops -join ', ')"
        Act "document.querySelector('.main .artist-bar .save-btn')?.click()" 800
        $f = Fires "document.querySelector('.main .artist-hero .artist-more')?.click()" 600
        Check "collections" "artist corner opens More options" $f.menu "menu=$($f.menu)"
        Act "w.closeMenu()" 400
      }
      # Discography: the tab pill, then the view as pills, a release opening into its songs.
      Act "w.pill('Discografia')" 2500
      WaitFor "!!document.querySelector('.main .discography')" 15 | Out-Null
      $view0 = Eval "localStorage.discographyView ?? 'grid'"
      Act "w.pill('List') || [...document.querySelectorAll('.main .view-toggle .kit-pill')][1]?.click()" 2000
      $dl = JJ "const r = document.querySelectorAll('.main .disco-list .release.kit-card'); if (r[0]) r[0].querySelector('.release-head')?.click(); await new Promise((x) => setTimeout(x, 2500)); return { n: r.length, open: !!document.querySelector('.main .release.open'), songs: document.querySelectorAll('.main .release.open .track-row:not(.track-head)').length }"
      Check "collections" "$size artist discography as a list" ($dl.n -ge 1 -and $dl.open -and $dl.songs -ge 1) "releases $($dl.n), first open $($dl.open) with $($dl.songs) songs"
      PageChecks "$size artist discography" @{ dim = $null; stats = 1; corner = $true } | Out-Null
      Shots "artist-discography"
      Act "[...document.querySelectorAll('.main .view-toggle .kit-pill')][$(if ($view0 -eq 'list') { 1 } else { 0 })]?.click()" 800
      Act "w.pill('Sobre')" 1500
      $ab = JJ "const a = document.querySelector('.main .artist-about'); return a ? { stats: a.querySelectorAll('.kit-stat').length, cards: a.querySelectorAll('.kit-card').length } : null"
      Check "collections" "$size artist About" ($ab -and $ab.stats -ge 1 -and $ab.cards -ge 1) "$(if ($ab) { "numbers $($ab.stats), cards $($ab.cards)" } else { 'not shown' })"
      PageChecks "$size artist about" @{ dim = $null; stats = 1; corner = $true } | Out-Null
      Shots "artist-about"
      Act "w.pill('Vis$([char]0xE3)o geral')" 1000
    }

    # ---- A podcast, from Your Library's Podcasts ----
    MarkOld
    Eval "(() => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => /Podcasts/.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); })()" | Out-Null
    WaitFor "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head)):not([data-t3-old])').length > 0" 15 | Out-Null
    Start-Sleep -Milliseconds 500
    # The first podcast with an episode heard halfway, among the first five.
    $half = $false; $shows = @()
    for ($i = 0; $i -lt 5 -and -not $half; $i++) {
      if ($i -gt 0) {
        MarkOld
        Eval "(() => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => /Podcasts/.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); })()" | Out-Null
        if (-not (WaitFor "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head)):not([data-t3-old])').length > $i" 15)) { break }
        Start-Sleep -Milliseconds 500
      }
      MarkOld
      Eval "document.querySelectorAll('.main :is(.card, .library-row:not(.library-row-head))')[$i]?.click()" | Out-Null
      if (-not (WaitHead)) { continue }
      WaitFor "document.querySelectorAll('.main .episode-row').length > 0" 15 | Out-Null
      Act "w.pill('Em andamento')" 1500
      $n = [int](Eval "document.querySelectorAll('.main .episode-row').length")
      $shows += "$(Eval "document.querySelector('.main .head-title').innerText.split('\n')[0]") ($n in progress)"
      if ($n -gt 0) { $half = $true }
    }
    $okShow = [bool](Eval "!!document.querySelector('.main .show .page-head')")
    Check "collections" "$size reach a podcast" $okShow ($shows -join "; ")
    Check "collections" "$size podcast with an episode heard halfway" $half ($shows -join "; ")
    if ($okShow) {
      $fl = JJ "const a = document.querySelectorAll('.main .episode-row').length; w.pill('Tudo'); await new Promise((x) => setTimeout(x, 800)); const all = document.querySelectorAll('.main .episode-row').length; w.pill('N$([char]0xE3)o ouvidos'); await new Promise((x) => setTimeout(x, 800)); const un = document.querySelectorAll('.main .episode-row').length; w.pill('Tudo'); await new Promise((x) => setTimeout(x, 600)); return { progress: a, all, un, list: !!document.querySelector('.main .episode-list.kit-card') }"
      Check "collections" "$size podcast filter pills" ($fl.all -ge $fl.progress -and $fl.all -ge $fl.un -and $fl.list) "all $($fl.all), unplayed $($fl.un), in progress $($fl.progress), list card $($fl.list)"
      PageChecks "$size podcast" @{ dim = $true; stats = 1; corner = $true } | Out-Null
      Shots "podcast"
      if ($size -eq "1280") {
        $q = JJ "const all = document.querySelectorAll('.main .episode-row').length; const word = (document.querySelector('.main .episode-name').innerText || 'a').split(' ')[0].slice(0, 4); w.input('.main .page-bar .list-search input', word); await new Promise((r) => setTimeout(r, 600)); const some = document.querySelectorAll('.main .episode-row').length; w.input('.main .page-bar .list-search input', ''); await new Promise((r) => setTimeout(r, 400)); return { all, word, some }"
        Check "collections" "podcast search episodes" ($q.some -ge 1 -and $q.some -le $q.all) "'$($q.word)': $($q.all) to $($q.some)"
        $f = Fires "document.querySelector('.main .page-head .save-btn')?.click()"
        Check "collections" "podcast follow fires" (@($f.ops | ? { $_ -match "addToLibrary|removeFromLibrary" }).Count -ge 1) "ops $($f.ops -join ', ')"
        Act "document.querySelector('.main .page-head .save-btn')?.click()" 800
        $f = Fires "document.querySelector('.main .page-head .play-button')?.click()"
        Check "collections" "podcast play fires" (Has $f.calls "spotify_play_context") ($f.calls -join ", ")
        $f = Fires "document.querySelector('.main .page-head .head-more')?.click()" 600
        Check "collections" "podcast corner opens More options" $f.menu "menu=$($f.menu)"
        Act "w.closeMenu()" 400
      }

      # ---- An episode: the one heard halfway when there is one ----
      if ($half) { Act "w.pill('Em andamento')" 1000 }
      MarkOld
      Eval "document.querySelector('.main .episode-row')?.click()" | Out-Null
      $okEp = WaitHead
      Check "collections" "$size reach an episode" $okEp (Crumb)
      if ($okEp) {
        $e = PageChecks "$size episode" @{ dim = $true; stats = 1; corner = $true }
        $heard = @($e.head.stats | ? { $_[0] -eq "Ouvido" })
        if ($half) { Check "collections" "$size episode shows how much was heard" ($heard.Count -eq 1 -and [bool](Eval "!!document.querySelector('.main .episode-hero-progress')")) (($e.head.stats | % { "$($_[0]) $($_[1])" }) -join "; ") }
        Shots "episode"
        if ($size -eq "1280") {
          $f = Fires "document.querySelector('.main .page-head .play-button')?.click()"
          Check "collections" "episode play fires" ((Has $f.calls "spotify_play_context") -or (Has $f.calls "spotify_play_tracks")) ($f.calls -join ", ")
          $f = Fires "document.querySelector('.main .page-head .head-more')?.click()" 600
          Check "collections" "episode corner opens More options" $f.menu "menu=$($f.menu)"
          Act "w.closeMenu()" 400
          $before = Crumb
          MarkOld; Act "document.querySelector('.main .episode-show')?.click()" 300
          $back = WaitHead
          Check "collections" "episode podcast card opens the podcast" ($back -and (Crumb) -ne $before) "crumb '$before' to '$(Crumb)'"
        }
      }
    }

    # ---- The song page: made-up songs, their lyrics answered in the app's place (no real lyrics) ----
    # Every name and lyric line here is invented: the song page never fetches a real song's lyrics.
    $songs = [ordered]@{
      lyrics  = @{ uri = "spotify:track:0t3testsynced000000000a"; name = "Faixa de teste 1"; album = @{ uri = ""; name = "Album de teste" }; ms = 214000; answer = '{ "synced": true, "lines": [{ "start_ms": 0, "words": "Linha de teste um" }, { "start_ms": 4000, "words": "Linha de teste dois" }, { "start_ms": 8000, "words": "Linha de teste tres" }, { "start_ms": 12000, "words": "Linha de teste quatro" }, { "start_ms": 16000, "words": "Linha de teste cinco" }, { "start_ms": 20000, "words": "Linha de teste seis" }], "provider": "Test provider", "background": null, "text": null, "highlight": null }' }
      none    = @{ uri = "spotify:track:0t3testnolyrics0000000a"; name = "Test without lyrics"; answer = "null" }
      error   = @{ uri = "spotify:track:0t3testlyricsfail000000a"; name = "Test lyrics error"; fail = "test failure" }
      unsynced = @{ uri = "spotify:track:0t3testunsynced00000000a"; name = "Test unsynced lyrics"; answer = '{ "synced": false, "lines": [{ "start_ms": 0, "words": "First line, given by the test" }, { "start_ms": 0, "words": "Second line" }], "provider": "Test provider", "background": null, "text": null, "highlight": null }' }
    }
    foreach ($k in $songs.Keys) {
      if ($size -eq "960" -and ($k -eq "error" -or $k -eq "unsynced")) { continue }
      $s = $songs[$k]
      # Built with @() around the whole if: an if's output unrolls a one-item array, and the page needs a list.
      $artists = @(if ($s.artist) { $s.artist } else { @{ uri = "spotify:artist:0t3testartist000000000a"; name = "Artista de teste" } })
      $now = @{ uri = $s.uri; name = $s.name; artists = [object[]]$artists; album = $(if ($s.album) { $s.album } else { @{ uri = ""; name = "Test album" } }); image = $null; duration_ms = $(if ($s.ms) { $s.ms } else { 200000 }) }
      $state = @{ connect = @{ local_device_id = "t3-local"; active_device_id = $null; devices = @(); playback = $null }; now_playing = $now }
      $storage = if ($size -eq "1280") { @{ lang = "pt"; sidebarCollapsed = "0"; panel = "queue" } } else { @{ lang = "pt"; sidebarCollapsed = $null; panel = $null } }
      Reload @{ block = $hold; fake = @{ spotify_player_state = $state }; events = $T3_EVENTS; storage = $storage } ".rail"
      Lib
      if ($s.answer) { Eval "window.__t3.answer['$($s.uri)'] = $($s.answer); 1" | Out-Null }
      if ($s.fail) { Eval "window.__t3.fail['$($s.uri)'] = '$($s.fail)'; 1" | Out-Null }
      WaitFor "!!document.querySelector('.playerbar') && document.querySelector('.playerbar').innerText.includes('$($s.name)')" 15 | Out-Null
      Eval "window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR', key: 'R', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))" | Out-Null
      $okSong = WaitFor "!!document.querySelector('.main .song-info .song-title')" 15
      WaitFor "!document.querySelector('.main .song-lyrics .spinner')" 20 | Out-Null
      Start-Sleep -Milliseconds 1200
      $sv = JJ "const t = document.querySelector('.main .song-title'); const b = document.querySelector('.main .song-lyrics-body'); return { title: t ? t.innerText.replace(/\s+/g, ' ') : '', lines: document.querySelectorAll('.main .lyrics-line').length, synced: !!document.querySelector('.main .lyrics.synced'), empty: (document.querySelector('.main .song-lyrics .empty-state h3, .main .song-lyrics-state h3') || {}).innerText || '', note: !!document.querySelector('.main .song-lyrics-note'), provider: (document.querySelector('.main .song-lyrics-provider') || {}).innerText || '', retry: !!document.querySelector('.main .song-lyrics .pill-btn'), card: !!document.querySelector('.main .song-lyrics.kit-card'), lyricsH: b ? Math.round(b.getBoundingClientRect().height) : 0 }"
      $what = switch ($k) { "lyrics" { "made-up song, made-up synced lyrics" } default { "made-up song and lyrics answer ($k)" } }
      Check "collections" "$size song page ($what)" ($okSong -and $sv.title -match [regex]::Escape($s.name) -and $sv.card) "title '$($sv.title)', lyrics card $($sv.card), lyrics area $($sv.lyricsH)px high"
      switch ($k) {
        "lyrics" { Check "collections" "$size song lyrics shown" ($sv.lines -ge 5) "lines $($sv.lines), synced $($sv.synced), provider '$($sv.provider)'" }
        "none" { Check "collections" "$size song without lyrics" ($sv.lines -eq 0 -and $sv.empty -match "letra") "'$($sv.empty)'" }
        "error" { Check "collections" "$size song lyrics error with Try again" ($sv.retry -and $sv.empty -match "carregar") "'$($sv.empty)', retry $($sv.retry)" }
        "unsynced" { Check "collections" "$size song unsynced note and provider" ($sv.note -and $sv.lines -eq 2 -and $sv.provider -match "Test provider") "note $($sv.note), lines $($sv.lines), '$($sv.provider)'" }
      }
      $g = PageChecks "$size song $k" @{ dim = $true; stats = 0; corner = $true }
      if ($k -eq "lyrics" -or $k -eq "none") { Shots "song-$k" } else { Act "w.top()" 200; Shot "t3-song-$k-$size-dark" }
      if ($size -eq "1280" -and $k -eq "lyrics") {
        $size0 = Eval "localStorage.lyricsSize ?? 'm'"
        Act "w.pill('L')" 600
        $big = [bool](Eval "!!document.querySelector('.main .song-lyrics.size-l')")
        Act "w.pill('S')" 600
        $small = [bool](Eval "!!document.querySelector('.main .song-lyrics.size-s')")
        Act "w.pill('$($size0.ToUpper())')" 600
        $backTo = [bool](Eval "!!document.querySelector('.main .song-lyrics.size-$size0')")
        Check "collections" "song lyrics size pills" ($big -and $small -and $backTo) "L $big, S $small, back to $size0 $backTo"
        $f = Fires "[...document.querySelectorAll('.main .song-actions .pill-btn')][0]?.click()"
        Check "collections" "song like fires" (@($f.ops | ? { $_ -match "addToLibrary|removeFromLibrary" }).Count -ge 1) "ops $($f.ops -join ', ')"
        Act "[...document.querySelectorAll('.main .song-actions .pill-btn')][0]?.click()" 800
        $f = Fires "[...document.querySelectorAll('.main .song-actions .pill-btn')][1]?.click()" 1500
        Check "collections" "song Add to playlist opens its menu" $f.menu "menu=$($f.menu)"
        Act "w.closeMenu()" 400
        $f = Fires "document.querySelector('.main .song-more')?.click()" 600
        Check "collections" "song corner opens More options" $f.menu "menu=$($f.menu)"
        Act "w.closeMenu()" 400
        $f = Fires "document.querySelector('.main .song-credits')?.click()" 1500
        Check "collections" "song Credits opens its dialog" $f.dialog "dialog=$($f.dialog)"
        Act "w.esc()" 500
        Act "const c = document.querySelector('.dialog button[aria-label]'); if (c) c.click()" 400
        $before = Crumb
        Act "document.querySelector('.main .song-artists-dim a')?.click()" 1800
        Check "collections" "song artist in the title opens the artist" ((Crumb) -ne $before) "crumb '$before' to '$(Crumb)'"
      }
    }
  }

  # The profile's own values back, as they were before this run.
  $restore = @()
  foreach ($k in "lyricsSize", "discographyView") {
    $v = $kept.$k
    $restore += if ($null -eq $v) { "localStorage.removeItem('$k')" } else { "localStorage.setItem('$k', '$v')" }
  }
  Eval ($restore -join "; ") | Out-Null
  $now = Eval "JSON.stringify({ lyricsSize: localStorage.lyricsSize ?? null, discographyView: localStorage.discographyView ?? null })" | ConvertFrom-Json
  Check "collections" "profile storage restored" ($now.lyricsSize -eq $kept.lyricsSize -and $now.discographyView -eq $kept.discographyView) "lyricsSize=$($now.lyricsSize) discographyView=$($now.discographyView)"
  SetSize 1280 800
}
