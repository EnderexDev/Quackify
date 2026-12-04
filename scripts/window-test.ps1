<#
Tests the app's frameless window (its own title bar and window buttons) without touching the
person at this PC.

THE RULE, above everything else in this file and in any copy of it:
  - Never move the real mouse, never send a real key (no SendInput, mouse_event, SetCursorPos,
    SendKeys), never steal focus (no SetForegroundWindow, no activating ShowWindow on the user's
    desktop), never leave a window in front of the user.
  - The app runs on a separate Windows desktop (CreateDesktop + STARTUPINFO.lpDesktop): nothing on
    it shows on the user's screens or takes their focus, and maximise, minimise and restore are
    safe there. With -Desktop "" it runs on the user's desktop instead, hidden at start
    (--minimized), shown with SW_SHOWNOACTIVATE above every monitor, and every window command
    (minimise, maximise, close) is only recorded, never run. That mode has NOT been run yet
    (04/12/26): try it once while nobody uses the PC, and never with -CloseToTrayOff, which
    really closes the window.
  - Buttons are clicked inside the page, through WebView2's DevTools port. Resize borders are asked
    with WM_NCHITTEST. Captures use PrintWindow with PW_RENDERFULLCONTENT.
  - A drag is never started: a recorder wrapped around the page's IPC (Tauri sends every invoke
    through fetch to ipc.localhost) holds start_dragging and internal_toggle_maximize back, and
    the drag probes run only after a harmless invoke proved the recorder sees the calls.
  - Every app started here is closed by the PID it was started with, never by process name.
  - What only a real mouse proves (dragging the window, resizing with it) stays for a person.

Usage (build the Dev exe first: npx tauri build --debug --no-bundle --config src-tauri/tauri.dev.conf.json):
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\window-test.ps1 `
    -Exe src-tauri\target\debug\quackify.exe [-Port 9333] [-Out shots\kit] [-Desktop QuackWindowTest]
    [-Screens shell,splash,login,webbar,crash] [-SkipExtras]
  powershell ... -CloseToTrayOff [-SettingsFile "$env:APPDATA\dev.enderex.quackify.dev\settings.json"]
    (the settings file is copied, changed for the run, written back and compared by hash)

Screens are reached without logging in or out: the recorder below answers spotify_restore in the
app's place (never answering: the splash; logged out: the login; logged out with the web player
on: its bar, web_player_open answered too; a name that is not text: the crash screen).

Measured limits (04/12/26): on a separate desktop, maximise through the app's own call flips
IsZoomed, the page size and the icon, but the window rect stays put and PrintWindow comes back
black (a framed build does the same, so it is the desktop, not the app). The geometry of a real
maximise, and dragging or resizing with a real mouse, stay for a person to check.

The exe must be one whose identifier differs from the copy the user runs (a Dev build), or its
single-instance plugin hands the launch to the user's app. The script refuses an exe that carries
no "-Identifier" string.

The first half (Launch, Connect, Eval, Reload, HitTests, Shot) is generic; the Quackify checks
follow under "Quackify". Another app copies the file and rewrites that half.
#>
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [int]$Port = 9333,
  [string]$Out = "D:\worktrees\Quackify\shots\kit",
  [string]$Desktop = "QuackWindowTest",
  [string]$Title = "Quackify Dev",
  [string]$Identifier = "dev.enderex.quackify.dev",
  [string[]]$Screens = @("shell", "splash", "login", "webbar", "crash"),
  [switch]$SkipExtras,
  [switch]$CloseToTrayOff,
  [string]$SettingsFile = "$env:APPDATA\dev.enderex.quackify.dev\settings.json"
)
$ErrorActionPreference = "Stop"
$Exe = (Resolve-Path $Exe).Path
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -ReferencedAssemblies System.Drawing -Path (Join-Path $PSScriptRoot "window-test.cs")
[QW]::DpiAware()

# ---------------------------------------------------------------- generic ----

$script:results = New-Object System.Collections.Generic.List[object]
function Check([string]$surface, [string]$name, [bool]$ok, $detail = "") {
  $script:results.Add([pscustomobject]@{ surface = $surface; check = $name; ok = $ok; detail = "$detail" })
  "{0,-5} {1,-14} {2,-34} {3}" -f ($(if ($ok) { "ok" } else { "FAIL" })), $surface, $name, $detail
}

# The exe carries its identifier as a plain string: a Dev build, never the user's own app.
$bytes = [IO.File]::ReadAllBytes($Exe)
if ([Text.Encoding]::ASCII.GetString($bytes).IndexOf($Identifier) -lt 0) { throw "$Exe does not carry ${Identifier}, refusing to run it" }
$bytes = $null

# A WebView2 left running on the same profile would ignore the DevTools flag.
$profileDir = Join-Path $env:LOCALAPPDATA $Identifier
$left = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? { $_.CommandLine -like "*$profileDir*" })
if ($left.Count) { throw "A WebView2 is already running on $profileDir (an open copy of this app?): close it first" }
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw "Port $Port is taken" }

# The user desktop foreground, sampled every 50 ms until the end: proof that no test window took it.
[QW]::Watch()

function Launch {
  if ($Desktop) { if (-not [QW]::OpenDesk($Desktop)) { throw "CreateDesktop failed" } }
  # The flags join the app's own (wry's --disable-features list included): measured on WebView2 158.
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows"
  # --minimized: the app keeps its window hidden at start (desktop.rs), so nothing pops up.
  $script:procId = [QW]::Launch($Exe, "--minimized")
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null
  $script:hwnd = [IntPtr]::Zero
  for ($i = 0; $i -lt 40 -and $script:hwnd -eq [IntPtr]::Zero; $i++) {
    Start-Sleep 1
    if (-not (Get-Process -Id $script:procId -ErrorAction SilentlyContinue)) { throw "The app exited at start (see its log)" }
    $script:hwnd = [QW]::TopWindows($script:procId) | ? { [QW]::TitleOf($_) -eq $Title } | Select-Object -First 1
    if (-not $script:hwnd) { $script:hwnd = [IntPtr]::Zero }
  }
  if ($script:hwnd -eq [IntPtr]::Zero) { throw "No window titled $Title" }
  $browser = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? { $_.CommandLine -like "*$profileDir*" -and $_.CommandLine -notmatch "--type=" } | Select-Object -First 1
  if ($browser -and $browser.CommandLine -notmatch "--remote-debugging-port=$Port") { throw "WebView2 started without the DevTools port" }
  $script:viewPids = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? { $_.CommandLine -like "*$profileDir*" } | % { [int]$_.ProcessId })
  # Placed before it is ever shown: on the user's desktop, above every monitor.
  $x = 100; $y = 100
  if (-not $Desktop) { $x = 0; $y = -4000 }
  [QW]::Place($script:hwnd, $x, $y, 1280, 800) | Out-Null
  [QW]::Show($script:hwnd, [QW]::SW_SHOWNOACTIVATE) | Out-Null
}

function Stop-App {
  if ($script:cdp) { $script:cdp.Dispose(); $script:cdp = $null }
  if ($script:procId -and (Get-Process -Id $script:procId -ErrorAction SilentlyContinue)) { Stop-Process -Id $script:procId -Force }
  for ($i = 0; $i -lt 20; $i++) {
    $alive = [bool](Get-Process -Id $script:procId -ErrorAction SilentlyContinue)
    $views = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? { $_.CommandLine -like "*$profileDir*" }).Count
    if (-not $alive -and $views -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  "stopped pid $($script:procId): alive=$alive, webview2 on its profile=$views"
  [QW]::CloseDesk()
}

# DevTools: one session on the page of the window labelled "main" (the tray menu is a page too).
function Connect {
  for ($i = 0; $i -lt 30; $i++) {
    # Assigned first: Windows PowerShell passes a JSON array down a pipe as one object.
    $targets = @()
    try { $raw = Invoke-RestMethod "http://127.0.0.1:$Port/json" -TimeoutSec 3; $targets = @($raw | ? { $_.type -eq "page" }) } catch { }
    foreach ($t in $targets) {
      $c = [Cdp]::new([string]$t.webSocketDebuggerUrl)
      $script:cdp = $c
      $label = $null
      try { $label = Eval "window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? null" } catch { }
      if ($label -eq "main") { return }
      $c.Dispose(); $script:cdp = $null
    }
    Start-Sleep 1
  }
  throw "No DevTools page for the main window on port $Port"
}

function Send([string]$method, $params = @{}) {
  $json = if ($params -is [string]) { $params } else { $params | ConvertTo-Json -Compress -Depth 10 }
  $r = $script:cdp.Send($method, $json) | ConvertFrom-Json
  if ($r.error) { throw "DevTools $method : $($r.error.message)" }
  $r.result
}

function Eval([string]$expr) {
  $r = Send "Runtime.evaluate" @{ expression = $expr; returnByValue = $true; awaitPromise = $true }
  if ($r.exceptionDetails) { throw "page: $($r.exceptionDetails.text) $($r.exceptionDetails.exception.description)" }
  $r.result.value
}

function WaitFor([string]$expr, [int]$seconds = 20) {
  # A page in the middle of a reload answers with an error: asked again.
  for ($i = 0; $i -lt $seconds * 4; $i++) { try { if (Eval $expr) { return $true } } catch { }; Start-Sleep -Milliseconds 250 }
  $false
}

# The IPC recorder: every invoke the page makes goes through fetch to ipc.localhost (Tauri 2 on
# Windows). It logs each command in window.__qtCalls, answers the ones in cfg.block with null
# without sending them, answers cfg.fake[cmd] in place of the app ("__pending__" never answers),
# and answers localStorage.getItem for the keys in cfg.storage (nothing is written to storage).
$recorder = @'
(() => {
  const cfg = (window.__qtCfg = __CFG__);
  const calls = (window.__qtCalls = []);
  const bodies = (window.__qtBodies = []);
  const ok = (v) => new Response(JSON.stringify(v === undefined ? null : v), { headers: { "Tauri-Response": "ok", "Content-Type": "application/json" } });
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const m = /^(?:https?:\/\/ipc\.localhost|ipc:\/\/localhost)\/([^?#]+)/.exec(url);
    if (m) {
      const cmd = decodeURIComponent(m[1]);
      calls.push(cmd);
      bodies.push(typeof (init && init.body) === "string" ? init.body : "");
      if (cfg.block.includes(cmd)) return Promise.resolve(ok(null));
      if (has(cfg.fake, cmd)) return cfg.fake[cmd] === "__pending__" ? new Promise(() => {}) : Promise.resolve(ok(cfg.fake[cmd]));
    }
    return realFetch(input, init);
  };
  const getItem = Storage.prototype.getItem;
  Storage.prototype.getItem = function (k) {
    if (this === window.localStorage && has(cfg.storage, k)) return cfg.storage[k];
    return getItem.call(this, k);
  };
})();
'@
$script:recorderId = $null

# Reloads the page with the recorder set to cfg (block, fake, storage), then waits for $ready.
function Reload($cfg, [string]$ready) {
  Send "Page.enable" | Out-Null
  if ($script:recorderId) { Send "Page.removeScriptToEvaluateOnNewDocument" @{ identifier = $script:recorderId } | Out-Null }
  $src = $recorder.Replace("__CFG__", ($cfg | ConvertTo-Json -Compress -Depth 10))
  $script:recorderId = (Send "Page.addScriptToEvaluateOnNewDocument" @{ source = $src }).identifier
  Send "Page.reload" @{ ignoreCache = $true } | Out-Null
  $script:root = $null
  Start-Sleep -Milliseconds 800
  if (-not (WaitFor "!!window.__qtCalls && !!document.querySelector('$ready')" 30)) { throw "The page never showed $ready" }
  Start-Sleep -Milliseconds 600
}

# Proves the recorder sees invokes right now (Tauri falls back to postMessage, past fetch, after a
# failed fetch): a harmless read must land in __qtCalls. Drag probes run only after this.
function RecorderLive {
  [bool](Eval "(async () => { const n = __qtCalls.length; await window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized', { label: 'main' }).catch(() => {}); return __qtCalls.slice(n).includes('plugin:window|is_maximized'); })()")
}

function Shot([string]$name) { "  capture $name : " + [QW]::Shot($script:hwnd, (Join-Path $Out "$name.png")) }

# Forces :hover on the first element matching $selector (CSS.forcePseudoState), or clears it.
function ForceHover([string]$selector, [bool]$on) {
  # The document once per page load: asking again renumbers the nodes, and a state forced on the old
  # number is then never cleared.
  if (-not $script:root) {
    Send "DOM.enable" | Out-Null; Send "CSS.enable" | Out-Null
    $script:root = (Send "DOM.getDocument" @{ depth = 0 }).root.nodeId
  }
  $root = $script:root
  $node = (Send "DOM.querySelector" @{ nodeId = $root; selector = $selector }).nodeId
  if (-not $node) { throw "no $selector" }
  Send "CSS.forcePseudoState" @{ nodeId = $node; forcedPseudoClasses = @($(if ($on) { "hover" })) } | Out-Null
}

# WM_NCHITTEST where a person aims for a resize, as Windows asks it: the window under the point
# (WindowFromPoint) and, when that one answers HTTRANSPARENT, the top-level window. A frameless Tauri
# window with its shadow resizes from the invisible margin around the visible frame (left, right,
# bottom) and from a strip at the top of the client area (a child window, TAURI_DRAG_RESIZE_BORDERS).
function HitTests([string]$surface) {
  $w = [QW]::Rect($script:hwnd); $f = [QW]::FrameRect($script:hwnd); $c = [QW]::ClientRect($script:hwnd)
  "  rects: window $($w -join ",") frame $($f -join ",") client $($c -join ",") dpi $([QW]::Dpi($script:hwnd))"
  $xl = [int][Math]::Floor(($w[0] + $f[0]) / 2); $xr = [int][Math]::Floor(($f[2] + $w[2]) / 2)
  $yb = [int][Math]::Floor(($f[3] + $w[3]) / 2); $yt = $c[1] + 1
  if ($f[0] -le $w[0]) { $xl = $f[0] + 1 }; if ($f[2] -ge $w[2]) { $xr = $f[2] - 2 }; if ($f[3] -ge $w[3]) { $yb = $f[3] - 2 }
  $mx = [int](($f[0] + $f[2]) / 2); $my = [int](($f[1] + $f[3]) / 2)
  $points = [ordered]@{
    left = @($xl, $my, "LEFT"); right = @($xr, $my, "RIGHT"); top = @($mx, $yt, "TOP"); bottom = @($mx, $yb, "BOTTOM")
    topleft = @($xl, $yt, "TOPLEFT"); topright = @($xr, $yt, "TOPRIGHT"); bottomleft = @($xl, $yb, "BOTTOMLEFT"); bottomright = @($xr, $yb, "BOTTOMRIGHT")
    "inside left" = @(($c[0] + 3), $my, "CLIENT"); "inside right" = @(($c[2] - 4), $my, "CLIENT")
    "inside top (bar)" = @($mx, ($c[1] + 20), "CLIENT"); "inside bottom" = @($mx, ($c[3] - 4), "CLIENT")
    middle = @($mx, $my, "CLIENT")
  }
  foreach ($k in $points.Keys) {
    $p = $points[$k]
    $under = [QW]::Under($p[0], $p[1])
    $code = [QW]::HitTest($under, $p[0], $p[1])
    $by = [QW]::ClassOf($under)
    if ($code -eq -1) { $code = [QW]::HitTest($script:hwnd, $p[0], $p[1]); $by = "$by, then the top-level" }
    $name = [QW]::HitName($code)
    # Inside the page, the top edge is the page's own (WindowEdges): the element under the point says.
    if ($name -eq "CLIENT" -and $p[2] -match "^TOP") {
      $scale = [QW]::Dpi($script:hwnd) / 96.0
      $cx = ($p[0] - $c[0]) / $scale; $cy = ($p[1] - $c[1]) / $scale
      $el = Eval "(() => { const e = document.elementFromPoint($cx, $cy); return e ? e.className + ' ' + getComputedStyle(e).cursor : 'none'; })()"
      $want = @{ TOP = "window-edge top ns-resize"; TOPLEFT = "window-edge top-left nwse-resize"; TOPRIGHT = "window-edge top-right nesw-resize" }[$p[2]]
      if ($el -eq $want) { $name = $p[2]; $by = "$by, the page's edge ($el)" } else { $by = "$by, page element: $el" }
    }
    Check $surface "hit $k" ($name -eq $p[2]) "$name (answered by $by at $($p[0]),$($p[1]))"
  }
}

# The page's own top resize edge (WindowEdges): present, thin, above the buttons, and its press
# asks Windows for a resize from the right side (held back here).
function Edges([string]$surface, [string]$bar) {
  $r = Eval @"
JSON.stringify([...document.querySelectorAll('.window-edge')].map((e) => {
  const b = e.getBoundingClientRect();
  const n = __qtCalls.length;
  e.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
  const i = __qtCalls.slice(n).indexOf('plugin:window|start_resize_dragging');
  return { cls: e.className.replace('window-edge ', ''), top: b.top, h: b.height, l: Math.round(b.left), r: Math.round(b.right), cursor: getComputedStyle(e).cursor,
    asked: i < 0 ? 'none' : __qtBodies[n + i], z: getComputedStyle(e).zIndex };
}))
"@ | ConvertFrom-Json
  $want = @{ top = "North"; "top-left" = "NorthWest"; "top-right" = "NorthEast" }
  Check $surface "3 top edges" ($r.Count -eq 3) (($r | % { "$($_.cls) $($_.l)-$($_.r) h$($_.h) $($_.cursor)" }) -join "; ")
  foreach ($e in $r) { Check $surface "edge $($e.cls) resizes" ($e.asked -match "`"$($want[$e.cls])`"") $e.asked }
  $wcTop = Eval "document.querySelector('$bar .window-controls').getBoundingClientRect().top"
  Check $surface "edge above the buttons" (@($r | ? { $_.top + $_.h -gt $wcTop }).Count -eq 0) "edge ends $(($r | % { $_.top + $_.h }) | Select-Object -First 1), buttons start $wcTop"
}

# ---------------------------------------------------------------- Quackify ----

$BLOCK_DRAG = @("plugin:window|start_dragging", "plugin:window|internal_toggle_maximize", "plugin:window|start_resize_dragging", "settings_set_language")
$WINDOW_CMDS = @("plugin:window|minimize", "plugin:window|toggle_maximize", "plugin:window|close")
$LABELS = @{
  pt = @("Minimizar", "Maximizar", "Fechar", "Restaurar")
  en = @("Minimize", "Maximize", "Close", "Restore")
}
$SURFACES = [ordered]@{
  shell  = @{ bar = ".topbar"; fake = @{}; storage = @{} }
  splash = @{ bar = ".window-strip"; fake = @{ spotify_restore = "__pending__" }; storage = @{ profile = $null } }
  login  = @{ bar = ".window-strip"; fake = @{ spotify_restore = @{ logged_in = $false; username = $null } }; storage = @{ profile = $null; webPlayer = $null } }
  # A real render failure: the avatar gets an object for a name (Avatar calls name.slice).
  crash  = @{ bar = ".crash .window-strip"; fake = @{ spotify_restore = @{ logged_in = $true; username = @{} } }; storage = @{ profile = $null } }
  webbar = @{ bar = ".web-player-bar"; fake = @{ spotify_restore = @{ logged_in = $false; username = $null }; web_player_open = $null; web_player_close = $null }; storage = @{ profile = $null; webPlayer = "1" } }
}
$READY = @{ crash = ".crash .window-strip .window-controls"; shell = ".topbar .window-controls"; splash = ".splash .window-strip"; login = ".login .window-strip"; webbar = ".web-player-bar .window-controls" }

function Cfg($s, [string]$lang, [string[]]$block) {
  $storage = @{ lang = $lang }; foreach ($k in $s.storage.Keys) { $storage[$k] = $s.storage[$k] }
  @{ block = $block; fake = $s.fake; storage = $storage }
}

# The three buttons of $bar: labels, tooltips, size.
function Labels([string]$surface, [string]$bar, [string]$lang) {
  $l = $LABELS[$lang]
  $got = Eval "JSON.stringify([...document.querySelectorAll('$bar .window-controls button')].map(b => [b.getAttribute('aria-label'), b.title, Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]))" | ConvertFrom-Json
  Check $surface "3 buttons ($lang)" ($got.Count -eq 3) (($got | % { $_ -join "/" }) -join "  ")
  if ($got.Count -ne 3) { return }
  Check $surface "minimise label ($lang)" ($got[0][0] -eq $l[0] -and $got[0][1] -eq $l[0]) "$($got[0][0]) / $($got[0][1])"
  $max = [QW]::Maximized($script:hwnd)
  $want = if ($max) { $l[3] } else { $l[1] }
  Check $surface "maximise label ($lang)" ($got[1][0] -eq $want -and $got[1][1] -eq $want) "$($got[1][0]) / $($got[1][1]) (zoomed=$max)"
  Check $surface "close label ($lang)" ($got[2][0] -eq $l[2] -and $got[2][1] -eq $l[2]) "$($got[2][0]) / $($got[2][1])"
  Check $surface "button size 30x30" (($got | ? { $_[2] -ne 30 -or $_[3] -ne 30 }).Count -eq 0) (($got | % { "$($_[2])x$($_[3])" }) -join " ")
}

# Which elements start a drag: a synthetic mousedown on each, start_dragging held back.
function DragMap([string]$surface, [string]$bar, $drag, $nodrag) {
  if (-not (RecorderLive)) { Check $surface "recorder live" $false "drag probes skipped"; return }
  Check $surface "recorder live" $true
  $probe = @'
(sel, detail) => {
  const els = [...document.querySelectorAll(sel)];
  if (!els.length) return "missing";
  return els.map((el) => {
    const n = __qtCalls.length;
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, button: 0, detail }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true, button: 0, detail }));
    return __qtCalls.slice(n).filter((c) => /start_dragging|toggle_maximize/.test(c)).join("+") || "none";
  }).join(",");
}
'@
  foreach ($sel in $drag) {
    $r = Eval "($probe)('$sel', 1)"
    Check $surface "drags: $sel" ($r -and $r -notmatch "none|missing") $r
  }
  foreach ($sel in $nodrag) {
    $r = Eval "($probe)('$sel', 1)"
    Check $surface "no drag: $sel" ($r -and $r -notmatch "start_dragging|missing") $r
  }
  $r = Eval "($probe)('$bar', 2)"
  Check $surface "double click maximises" ($r -match "internal_toggle_maximize") $r
}

# What a real click would land on (clicks and synthetic presses skip that): the element at the
# centre of each button must be the button, and an empty point of the bar (just left of the
# buttons) must start a drag.
function Landing([string]$surface, [string]$bar) {
  if (-not (RecorderLive)) { Check $surface "recorder live" $false "landing checks skipped"; return }
  $r = Eval @"
JSON.stringify((() => {
  const btns = [...document.querySelectorAll('$bar .window-controls button')];
  const onButtons = btns.map((b) => {
    const r = b.getBoundingClientRect();
    const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return e && e.closest('button') === b ? 'ok' : (e ? e.className || e.tagName : 'none');
  });
  const wc = document.querySelector('$bar .window-controls').getBoundingClientRect();
  const x = wc.left - 4, y = wc.top + wc.height / 2;
  const el = document.elementFromPoint(x, y);
  const n = __qtCalls.length;
  if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1 }));
  const drag = __qtCalls.slice(n).includes('plugin:window|start_dragging');
  return { onButtons, empty: el ? (el.className || el.tagName) : 'none', drag, at: Math.round(x) + ',' + Math.round(y) };
})())
"@ | ConvertFrom-Json
  Check $surface "click lands on buttons" (@($r.onButtons | ? { $_ -ne "ok" }).Count -eq 0) ($r.onButtons -join ", ")
  Check $surface "empty bar point drags" $r.drag "$($r.empty) at $($r.at)"
}

# Each button calls its window command (held back here, so nothing moves).
function Wiring([string]$surface, [string]$bar) {
  $r = Eval "JSON.stringify([...document.querySelectorAll('$bar .window-controls button')].map(b => { const n = __qtCalls.length; b.click(); return __qtCalls.slice(n).filter(c => c.startsWith('plugin:window|')).join('+'); }))" | ConvertFrom-Json
  Check $surface "minimise calls" ($r[0] -eq "plugin:window|minimize") $r[0]
  Check $surface "maximise calls" ($r[1] -eq "plugin:window|toggle_maximize") $r[1]
  Check $surface "close calls" ($r[2] -eq "plugin:window|close") $r[2]
}

function CloseHover([string]$surface, [string]$bar, [string]$capture) {
  $rest = Eval "[...document.querySelectorAll('$bar .window-controls button')].map(b => getComputedStyle(b).backgroundColor).join(' | ')"
  ForceHover "$bar .window-controls .close" $true
  Start-Sleep -Milliseconds 400
  $bg = Eval "getComputedStyle(document.querySelector('$bar .window-controls .close')).backgroundColor"
  Check $surface "close hover red" ($bg -eq "rgb(229, 72, 77)") $bg
  if ($capture) { Shot $capture }
  ForceHover "$bar .window-controls .close" $false
  # The other buttons' hover stays neutral.
  ForceHover "$bar .window-controls button" $true
  Start-Sleep -Milliseconds 400
  $bg2 = Eval "getComputedStyle(document.querySelector('$bar .window-controls button')).backgroundColor"
  Check $surface "minimise hover not red" ($bg2 -ne "rgb(229, 72, 77)") $bg2
  ForceHover "$bar .window-controls button" $false
  # The buttons fade (150 ms): the next capture waits for the end.
  Start-Sleep -Milliseconds 400
  $after = Eval "[...document.querySelectorAll('$bar .window-controls button')].map(b => getComputedStyle(b).backgroundColor).join(' | ')"
  Check $surface "hover cleared" ($after -eq $rest) "before $rest, after $after"
}

# Nothing in the top bar overlaps the window buttons, and they stay inside the window.
function Fit([string]$surface, [string]$bar) {
  $r = Eval @"
JSON.stringify((() => {
  const wc = document.querySelector('$bar .window-controls').getBoundingClientRect();
  const hits = [];
  for (const el of document.querySelectorAll('$bar *, .avatar-menu')) {
    if (el.closest('.window-controls') || el.contains(document.querySelector('$bar .window-controls'))) continue;
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || getComputedStyle(el).visibility === 'hidden') continue;
    if (b.right > wc.left + 0.5 && b.left < wc.right - 0.5 && b.bottom > wc.top + 0.5 && b.top < wc.bottom - 0.5) hits.push(el.className || el.tagName);
  }
  const barEl = document.querySelector('$bar');
  const hint = document.querySelector('.topbar-hint');
  const avatar = document.querySelector('.avatar-btn');
  return { w: innerWidth, left: Math.round(wc.left), right: Math.round(wc.right), overflow: barEl.scrollWidth - barEl.clientWidth, hits,
    hint: hint && getComputedStyle(hint).display !== 'none' ? Math.round(hint.getBoundingClientRect().right) : null,
    avatar: avatar ? [Math.round(avatar.getBoundingClientRect().left), Math.round(avatar.getBoundingClientRect().right)] : null };
})())
"@ | ConvertFrom-Json
  Check $surface "buttons inside ($($r.w)px)" ($r.right -le $r.w -and $r.left -ge 0 -and $r.overflow -le 0) "controls $($r.left)-$($r.right), bar overflow $($r.overflow), Ctrl K ends $($r.hint), avatar $($r.avatar -join '-')"
  Check $surface "no overlap ($($r.w)px)" ($r.hits.Count -eq 0) ($r.hits -join ", ")
}

function SetTheme([string]$t) { Eval "document.documentElement.dataset.theme = '$t'" | Out-Null; Start-Sleep -Milliseconds 500 }

# Sizes the window so the page is $css CSS pixels wide.
function SetWidth([int]$css) {
  $w = [QW]::Rect($script:hwnd); $c = [QW]::ClientRect($script:hwnd)
  $scale = [QW]::Dpi($script:hwnd) / 96.0
  $extra = ($w[2] - $w[0]) - ($c[2] - $c[0])
  [QW]::Place($script:hwnd, $w[0], $w[1], [int][Math]::Round($css * $scale) + $extra, $w[3] - $w[1]) | Out-Null
  Start-Sleep -Milliseconds 900
}

function RunSurface([string]$name) {
  $s = $SURFACES[$name]; $bar = $s.bar
  "--- $name"
  Reload (Cfg $s "pt" ($BLOCK_DRAG + $WINDOW_CMDS)) $READY[$name]
  Labels $name $bar "pt"
  Wiring $name $bar
  $nodrag = @("$bar .window-controls button", "$bar .window-controls button svg")
  switch ($name) {
    "shell" {
      DragMap $name $bar @(".topbar", ".topbar .brand", ".topbar .brand .app-logo", ".topbar .brand-name", ".topbar .topbar-end", ".topbar .window-controls") (
        $nodrag + @(".topbar .nav-arrows button", ".topbar .segmented", ".topbar .seg-btn", ".topbar .topbar-search", ".topbar .topbar-hint", ".topbar .avatar-btn", ".topbar .avatar-btn .avatar"))
    }
    "webbar" {
      DragMap $name $bar @(".web-player-bar", ".web-player-bar .app-logo", ".web-player-bar strong", ".web-player-pill", ".web-player-note", ".web-player-bar .window-controls") (
        $nodrag + @(".web-player-bar .pill-button"))
    }
    "splash" {
      DragMap $name $bar @(".window-strip", "$bar .window-controls") ($nodrag + @(".splash-ring"))
    }
    "login" {
      DragMap $name $bar @(".window-strip", "$bar .window-controls") ($nodrag + @(".login-button", ".login h1"))
    }
    "crash" {
      DragMap $name $bar @(".crash .window-strip", "$bar .window-controls") ($nodrag + @(".crash .pill-btn", ".crash h3"))
    }
  }
  Edges $name $bar
  Landing $name $bar
  foreach ($theme in "dark", "light") {
    SetTheme $theme
    Fit $name $bar
    CloseHover $name $bar "$name-$theme-closehover"
    Shot "$name-$theme"
  }
  SetTheme "dark"
  HitTests $name
  # English: the same screen with the language read as English.
  Reload (Cfg $s "en" ($BLOCK_DRAG + $WINDOW_CMDS)) $READY[$name]
  Labels $name $bar "en"
}

# The shell's own extra checks: the avatar menu, the narrow layout, and the real window commands.
function ShellExtras {
  $s = $SURFACES.shell
  "--- shell: avatar menu, narrow layout, window commands"
  Reload (Cfg $s "pt" ($BLOCK_DRAG + $WINDOW_CMDS)) $READY.shell
  Eval "document.querySelector('.avatar-btn').click()" | Out-Null
  Start-Sleep -Milliseconds 500
  Fit "shell" ".topbar"
  $m = Eval "JSON.stringify((() => { const m = document.querySelector('.avatar-menu').getBoundingClientRect(), a = document.querySelector('.avatar-btn').getBoundingClientRect(), w = document.querySelector('.topbar .window-controls').getBoundingClientRect(); return { menuRight: Math.round(m.right), avatarRight: Math.round(a.right), wcLeft: Math.round(w.left), menuTop: Math.round(m.top), barBottom: Math.round(w.bottom) }; })())" | ConvertFrom-Json
  Check "shell" "avatar menu under avatar" ([Math]::Abs($m.menuRight - $m.avatarRight) -le 2 -and $m.menuRight -le $m.wcLeft) "menu right $($m.menuRight), avatar right $($m.avatarRight), buttons start $($m.wcLeft)"
  Shot "shell-dark-avatarmenu"
  Eval "document.querySelector('.avatar-btn').click()" | Out-Null

  SetWidth 960
  foreach ($theme in "dark", "light") { SetTheme $theme; Fit "shell" ".topbar"; Shot "shell-$theme-960" }
  SetTheme "dark"
  $w = [QW]::Rect($script:hwnd); [QW]::Place($script:hwnd, $w[0], $w[1], 1280, 800) | Out-Null; Start-Sleep -Milliseconds 900

  if (-not $Desktop) { "  (user desktop: minimise, maximise and close are only recorded, see Wiring)"; return }
  # The real commands, on the test desktop only. State() is logged after each step.
  function State([string]$step) { "  [$step] zoomed=$([QW]::Maximized($script:hwnd)) iconic=$([QW]::Minimized($script:hwnd)) rect=$(([QW]::Rect($script:hwnd)) -join ",") $([QW]::Placement($script:hwnd)) page=$(Eval "innerWidth + 'x' + innerHeight")" }
  function Btn([int]$i) { Eval "document.querySelectorAll('.topbar .window-controls button')[$i].click()" | Out-Null; Start-Sleep 3 }
  function MaxLabel { Eval "document.querySelectorAll('.topbar .window-controls button')[1].getAttribute('aria-label')" }
  Reload (Cfg $s "pt" $BLOCK_DRAG) $READY.shell
  State "start"
  Btn 1; State "maximise clicked"
  $label = MaxLabel
  Check "shell" "maximise maximises" ([QW]::Maximized($script:hwnd)) "zoomed=$([QW]::Maximized($script:hwnd))"
  Check "shell" "icon flips to Restaurar" ($label -eq "Restaurar") $label
  $edges = Eval "document.querySelectorAll('.window-edge').length"
  Check "shell" "no resize edge when maximised" ($edges -eq 0) "$edges edges"
  Fit "shell" ".topbar"
  Shot "shell-dark-maximized"
  Btn 1; State "restore clicked"
  $label = MaxLabel
  Check "shell" "restore restores" (-not [QW]::Maximized($script:hwnd)) "zoomed=$([QW]::Maximized($script:hwnd))"
  Check "shell" "icon flips back to Maximizar" ($label -eq "Maximizar") $label
  $edges = Eval "document.querySelectorAll('.window-edge').length"
  Check "shell" "resize edge back when restored" ($edges -eq 3) "$edges edges"
  Btn 0; State "minimise clicked"
  Check "shell" "minimise minimises" ([QW]::Minimized($script:hwnd)) "iconic=$([QW]::Minimized($script:hwnd))"
  # Back as the taskbar brings it (WM_SYSCOMMAND SC_RESTORE), on the test desktop.
  [QW]::SysRestore($script:hwnd) | Out-Null; Start-Sleep 3; State "taskbar restore"
  $label = MaxLabel
  Check "shell" "restored after minimise" (-not [QW]::Minimized($script:hwnd) -and -not [QW]::Maximized($script:hwnd) -and $label -eq "Maximizar") "label=$label"
  # Maximised, minimised, back from the taskbar: maximised again, with the restore icon.
  Btn 1; State "maximise clicked"
  Btn 0; State "minimise clicked"
  [QW]::SysRestore($script:hwnd) | Out-Null; Start-Sleep 3; State "taskbar restore"
  $label = MaxLabel
  Check "shell" "max, min, back keeps max" ([QW]::Maximized($script:hwnd) -and $label -eq "Restaurar") "zoomed=$([QW]::Maximized($script:hwnd)) label=$label"
  if ([QW]::Maximized($script:hwnd)) { Btn 1; State "restore clicked" }
  # Close, with "close to tray" as saved in the settings file.
  $tray = (Get-Content $SettingsFile -Raw | ConvertFrom-Json).close_to_tray
  Btn 2
  $alive = [bool](Get-Process -Id $script:procId -ErrorAction SilentlyContinue)
  $visible = $alive -and [QW]::Exists($script:hwnd) -and [QW]::Visible($script:hwnd)
  if ($tray) { Check "shell" "close goes to tray (setting on)" ($alive -and -not $visible) "alive=$alive visible=$visible" }
  else { Check "shell" "close quits (setting off)" (-not $alive) "alive=$alive" }
}

# ---------------------------------------------------------------- run ----

try {
  if ($CloseToTrayOff) {
    # The other half of the close button: with "close to tray" off it quits, like the old X.
    $backup = Get-Content $SettingsFile -Raw
    $hash = (Get-FileHash $SettingsFile).Hash
    try {
      $j = $backup | ConvertFrom-Json; $j.close_to_tray = $false
      [IO.File]::WriteAllText($SettingsFile, ($j | ConvertTo-Json -Depth 10))
      Launch; Connect
      if (-not (WaitFor "!!document.querySelector('.topbar .window-controls')" 40)) { throw "no shell" }
      Eval "document.querySelectorAll('.topbar .window-controls button')[2].click()" | Out-Null
      $gone = $false
      for ($i = 0; $i -lt 20 -and -not $gone; $i++) { Start-Sleep -Milliseconds 500; $gone = -not (Get-Process -Id $script:procId -ErrorAction SilentlyContinue) }
      Check "shell" "close quits (setting off)" $gone "exited=$gone"
    } finally {
      Stop-App
      [IO.File]::WriteAllText($SettingsFile, $backup)
      Check "settings" "settings file restored" ((Get-FileHash $SettingsFile).Hash -eq $hash) $SettingsFile
    }
  } else {
    Launch; Connect
    foreach ($name in $Screens) { if ($name) { RunSurface $name } }
    if (-not $SkipExtras) { ShellExtras }
  }
} finally {
  if (-not $CloseToTrayOff) { Stop-App }
  # Which processes held the user desktop foreground during the test: never the app or its WebView2.
  $fgSeen = [QW]::StopWatch()
  $ours = @($script:procId) + @($script:viewPids)
  $fgList = ($fgSeen.Keys | % { "$([QW]::NameOf($_))($_) x$($fgSeen[$_])" }) -join ", "
  Check "user" "foreground never ours" (@($fgSeen.Keys | ? { $ours -contains $_ }).Count -eq 0) $fgList | Out-Host
  $script:results | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $Out "report$(if ($CloseToTrayOff) { '-tray-off' }).json") -Encoding UTF8
  $bad = @($script:results | ? { -not $_.ok })
  "{0} checks, {1} failed" -f $script:results.Count, $bad.Count
}
