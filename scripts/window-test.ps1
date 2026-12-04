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
    (-AppArgs --minimized), shown with SW_SHOWNOACTIVATE above every monitor, and every window
    command (minimise, maximise, close) is only recorded, never run. That mode has NOT been run
    yet (04/12/26): try it once while nobody uses the PC, and never with -CloseToTrayOff, which
    really closes the window.
  - Buttons are clicked inside the page, through WebView2's DevTools port. Resize borders are asked
    with WM_NCHITTEST. Captures use PrintWindow with PW_RENDERFULLCONTENT.
  - A drag is never started: a recorder wrapped around the page's IPC (Tauri sends every invoke
    through fetch to ipc.localhost) holds start_dragging and internal_toggle_maximize back, and
    the drag probes run only after a harmless invoke proved the recorder sees the calls.
  - Every app started here is closed by the PID it was started with, never by process name.
  - A copy of the app the user opened himself (not a run of this script) is never closed: the
    script stops there and says so.
  - What only a real mouse proves (dragging the window, resizing with it) stays for a person.

One run at a time per app identity: the app is single-instance with one profile folder, so runs
from several worktrees take turns. A run waits for a machine-wide lock (a named mutex per
-Identifier, freed by Windows if its holder dies) up to -WaitMinutes, printing who holds it. The
holder writes its PIDs to %LOCALAPPDATA%\window-test\<Identifier>.json; a run that finds there an
app left alive by a run that was killed ends it only with -EndLeftover, after checking that the PID
still is that app (same exe, same start time).

Usage (build the Dev exe first: npx tauri build --debug --no-bundle --config src-tauri/tauri.dev.conf.json):
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\window-test.ps1 `
    -Exe <any worktree>\src-tauri\target\debug\quackify.exe [-Port 9333] [-Out <folder>]
    [-Desktop QuackWindowTest] [-Screens shell,splash,login,webbar,crash,layout] [-SkipExtras]
    [-WaitMinutes 20] [-EndLeftover]
  powershell ... -CloseToTrayOff [-SettingsFile "$env:APPDATA\dev.enderex.quackify.dev\settings.json"]
    (the settings file is kept byte for byte, changed for the run, written back and compared by hash)
  -Out defaults to shots\window-test in the worktree this script is in (git-ignored).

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

The first half (lock, Launch, Connect, Eval, Reload, HitTests, Shot) is generic; the app's checks
follow under "Quackify". Another app copies the file and rewrites that half and the defaults of
-Title, -Identifier, -SettingsFile and -WindowLabel.
#>
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [int]$Port = 9333,
  # Empty: shots\window-test in the worktree this script is in.
  [string]$Out = "",
  [string]$Desktop = "QuackWindowTest",
  [string]$Title = "Quackify Dev",
  [string]$Identifier = "dev.enderex.quackify.dev",
  # The app's own start arguments: its way to start with the window hidden.
  [string]$AppArgs = "--minimized",
  # The Tauri label of the window under test.
  [string]$WindowLabel = "main",
  # "layout": the main window's layout (LayoutRun), apart from the title bar checks. "browse" (not
  # run by default): the browse pages (BrowseRun).
  [string[]]$Screens = @("shell", "splash", "login", "webbar", "crash", "layout"),
  [switch]$SkipExtras,
  [switch]$CloseToTrayOff,
  [string]$SettingsFile = "$env:APPDATA\dev.enderex.quackify.dev\settings.json",
  [int]$WaitMinutes = 20,
  [switch]$EndLeftover
)
$ErrorActionPreference = "Stop"
$Exe = (Resolve-Path $Exe).Path
# Windows PowerShell leaves $PSScriptRoot empty in parameter defaults: the folder is worked out here.
if (-not $Out) { $Out = Join-Path (Split-Path $PSScriptRoot -Parent) "shots\window-test" }
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -ReferencedAssemblies System.Drawing -Path (Join-Path $PSScriptRoot "window-test.cs")
[QW]::DpiAware()

# ---------------------------------------------------------------- generic ----

$script:results = New-Object System.Collections.Generic.List[object]
function Check([string]$surface, [string]$name, [bool]$ok, $detail = "") {
  $script:results.Add([pscustomobject]@{ surface = $surface; check = $name; ok = $ok; detail = "$detail" })
  "{0,-5} {1,-14} {2,-34} {3}" -f ($(if ($ok) { "ok" } else { "FAIL" })), $surface, $name, $detail
}
function Note([string]$text) { "  $(Get-Date -Format HH:mm:ss) $text" }

# The exe carries its identifier as a plain string: a Dev build, never the user's own app.
function IsDevExe([string]$path) {
  if (-not $path -or -not (Test-Path $path)) { return $false }
  [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($path)).IndexOf($Identifier) -ge 0
}
if (-not (IsDevExe $Exe)) { throw "$Exe does not carry ${Identifier}, refusing to run it" }

$profileDir = Join-Path $env:LOCALAPPDATA $Identifier
$ownerDir = Join-Path $env:LOCALAPPDATA "window-test"
$ownerFile = Join-Path $ownerDir "$Identifier.json"
New-Item -ItemType Directory -Force $ownerDir | Out-Null

function ReadOwner { if (Test-Path $ownerFile) { try { Get-Content $ownerFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $null } } }
function WriteOwner($o) { [IO.File]::WriteAllText($ownerFile, ($o | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false))) }

# ---- The lock: one run at a time per app identity ----
$script:mutex = New-Object Threading.Mutex($false, "Local\window-test-$Identifier")
$script:locked = $false
$deadline = (Get-Date).AddMinutes($WaitMinutes)
while (-not $script:locked) {
  try { $script:locked = $script:mutex.WaitOne(15000) }
  catch [Threading.AbandonedMutexException] { $script:locked = $true; Note "the previous holder of the lock died without freeing it" }
  if ($script:locked) { break }
  $o = ReadOwner
  $who = if ($o) { "harness pid $($o.harnessPid) from $($o.worktree) since $($o.started), app pid $($o.appPid)" } else { "unknown (no owner file)" }
  Note "waiting for the lock on $Identifier, held by $who"
  if ((Get-Date) -gt $deadline) { throw "Gave up after $WaitMinutes minutes waiting for the lock on $Identifier (held by $who)" }
}
Note "lock on $Identifier taken by pid $PID"

$script:procId = $null
$script:stopped = $false
try {
  # ---- An app left alive by a run that was killed (its harness PID is gone, its app PID is not) ----
  $prev = ReadOwner
  if ($prev -and $prev.appPid) {
    $p = Get-Process -Id $prev.appPid -ErrorAction SilentlyContinue
    $same = $p -and $p.Path -eq $prev.exe -and $p.StartTime.ToString("o") -eq $prev.appStart -and (IsDevExe $p.Path)
    if ($same) {
      if (-not $EndLeftover) { throw "A run that was killed left the app alive: pid $($prev.appPid) ($($prev.exe)), started $($prev.appStart). Run again with -EndLeftover to end that PID." }
      Stop-Process -Id $prev.appPid -Force
      # Termination finishes a few seconds later (measured: up to ~20 s for the debug build).
      for ($i = 0; $i -lt 60 -and (Get-Process -Id $prev.appPid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
      if (Get-Process -Id $prev.appPid -ErrorAction SilentlyContinue) { throw "pid $($prev.appPid) is still alive 30 s after it was ended" }
      Note "ended the app a killed run left: pid $($prev.appPid), gone"
    }
  }
  WriteOwner @{ harnessPid = $PID; worktree = (Split-Path $PSScriptRoot -Parent); exe = $Exe; started = (Get-Date).ToString("o"); appPid = $null; appStart = $null }

  # ---- A copy the user opened himself is never touched ----
  $views = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? { $_.CommandLine -like "*$profileDir*" })
  if ($views.Count) {
    $host_ = $views | % { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)" -ErrorAction SilentlyContinue } | ? { $_.Name -ne "msedgewebview2.exe" } | Select-Object -First 1
    throw "A copy of the app that is not a run of this script is open on $profileDir (pid $($host_.ProcessId), $($host_.ExecutablePath)): it is left alone, and this run stops here."
  }
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw "Port $Port is taken" }

  # The user desktop foreground, sampled every 50 ms until the end.
  [QW]::Watch()

  function Launch {
    if ($Desktop) { if (-not [QW]::OpenDesk($Desktop)) { throw "CreateDesktop failed" } }
    # The flags join the app's own (wry's --disable-features list included): measured on WebView2 158.
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows"
    $script:procId = [QW]::Launch($Exe, $AppArgs)
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null
    $p = Get-Process -Id $script:procId -ErrorAction SilentlyContinue
    if ($p) {
      $o = ReadOwner; $o.appPid = $script:procId; $o.appStart = $p.StartTime.ToString("o"); WriteOwner $o
    }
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
    if ($script:stopped) { return }
    $script:stopped = $true
    if ($script:cdp) { $script:cdp.Dispose(); $script:cdp = $null }
    if ($script:procId) {
      if (Get-Process -Id $script:procId -ErrorAction SilentlyContinue) { Stop-Process -Id $script:procId -Force }
      for ($i = 0; $i -lt 20; $i++) {
        $alive = [bool](Get-Process -Id $script:procId -ErrorAction SilentlyContinue)
        $views = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? { $_.CommandLine -like "*$profileDir*" }).Count
        if (-not $alive -and $views -eq 0) { break }
        Start-Sleep -Milliseconds 500
      }
      "stopped pid $($script:procId): alive=$alive, webview2 on its profile=$views"
    } else { "no app was started" }
    [QW]::CloseDesk()
  }

  # DevTools: one session on the page of the window under test (other windows are pages too).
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
        if ($label -eq $WindowLabel) { return }
        $c.Dispose(); $script:cdp = $null
      }
      Start-Sleep 1
    }
    throw "No DevTools page for the window labelled $WindowLabel on port $Port"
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
  # Windows). It logs each command in window.__qtCalls (its body in __qtBodies), answers the ones in
  # cfg.block with null without sending them, answers cfg.fake[cmd] in place of the app
  # ("__pending__" never answers), and answers localStorage.getItem for the keys in cfg.storage
  # (nothing is written to storage).
  $script:recorder = @'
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
    $src = $script:recorder.Replace("__CFG__", ($cfg | ConvertTo-Json -Compress -Depth 10))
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
    [bool](Eval "(async () => { const n = __qtCalls.length; await window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized', { label: '$WindowLabel' }).catch(() => {}); return __qtCalls.slice(n).includes('plugin:window|is_maximized'); })()")
  }

  function Shot([string]$name) { "  capture $name : " + [QW]::Shot($script:hwnd, (Join-Path $Out "$name.png")) }

  # The page alone, as its compositor draws it (Page.captureScreenshot): PrintWindow leaves out the
  # layers with backdrop-filter (the palette, the peek).
  function PageShot([string]$name) {
    $data = (Send "Page.captureScreenshot" @{ format = "png" }).data
    [IO.File]::WriteAllBytes((Join-Path $Out "$name.png"), [Convert]::FromBase64String($data))
    "  page capture $name"
  }

  # Forces a pseudo-class (hover, focus-visible) on the first element matching $selector
  # (CSS.forcePseudoState), or clears it with $null.
  function Force([string]$selector, $pseudo) {
    # The document once per page load: asking again renumbers the nodes, and a state forced on the
    # old number is then never cleared.
    if (-not $script:root) {
      Send "DOM.enable" | Out-Null; Send "CSS.enable" | Out-Null
      $script:root = (Send "DOM.getDocument" @{ depth = 0 }).root.nodeId
    }
    $node = (Send "DOM.querySelector" @{ nodeId = $script:root; selector = $selector }).nodeId
    if (-not $node) { throw "no $selector" }
    Send "CSS.forcePseudoState" @{ nodeId = $node; forcedPseudoClasses = @($(if ($pseudo) { $pseudo })) } | Out-Null
  }

  # Resizing, as Windows asks it (WM_NCHITTEST to the window under the point, then the top-level
  # when that one answers HTTRANSPARENT). A frameless Tauri window with its shadow resizes from the
  # invisible margin around the visible frame: left, right, bottom and the corners there. The top has
  # no margin: Windows answers TOP on the frame's own 1 px line only; below it the page answers, and
  # the page's top edge is its own (WindowEdges), checked here by the element under the point and
  # in Edges by the call it makes.
  function HitTests([string]$surface) {
    $w = [QW]::Rect($script:hwnd); $f = [QW]::FrameRect($script:hwnd); $c = [QW]::ClientRect($script:hwnd)
    "  rects: window $($w -join ",") frame $($f -join ",") client $($c -join ",") dpi $([QW]::Dpi($script:hwnd))"
    $xl = [int][Math]::Floor(($w[0] + $f[0]) / 2); $xr = [int][Math]::Floor(($f[2] + $w[2]) / 2)
    $yb = [int][Math]::Floor(($f[3] + $w[3]) / 2)
    $mx = [int](($f[0] + $f[2]) / 2); $my = [int](($f[1] + $f[3]) / 2)
    $native = [ordered]@{
      "native left (margin)" = @($xl, $my, "LEFT"); "native right (margin)" = @($xr, $my, "RIGHT")
      "native bottom (margin)" = @($mx, $yb, "BOTTOM"); "native top (1 px frame line)" = @($mx, $f[1], "TOP")
      "native corner top-left (margin)" = @($xl, ($c[1] + 1), "TOPLEFT"); "native corner top-right (margin)" = @($xr, ($c[1] + 1), "TOPRIGHT")
      "native corner bottom-left" = @($xl, $yb, "BOTTOMLEFT"); "native corner bottom-right" = @($xr, $yb, "BOTTOMRIGHT")
      "inside left" = @(($c[0] + 3), $my, "CLIENT"); "inside right" = @(($c[2] - 4), $my, "CLIENT")
      "inside bar" = @($mx, ($c[1] + 20), "CLIENT"); "inside bottom" = @($mx, ($c[3] - 4), "CLIENT")
    }
    foreach ($k in $native.Keys) {
      $p = $native[$k]
      $under = [QW]::Under($p[0], $p[1])
      $code = [QW]::HitTest($under, $p[0], $p[1])
      $by = [QW]::ClassOf($under)
      if ($code -eq -1) { $code = [QW]::HitTest($script:hwnd, $p[0], $p[1]); $by = "$by, then the top-level" }
      $name = [QW]::HitName($code)
      Check $surface $k ($name -eq $p[2]) "$name (answered by $by at $($p[0]),$($p[1]))"
    }
    # The page's own top edge and its corners, one physical pixel below the frame line.
    $scale = [QW]::Dpi($script:hwnd) / 96.0
    $page = [ordered]@{
      "page edge under top" = @($mx, "window-edge top ns-resize")
      "page corner under top-left" = @(($c[0] + 3), "window-edge top-left nwse-resize")
      "page corner under top-right" = @(($c[2] - 4), "window-edge top-right nesw-resize")
    }
    foreach ($k in $page.Keys) {
      $x = $page[$k][0]; $y = $c[1] + 1
      $cx = ($x - $c[0]) / $scale; $cy = ($y - $c[1]) / $scale
      $el = Eval "(() => { const e = document.elementFromPoint($cx, $cy); return e ? e.className + ' ' + getComputedStyle(e).cursor : 'none'; })()"
      Check $surface $k ($el -eq $page[$k][1]) "$el at $x,$y"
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
    asked: i < 0 ? 'none' : __qtBodies[n + i] };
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
    if ($lang -eq "pt") { Check $surface "button size 30x30" (($got | ? { $_[2] -ne 30 -or $_[3] -ne 30 }).Count -eq 0) (($got | % { "$($_[2])x$($_[3])" }) -join " ") }
  }

  $script:probe = @'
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

  # Which elements start a drag: a synthetic mousedown on each, start_dragging held back.
  function DragMap([string]$surface, [string]$bar, $drag, $nodrag) {
    if (-not (RecorderLive)) { Check $surface "recorder live" $false "drag probes skipped"; return }
    foreach ($sel in $drag) {
      $r = Eval "($script:probe)('$sel', 1)"
      Check $surface "drags: $sel" ($r -and $r -notmatch "none|missing") $r
    }
    foreach ($sel in $nodrag) {
      $r = Eval "($script:probe)('$sel', 1)"
      Check $surface "no drag: $sel" ($r -and $r -notmatch "start_dragging|missing") $r
    }
    $r = Eval "($script:probe)('$bar', 2)"
    Check $surface "double click maximises" ($r -match "internal_toggle_maximize") $r
  }

  # What a real click would land on (clicks and synthetic presses skip that): the element at the
  # centre of each button must be that button and its click must call the window command, and an
  # empty point of the bar (just left of the buttons) must start a drag. $layer: the overlay case,
  # where the buttons and the drag area are WindowLayer's.
  function Landing([string]$surface, [string]$bar, [string]$suffix = "", [bool]$layer = $false) {
    if (-not (RecorderLive)) { Check $surface "recorder live" $false "landing checks skipped"; return }
    $inLayer = if ($layer) { "true" } else { "false" }
    $r = Eval @"
JSON.stringify((() => {
  const wcEl = [...document.querySelectorAll('$bar .window-controls')].find((el) => !el.closest('.window-layer'));
  const btns = [...wcEl.querySelectorAll('button')];
  const want = ['plugin:window|minimize', 'plugin:window|toggle_maximize', 'plugin:window|close'];
  const onButtons = btns.map((b, i) => {
    const r = b.getBoundingClientRect();
    const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const btn = e && e.closest('button');
    if (!btn || !btn.closest('.window-controls') || !!btn.closest('.window-layer') !== $inLayer) return 'lands on ' + (e ? e.className || e.tagName : 'none');
    if (btn.getAttribute('aria-label') !== b.getAttribute('aria-label')) return 'lands on another button';
    const n = __qtCalls.length;
    btn.click();
    return __qtCalls.slice(n).includes(want[i]) ? 'ok' : 'click called ' + (__qtCalls.slice(n).join('+') || 'nothing');
  });
  const wc = wcEl.getBoundingClientRect();
  const x = wc.left - 4, y = wc.top + wc.height / 2;
  const el = document.elementFromPoint(x, y);
  const n = __qtCalls.length;
  if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1 }));
  const drag = __qtCalls.slice(n).includes('plugin:window|start_dragging');
  return { onButtons, empty: el ? (el.className || el.tagName) : 'none', drag, at: Math.round(x) + ',' + Math.round(y) };
})())
"@ | ConvertFrom-Json
    Check $surface "click lands and calls$suffix" (@($r.onButtons | ? { $_ -ne "ok" }).Count -eq 0) ($r.onButtons -join ", ")
    Check $surface "empty bar point drags$suffix" $r.drag "$($r.empty) at $($r.at)"
  }

  function Hover([string]$surface, [string]$bar, [string]$capture) {
    $rest = Eval "JSON.stringify([...document.querySelectorAll('$bar .window-controls button')].map(b => getComputedStyle(b).backgroundColor))" | ConvertFrom-Json
    Force "$bar .window-controls .close" "hover"
    Start-Sleep -Milliseconds 400
    $bg = Eval "getComputedStyle(document.querySelector('$bar .window-controls .close')).backgroundColor"
    Check $surface "close hover red" ($bg -eq "rgb(229, 72, 77)") "$($rest[2]) at rest, $bg on hover"
    if ($capture) { Shot $capture }
    Force "$bar .window-controls .close" $null
    # The other buttons change on hover too, and not to red.
    Force "$bar .window-controls button" "hover"
    Start-Sleep -Milliseconds 400
    $bg2 = Eval "getComputedStyle(document.querySelector('$bar .window-controls button')).backgroundColor"
    Check $surface "minimise hover, not red" ($bg2 -ne $rest[0] -and $bg2 -ne "rgb(229, 72, 77)") "$($rest[0]) at rest, $bg2 on hover"
    Force "$bar .window-controls button" $null
    # The buttons fade (150 ms): the next capture waits for the end.
    Start-Sleep -Milliseconds 400
    $after = Eval "JSON.stringify([...document.querySelectorAll('$bar .window-controls button')].map(b => getComputedStyle(b).backgroundColor))" | ConvertFrom-Json
    Check $surface "hover cleared" (($after -join "|") -eq ($rest -join "|")) ($after -join " | ")
  }

  # Nothing in the bar overlaps the window buttons, and they stay inside the window.
  function Fit([string]$surface, [string]$bar) {
    $r = Eval @"
JSON.stringify((() => {
  const wcEl = document.querySelector('$bar .window-controls');
  const wc = wcEl.getBoundingClientRect();
  const hits = [];
  for (const el of document.querySelectorAll('$bar *, .avatar-menu')) {
    if (el.closest('.window-controls') || el.contains(wcEl)) continue;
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
    Check $surface "fits, no overlap ($($r.w)px)" ($r.right -le $r.w -and $r.left -ge 0 -and $r.overflow -le 0 -and $r.hits.Count -eq 0) "controls $($r.left)-$($r.right), bar overflow $($r.overflow), Ctrl K ends $($r.hint), avatar $($r.avatar -join '-'), overlaps: $($r.hits -join ', ')"
  }

  # Keyboard: the screen's own controls come before the window buttons in tab order, and the focus
  # ring stands out against the page (3:1 at least, WCAG 2.2 non-text contrast) in this theme.
  function Focus([string]$surface, [string]$bar, [string]$theme) {
    # Only where the strip sits over the screen (splash, login, crash): a top bar comes first by nature.
    if ($theme -eq "dark" -and $bar -match "window-strip") {
      $order = Eval @"
JSON.stringify((() => {
  const all = [...document.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')]
    .filter((e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length && !e.closest('.window-layer'));
  const firstWc = all.findIndex((e) => e.closest('.window-controls'));
  const after = all.slice(firstWc).filter((e) => !e.closest('.window-controls')).map((e) => e.className || e.tagName);
  return { count: all.length, firstWc, after: after.slice(0, 4) };
})())
"@ | ConvertFrom-Json
      Check $surface "screen first in tab order" ($order.after.Count -eq 0) "$($order.count) tabbable, window buttons from #$($order.firstWc), screen controls after them: $($order.after -join ', ')"
    }
    Force "$bar .window-controls button" "focus-visible"
    Start-Sleep -Milliseconds 200
    $c = Eval @"
JSON.stringify((() => {
  const rgb = (s) => (s.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const b = document.querySelector('$bar .window-controls button');
  const ring = rgb(getComputedStyle(b).outlineColor);
  const style = getComputedStyle(b).outlineStyle;
  const bg = rgb(getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().replace(/^#(..)(..)(..)$/, (m, r, g, bl) => 'rgb(' + parseInt(r, 16) + ',' + parseInt(g, 16) + ',' + parseInt(bl, 16) + ')'));
  const accent = rgb(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().replace(/^#(..)(..)(..)$/, (m, r, g, bl) => 'rgb(' + parseInt(r, 16) + ',' + parseInt(g, 16) + ',' + parseInt(bl, 16) + ')'));
  return { style, ring: getComputedStyle(b).outlineColor, ratio: Math.round(ratio(ring, bg) * 10) / 10, accentRatio: Math.round(ratio(accent, bg) * 10) / 10 };
})())
"@ | ConvertFrom-Json
    Force "$bar .window-controls button" $null
    Check $surface "focus ring 3:1 ($theme)" ($c.style -ne "none" -and $c.ratio -ge 3) "$($c.style) $($c.ring), $($c.ratio):1 on --bg (the old --accent ring: $($c.accentRatio):1)"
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
    $nodrag = @("$bar .window-controls button", "$bar .window-controls button svg")
    switch ($name) {
      "shell" {
        DragMap $name $bar @(".topbar", ".topbar .topbar-start", ".topbar .brand", ".topbar .brand .app-logo", ".topbar .topbar-crumb", ".topbar .brand-name", ".topbar .topbar-crumb b", ".topbar .topbar-right", ".topbar .topbar-end", ".topbar .window-controls") (
          $nodrag + @(".topbar .nav-arrows button", ".topbar .topbar-search", ".topbar .topbar-search-text", ".topbar .topbar-hint", ".topbar .avatar-btn", ".topbar .avatar-btn .avatar"))
      }
      "webbar" {
        DragMap $name $bar @(".web-player-bar", ".web-player-bar .app-logo", ".web-player-bar strong", ".web-player-pill", ".web-player-note", ".web-player-bar .window-controls") (
          $nodrag + @(".web-player-bar .pill-button"))
      }
      "splash" { DragMap $name $bar @(".window-strip", "$bar .window-controls") ($nodrag + @(".splash-ring")) }
      "login" { DragMap $name $bar @(".window-strip", "$bar .window-controls") ($nodrag + @(".login-button", ".login h1")) }
      "crash" { DragMap $name $bar @(".crash .window-strip", "$bar .window-controls") ($nodrag + @(".crash .pill-btn", ".crash h3")) }
    }
    Edges $name $bar
    Landing $name $bar
    Fit $name $bar
    foreach ($theme in "dark", "light") {
      SetTheme $theme
      Focus $name $bar $theme
      Hover $name $bar "$name-$theme-closehover"
      Shot "$name-$theme"
    }
    SetTheme "dark"
    HitTests $name
    # English: the same screen with the language read as English.
    Reload (Cfg $s "en" ($BLOCK_DRAG + $WINDOW_CMDS)) $READY[$name]
    Labels $name $bar "en"
  }

  # A full-window overlay open over the shell: the window buttons and the drag area still work
  # above it (WindowLayer), and go away with it.
  function Overlay([string]$name, [string]$open, [string]$ready, [string]$close) {
    Eval $open | Out-Null
    if (-not (WaitFor "!!document.querySelector('$ready') && !!document.querySelector('.window-layer')" 10)) {
      Check "shell" "$name opens with the layer" $false "overlay: $(Eval "!!document.querySelector('$ready')"), layer: $(Eval "!!document.querySelector('.window-layer')")"
      return
    }
    Check "shell" "$name opens with the layer" $true
    Landing "shell" ".topbar" " over the $name" $true
    Check "shell" "$name still open after those" ([bool](Eval "!!document.querySelector('$ready')"))
    PageShot "shell-dark-$name"
    Eval $close | Out-Null
    $gone = WaitFor "!document.querySelector('$ready') && !document.querySelector('.window-layer')" 10
    Check "shell" "$name closes, layer gone" $gone
  }

  # The shell's own extra checks: the avatar menu, the narrow layout, the overlays, and the real
  # window commands.
  function ShellExtras {
    $s = $SURFACES.shell
    "--- shell: avatar menu, narrow layout, overlays, window commands"
    Reload (Cfg $s "pt" ($BLOCK_DRAG + $WINDOW_CMDS)) $READY.shell
    Eval "document.querySelector('.avatar-btn').click()" | Out-Null
    Start-Sleep -Milliseconds 500
    $m = Eval "JSON.stringify((() => { const m = document.querySelector('.avatar-menu').getBoundingClientRect(), a = document.querySelector('.avatar-btn').getBoundingClientRect(), w = document.querySelector('.topbar .window-controls').getBoundingClientRect(); return { menuRight: Math.round(m.right), avatarRight: Math.round(a.right), wcLeft: Math.round(w.left) }; })())" | ConvertFrom-Json
    Check "shell" "avatar menu under avatar" ([Math]::Abs($m.menuRight - $m.avatarRight) -le 2 -and $m.menuRight -le $m.wcLeft) "menu right $($m.menuRight), avatar right $($m.avatarRight), buttons start $($m.wcLeft)"
    Shot "shell-dark-avatarmenu"
    Eval "document.querySelector('.avatar-btn').click()" | Out-Null

    # The kit's buttons in an app with no reset: the browser's own button rules put back (padding,
    # font, content-box) on top of this app's, and a window button and a kit pill measured.
    $raw = Eval @"
JSON.stringify((() => {
  const style = document.createElement('style');
  style.textContent = '*{box-sizing:content-box} button{padding:1px 6px;font:13.333px Arial;border:2px outset;margin:0 2px;cursor:default}';
  document.head.appendChild(style);
  const pill = document.createElement('button');
  pill.className = 'kit-pill'; pill.textContent = 'Pill';
  document.body.appendChild(pill);
  const box = document.createElement('div');
  box.innerHTML = '<nav class="kit-rail kit-panel"><button class="kit-rail-item">R</button></nav><div class="kit-card" style="width:200px"><button class="kit-corner-btn">C</button></div><div class="kit-seg" style="width:200px"><button class="kit-seg-btn on">A</button><button class="kit-seg-btn">B</button></div>';
  document.body.appendChild(box);
  const size = (sel) => { const r = box.querySelector(sel).getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height); };
  const b = document.querySelector('.topbar .window-controls button').getBoundingClientRect();
  const p = pill.getBoundingClientRect();
  const out = { btn: Math.round(b.width) + 'x' + Math.round(b.height), pill: Math.round(p.height),
    rail: size('.kit-rail').split('x')[0], item: size('.kit-rail-item'), corner: size('.kit-corner-btn'), card: size('.kit-card').split('x')[0], seg: size('.kit-seg-btn') };
  box.remove(); pill.remove(); style.remove();
  return out;
})())
"@ | ConvertFrom-Json
    Check "shell" "kit buttons without a reset" ($raw.btn -eq "30x30" -and $raw.pill -eq 30) "window button $($raw.btn), pill height $($raw.pill)"
    Check "shell" "kit layout pieces without a reset" ($raw.rail -eq "64" -and $raw.item -eq "42x42" -and $raw.corner -eq "28x28" -and $raw.card -eq "200" -and $raw.seg -match "^97x(2[4-9]|3[0-2])$") "rail $($raw.rail) wide, item $($raw.item), corner $($raw.corner), card $($raw.card) wide, segment $($raw.seg)"

    SetWidth 960
    Fit "shell" ".topbar"
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "shell-$theme-960" }
    SetTheme "dark"
    $w = [QW]::Rect($script:hwnd); [QW]::Place($script:hwnd, $w[0], $w[1], 1280, 800) | Out-Null; Start-Sleep -Milliseconds 900

    $esc = "(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))"
    Overlay "palette" "document.querySelector('.topbar-search').click()" ".palette-backdrop" $esc
    Overlay "dialog" "(async () => { document.querySelector('.avatar-btn').click(); await new Promise((r) => setTimeout(r, 300)); [...document.querySelectorAll('.avatar-menu-item')].find((e) => /atalhos/i.test(e.textContent)).click(); })()" ".dialog-backdrop" $esc
    # The peek, opened from the keyboard (Space on a card), the way it closes with Escape.
    Overlay "peek" "(() => { for (const c of document.querySelectorAll('.card')) { c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })); if (document.querySelector('.peek')) return true; } return false; })()" ".peek" $esc

    if (-not $Desktop) { "  (user desktop: minimise, maximise and close are only recorded, see Landing)"; return }
    # The real commands, on the test desktop only. State() is logged after each step.
    function State([string]$step) { "  [$step] zoomed=$([QW]::Maximized($script:hwnd)) iconic=$([QW]::Minimized($script:hwnd)) rect=$(([QW]::Rect($script:hwnd)) -join ",") $([QW]::Placement($script:hwnd)) page=$(Eval "innerWidth + 'x' + innerHeight")" }
    function Btn([int]$i) { Eval "document.querySelectorAll('.topbar .window-controls button')[$i].click()" | Out-Null; Start-Sleep 3 }
    function MaxLabel { Eval "document.querySelectorAll('.topbar .window-controls button')[1].getAttribute('aria-label')" }
    Reload (Cfg $s "pt" $BLOCK_DRAG) $READY.shell
    State "start"
    Btn 1; State "maximise clicked"
    $label = MaxLabel
    $edges = Eval "document.querySelectorAll('.window-edge').length"
    Check "shell" "maximise: state, icon, no edge" ([QW]::Maximized($script:hwnd) -and $label -eq "Restaurar" -and $edges -eq 0) "zoomed=$([QW]::Maximized($script:hwnd)) label=$label edges=$edges"
    Shot "shell-dark-maximized"
    Btn 1; State "restore clicked"
    $label = MaxLabel
    $edges = Eval "document.querySelectorAll('.window-edge').length"
    Check "shell" "restore: state, icon, edge back" (-not [QW]::Maximized($script:hwnd) -and $label -eq "Maximizar" -and $edges -eq 3) "zoomed=$([QW]::Maximized($script:hwnd)) label=$label edges=$edges"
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
    $tray = ([IO.File]::ReadAllText($SettingsFile, [Text.Encoding]::UTF8) | ConvertFrom-Json).close_to_tray
    Btn 2
    $alive = [bool](Get-Process -Id $script:procId -ErrorAction SilentlyContinue)
    $visible = $alive -and [QW]::Exists($script:hwnd) -and [QW]::Visible($script:hwnd)
    if ($tray) { Check "shell" "close goes to tray (setting on)" ($alive -and -not $visible) "alive=$alive visible=$visible" }
    else { Check "shell" "close quits (setting off)" (-not $alive) "alive=$alive" }
  }

  # ---------------------------------------------------------------- layout ----
  # The main window's layout (spec "Layout novo", 04/12/26): the rail, Your Library's panel, the
  # page, the queue and the player as floating panels. Each state is set through the recorder's
  # storage (sidebarCollapsed, panel), so it never depends on what the profile kept; the values the
  # profile had are read first and written back at the end (the page writes these two when Ctrl B
  # or the queue button is used). Nothing here plays, likes or edits: only navigation, the
  # palette, Ctrl B, the queue, the theme, the offline notice and the cinema mode (its fullscreen
  # call held back).

  # Sizes the window so the page is $w x $h CSS pixels.
  function SetSize([int]$w, [int]$h) {
    $r = [QW]::Rect($script:hwnd); $c = [QW]::ClientRect($script:hwnd)
    $scale = [QW]::Dpi($script:hwnd) / 96.0
    $ew = ($r[2] - $r[0]) - ($c[2] - $c[0]); $eh = ($r[3] - $r[1]) - ($c[3] - $c[1])
    [QW]::Place($script:hwnd, $r[0], $r[1], [int][Math]::Round($w * $scale) + $ew, [int][Math]::Round($h * $scale) + $eh) | Out-Null
    Start-Sleep -Milliseconds 1200
  }

  # The geometry of the shell as it is now: every panel's rect, what overlaps, what overflows.
  $script:geo = @'
(() => {
  const R = (sel) => { const e = document.querySelector(sel); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom) }; };
  const css = (sel, p) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[p] : null; };
  const main = document.querySelector('.main');
  const shell = document.querySelector('.shell');
  const p = { top: R('.topbar'), rail: R('.rail'), side: R('.sidebar'), main: R('.main'), queue: R('.queue'), player: R('.playerbar') };
  const overlay = !!document.querySelector('.panel-scrim');
  const names = Object.keys(p).filter((k) => p[k] && !(overlay && k === 'queue'));
  const hits = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const a = p[names[i]], b = p[names[j]];
    if (a.r > b.l + 0.5 && a.l < b.r - 0.5 && a.b > b.t + 0.5 && a.t < b.b - 0.5) hits.push(names[i] + '/' + names[j]);
  }
  const items = [...document.querySelectorAll('.rail .rail-item')];
  const rail = document.querySelector('.rail').getBoundingClientRect();
  const lost = items.filter((e) => { const b = e.getBoundingClientRect(); return b.top < rail.top || b.bottom > rail.bottom + 0.5; }).map((e) => e.getAttribute('aria-label'));
  const lib = document.querySelector('.rail-library');
  const on = items.filter((e) => e.classList.contains('on'));
  const toRgb = (h) => /^#[0-9a-f]{6}$/i.test(h) ? 'rgb(' + parseInt(h.slice(1, 3), 16) + ', ' + parseInt(h.slice(3, 5), 16) + ', ' + parseInt(h.slice(5, 7), 16) + ')' : h;
  const root = getComputedStyle(document.documentElement);
  const wide = [...document.querySelectorAll('.shell *')].filter((e) => {
    if (e.closest('.main')) return false;
    const b = e.getBoundingClientRect();
    return b.width && (b.right > innerWidth + 0.5 || b.left < -0.5) && getComputedStyle(e).position !== 'fixed';
  }).slice(0, 4).map((e) => e.className || e.tagName);
  return {
    w: innerWidth, h: innerHeight, p, hits, overlay,
    shellClass: shell.className.replace(/\s+/g, ' ').trim(),
    docOverflow: document.documentElement.scrollWidth - innerWidth,
    mainOverflow: main.scrollWidth - main.clientWidth,
    topOverflow: document.querySelector('.topbar').scrollWidth - document.querySelector('.topbar').clientWidth,
    wide,
    rail: items.map((e) => [e.getAttribute('aria-label'), e.getAttribute('title') || e.getAttribute('data-tip'), e.tabIndex]),
    lost,
    lib: lib ? { scroll: lib.scrollHeight - lib.clientHeight, pins: lib.querySelectorAll('.side-pin').length, kinds: lib.querySelectorAll('.side-kind').length } : null,
    on: on.map((e) => [e.getAttribute('aria-label'), getComputedStyle(e).backgroundColor, getComputedStyle(e).color]),
    accent: toRgb(root.getPropertyValue('--accent').trim()), text: toRgb(root.getPropertyValue('--text').trim()),
    crumb: (document.querySelector('.topbar-crumb') || {}).innerText,
    search: (document.querySelector('.topbar-search') || {}).innerText,
    mainBg: css('.main', 'backgroundColor'), mainBlur: css('.main', 'backdropFilter'),
    playerRadius: css('.playerbar', 'borderTopLeftRadius'), sideRadius: css('.sidebar', 'borderTopLeftRadius'), railRadius: css('.rail', 'borderTopLeftRadius'),
    gap: p.rail && p.main ? (p.side ? p.side.l - p.rail.r : p.main.l - p.rail.r) : null,
  };
})()
'@

  function Geo { Eval "JSON.stringify($script:geo)" | ConvertFrom-Json }

  # The layout checks of one state: $expect.side (Your Library's panel shown), $expect.queue
  # (docked queue), $expect.overlay (the queue over the page).
  function CheckLayout([string]$tag, $expect) {
    $g = Geo
    $p = $g.p
    Check "layout" "$tag size" ($g.w -gt 0) "$($g.w)x$($g.h), shell: $($g.shellClass)"
    Check "layout" "$tag no overlap" ($g.hits.Count -eq 0) ($g.hits -join ", ")
    Check "layout" "$tag no overflow" ($g.docOverflow -le 0 -and $g.mainOverflow -le 0 -and $g.topOverflow -le 0 -and $g.wide.Count -eq 0) "page $($g.docOverflow), main $($g.mainOverflow), title bar $($g.topOverflow), outside: $($g.wide -join ', ')"
    Check "layout" "$tag library panel" ([bool]$p.side -eq [bool]$expect.side -and [bool]$g.lib -eq (-not $expect.side)) "panel=$([bool]$p.side) rail library=$([bool]$g.lib) $(if ($g.lib) { "pins $($g.lib.pins), kinds $($g.lib.kinds), scrolls $($g.lib.scroll)px" })"
    $qd = [bool]$p.queue -and -not $g.overlay
    Check "layout" "$tag queue" ($qd -eq [bool]$expect.queue -and $g.overlay -eq [bool]$expect.overlay) "docked=$qd overlay=$($g.overlay)"
    # Order and reach: rail | library | page | queue; the rail down to the bottom; the player from
    # the library (or the page) to the right edge, under them.
    $first = if ($p.side) { $p.side } else { $p.main }
    $right = if ($qd) { $p.queue.r } else { $p.main.r }
    $ok = $p.rail.l -ge 0 -and $p.rail.r -lt $first.l -and $first.r -le $p.main.r -and $p.rail.t -eq $first.t -and [Math]::Abs($p.rail.b - $p.player.b) -le 1 -and
      [Math]::Abs($p.player.l - $first.l) -le 1 -and [Math]::Abs($p.player.r - $right) -le 1 -and $p.player.t -gt $p.main.b -and [Math]::Abs($g.w - 10 - $p.player.r) -le 1 -and $p.top.b -le $p.rail.t
    Check "layout" "$tag grid order" $ok "rail $($p.rail.l)-$($p.rail.r) x $($p.rail.t)-$($p.rail.b), first $($first.l)-$($first.r), main $($p.main.l)-$($p.main.r) x $($p.main.t)-$($p.main.b), player $($p.player.l)-$($p.player.r) x $($p.player.t)-$($p.player.b)"
    Check "layout" "$tag gap 10, radii" ($g.gap -eq 10 -and $g.railRadius -eq "20px" -and $g.playerRadius -eq "22px" -and ($g.sideRadius -eq "20px" -or -not $p.side)) "gap $($g.gap), rail $($g.railRadius), library $($g.sideRadius), player $($g.playerRadius)"
    Check "layout" "$tag page column bare" ($g.mainBg -eq "rgba(0, 0, 0, 0)" -and $g.mainBlur -eq "none") "background $($g.mainBg), blur $($g.mainBlur)"
    $labels = @($g.rail | % { $_[0] })
    $named = @($g.rail | ? { $_[0] -and $_[1] -and $_[2] -ge 0 }).Count -eq $g.rail.Count
    Check "layout" "$tag rail icons" (($labels -join "|") -eq "$($RAIL.home)|Buscar|Explorar|$($RAIL.liked)|$($RAIL.settings)" -and $named) (($g.rail | % { "$($_[0])[$($_[1])]" }) -join " ")
    Check "layout" "$tag rail icons in view" ($g.lost.Count -eq 0) "outside the rail: $($g.lost -join ', ')"
    Check "layout" "$tag title bar pieces" ($g.crumb -match "\S" -and $g.search -match "O que tu quer ouvir\?" -and $g.search -match "Ctrl K") "crumb '$($g.crumb -replace '\s+', ' ')', search '$($g.search -replace '\s+', ' ')'"
  }

  # The open page, by its icon: exactly one, white (the text colour), never the accent.
  function CheckOn([string]$tag, [string]$want) {
    $g = Geo
    $ok = $g.on.Count -eq 1 -and $g.on[0][0] -eq $want -and $g.on[0][1] -ne $g.accent -and $g.on[0][1] -eq $g.text
    Check "layout" "$tag active icon" $ok "$(($g.on | % { "$($_[0]) bg $($_[1])" }) -join '; ') (accent $($g.accent), text $($g.text)), crumb '$($g.crumb -replace '\s+', ' ')'"
  }

  # The rail's Portuguese names, spelled with char codes: the file stays ASCII for Windows PowerShell.
  $RAIL = @{ home = "In$([char]0xED)cio"; liked = "M$([char]0xFA)sicas Curtidas"; settings = "Configura$([char]0xE7)$([char]0xF5)es" }

  function Click([string]$js) { Eval $js | Out-Null; Start-Sleep -Milliseconds 900 }
  function RailJs([string]$label) { "document.querySelector('.rail .rail-item[aria-label=`"$label`"]').click()" }
  function RailClick([string]$label) { Click (RailJs $label) }
  $script:escKey = "(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))"
  $script:ctrlB = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }))"
  $script:queueBtn = "document.querySelector('.playerbar button[aria-label=`"Fila`"]').click()"

  # Every page reached by a click, in both themes: no overflow sideways, and one capture each.
  function PageSweep([string]$size) {
    $pages = [ordered]@{
      home = (RailJs $RAIL.home)
      explore = (RailJs "Explorar")
      liked = (RailJs $RAIL.liked)
      library = "(document.querySelector('.sidebar-title') || document.querySelector('.rail .side-kind')).click()"
      settings = (RailJs $RAIL.settings)
      profile = "(async () => { document.querySelector('.avatar-btn').click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector('.avatar-menu-head').click(); })()"
      card = "(async () => { $(RailJs $RAIL.home); await new Promise((r) => setTimeout(r, 1500)); const c = document.querySelector('.main .card'); if (c) c.click(); return !!c; })()"
      showall = "(async () => { $(RailJs $RAIL.home); await new Promise((r) => setTimeout(r, 1500)); const b = document.querySelector('.main .show-all'); if (b) b.click(); return !!b; })()"
      genre = "(async () => { $(RailJs 'Explorar'); await new Promise((r) => setTimeout(r, 1500)); const c = document.querySelector('.main .category'); if (c) c.click(); return !!c; })()"
      search = "(async () => { document.querySelector('.topbar-search').click(); await new Promise((r) => setTimeout(r, 400)); const i = document.querySelector('.palette input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'rock'); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 1200)); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); })()"
      artist = "(async () => { await new Promise((r) => setTimeout(r, 1500)); const c = [...document.querySelectorAll('.main .shelf .card')].find((e) => e.querySelector('.cover.round')); if (c) c.click(); return !!c; })()"
      podcast = "(async () => { const k = [...document.querySelectorAll('.sidebar .side-cat, .rail .side-kind')].find((e) => /Podcasts/.test(e.textContent + (e.getAttribute('aria-label') || ''))); if (k) k.click(); await new Promise((r) => setTimeout(r, 1800)); const c = document.querySelector('.main .card, .main .library-row:not(.library-row-head)'); if (c) c.click(); return !!c; })()"
      song = "window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR', key: 'R', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))"
    }
    foreach ($k in $pages.Keys) {
      Eval $pages[$k] | Out-Null
      Start-Sleep -Milliseconds 2500
      $r = Eval "JSON.stringify({ main: document.querySelector('.main').scrollWidth - document.querySelector('.main').clientWidth, doc: document.documentElement.scrollWidth - innerWidth, crumb: document.querySelector('.topbar-crumb').innerText, kids: document.querySelector('.main').children.length, failed: !!document.querySelector('.main .state-card'), rows: document.querySelectorAll('.main .track-row:not(.track-head)').length, squeezed: [...document.querySelectorAll('.main .track-row:not(.track-head) .track-main')].filter((e) => e.getBoundingClientRect().width < 90).length })" | ConvertFrom-Json
      Check "pages" "$size $k renders, no overflow" ($r.main -le 0 -and $r.doc -le 0 -and $r.kids -gt 0 -and $r.squeezed -eq 0) "main overflow $($r.main), page $($r.doc), crumb '$($r.crumb -replace '\s+', ' ')', failed card: $($r.failed), song rows $($r.rows), with no room for the name $($r.squeezed)"
      foreach ($theme in "dark", "light") { SetTheme $theme; Shot "page-$k-$size-$theme" }
      SetTheme "dark"
    }
  }

  function LayoutRun {
    "--- layout"
    $block = $BLOCK_DRAG + $WINDOW_CMDS
    # What the profile kept, read as properties (the recorder only answers getItem).
    $kept = Eval "JSON.stringify({ panel: localStorage.panel ?? null, sidebarCollapsed: localStorage.sidebarCollapsed ?? null })" | ConvertFrom-Json
    $script:keptStorage = @{ panel = $kept.panel; sidebarCollapsed = $kept.sidebarCollapsed }
    "  profile storage before: panel=$($kept.panel) sidebarCollapsed=$($kept.sidebarCollapsed)"
    # 1280x800, Your Library open and the queue docked.
    SetSize 1280 800
    Reload @{ block = $block; fake = @{}; storage = @{ lang = "pt"; sidebarCollapsed = "0"; panel = "queue" } } ".rail"
    WaitFor "!!document.querySelector('.queue')" 10 | Out-Null
    CheckLayout "1280 open" @{ side = $true; queue = $true }
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "layout-1280-$theme-open" }
    SetTheme "dark"

    # The rail's icons fire their action, and the open page's icon is white.
    CheckOn "1280 start" $RAIL.home
    RailClick "Explorar"; CheckOn "1280 explore" "Explorar"
    RailClick $RAIL.liked; CheckOn "1280 liked" $RAIL.liked
    RailClick $RAIL.settings; CheckOn "1280 settings" $RAIL.settings
    RailClick $RAIL.home; CheckOn "1280 home" $RAIL.home
    RailClick "Buscar"
    Check "layout" "rail search opens the palette" ([bool](Eval "!!document.querySelector('.palette-backdrop')"))
    Click $script:escKey
    Click "document.querySelector('.topbar-search').click()"
    Check "layout" "search pill opens the palette" ([bool](Eval "!!document.querySelector('.palette-backdrop')"))
    Click $script:escKey
    Check "layout" "palette closed" (-not [bool](Eval "!!document.querySelector('.palette-backdrop')"))
    # Back and forward in the title bar.
    RailClick "Explorar"
    Click "document.querySelector('.nav-arrows button').click()"
    $c1 = Eval "document.querySelector('.topbar-crumb b').innerText"
    Click "document.querySelectorAll('.nav-arrows button')[1].click()"
    $c2 = Eval "document.querySelector('.topbar-crumb b').innerText"
    Check "layout" "back and forward" ($c1 -eq $RAIL.home -and $c2 -eq "Explorar") "back: $c1, forward: $c2"
    RailClick $RAIL.home

    # The queue: History as a pill, the player's queue button and Alt Shift Q close and open it.
    Click "[...document.querySelectorAll('.queue-tabs .seg-btn')][1].click()"
    $tab = Eval "JSON.stringify([...document.querySelectorAll('.queue-tabs .seg-btn')].map((b) => b.classList.contains('on')))"
    Check "layout" "queue tabs as pills" ($tab -eq "[false,true]" -and [bool](Eval "!!document.querySelector('.queue-tabs.kit-seg .kit-seg-pill')")) $tab
    Click "[...document.querySelectorAll('.queue-tabs .seg-btn')][0].click()"
    Click $script:queueBtn
    $closed = -not [bool](Eval "!!document.querySelector('.queue')")
    Click "window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyQ', key: 'Q', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))"
    $open = [bool](Eval "!!document.querySelector('.queue')")
    Check "layout" "queue button and Alt Shift Q" ($closed -and $open) "closed by the button: $closed, open by the keys: $open"

    # Ctrl B collapses Your Library into the rail; the rail's library button expands it again.
    Click $script:ctrlB
    CheckLayout "1280 collapsed" @{ side = $false; queue = $true }
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "layout-1280-$theme-collapsed" }
    SetTheme "dark"
    Click "document.querySelector('.rail .rail-expand').click()"
    Check "layout" "rail library button expands" ([bool](Eval "!!document.querySelector('.sidebar')"))
    # A kind in the collapsed rail opens its page.
    Click $script:ctrlB
    Click "document.querySelector('.rail .side-kind').click()"
    $crumb = Eval "document.querySelector('.topbar-crumb b').innerText"
    Check "layout" "rail kind opens its page" ($crumb -match "Biblioteca|Playlists") "crumb $crumb"
    Click $script:ctrlB
    Check "layout" "Ctrl B again expands" ([bool](Eval "!!document.querySelector('.sidebar')"))
    RailClick $RAIL.home
    # The palette still lists the library command (commands are searched after a >).
    Click "document.querySelector('.topbar-search').click()"
    $cmd = Eval "(async () => { const i = document.querySelector('.palette input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, '>biblioteca'); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 500)); return [...document.querySelectorAll('.palette *')].some((e) => e.children.length === 0 && /Recolher Sua Biblioteca/.test(e.textContent)); })()"
    Check "layout" "palette has the library command" ([bool]$cmd)
    Click $script:escKey
    PageSweep "1280"

    # 960x620: the library in the rail by width, the player compact, the queue over the page.
    SetSize 960 620
    Reload @{ block = $block; fake = @{}; storage = @{ lang = "pt"; sidebarCollapsed = $null; panel = $null } } ".rail"
    CheckLayout "960" @{ side = $false; queue = $false }
    $compact = Eval "document.querySelector('.shell').classList.contains('compact') + ' ' + getComputedStyle(document.querySelector('.playerbar .slider.volume') || document.body).display"
    Check "layout" "960 compact player" ($compact -eq "true none") "compact class, volume bar display: $compact"
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "layout-960-$theme" }
    SetTheme "dark"
    Click $script:queueBtn
    CheckLayout "960 queue" @{ side = $false; queue = $false; overlay = $true }
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "layout-960-$theme-queue" }
    SetTheme "dark"
    Click $script:escKey
    Check "layout" "960 Escape closes the queue" (-not [bool](Eval "!!document.querySelector('.queue')"))
    # Ctrl B at 960 opens the library panel against the width's rule, and back.
    Click $script:ctrlB
    CheckLayout "960 library open" @{ side = $true; queue = $false }
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "layout-960-$theme-open" }
    SetTheme "dark"
    Click $script:ctrlB
    Fit "layout" ".topbar"
    PageSweep "960"
    SetSize 1280 800
    Reload @{ block = $block; fake = @{}; storage = @{ lang = "pt" } } ".rail"

    # No connection: the amber notice under the title bar, over the page, and gone when back.
    Eval "Object.defineProperty(navigator, 'onLine', { get: () => false, configurable: true }); window.dispatchEvent(new Event('offline'))" | Out-Null
    Start-Sleep -Milliseconds 800
    $o = Eval "JSON.stringify((() => { const e = document.querySelector('.offline'); if (!e) return null; const b = e.getBoundingClientRect(), t = document.querySelector('.topbar').getBoundingClientRect(), m = document.querySelector('.main').getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), bar: Math.round(t.bottom), main: [Math.round(m.left), Math.round(m.right)], mid: Math.round((b.left + b.right) / 2), w: innerWidth }; })())" | ConvertFrom-Json
    Check "layout" "offline notice under the title bar" ($o -and $o.top -ge $o.bar -and $o.top -le $o.bar + 12) "$(if ($o) { "top $($o.top)-$($o.bottom), title bar ends $($o.bar), centre $($o.mid) of $($o.w)" } else { 'not shown' })"
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "layout-1280-$theme-offline" }
    SetTheme "dark"
    Eval "delete navigator.onLine; window.dispatchEvent(new Event('online'))" | Out-Null
    Start-Sleep -Milliseconds 600
    Check "layout" "offline notice goes when back" (-not [bool](Eval "!!document.querySelector('.offline')"))

    # The cinema mode covers the new shell and leaves it as it was (its fullscreen call held back).
    Reload @{ block = ($block + @("plugin:window|set_fullscreen")); fake = @{}; storage = @{ lang = "pt" } } ".rail"
    Click "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', code: 'F11', bubbles: true, cancelable: true }))"
    $cin = Eval "JSON.stringify({ on: !!document.querySelector('.cinema'), under: document.querySelector('.shell').classList.contains('under-cinema'), asked: __qtCalls.includes('plugin:window|set_fullscreen') })" | ConvertFrom-Json
    Check "layout" "F11 opens the cinema over the shell" ($cin.on -and $cin.under -and $cin.asked) "cinema=$($cin.on) shell under=$($cin.under) fullscreen asked=$($cin.asked)"
    PageShot "layout-1280-dark-cinema"
    Click "document.querySelector('.cinema-exit').click()"
    $back = Eval "JSON.stringify({ cinema: !!document.querySelector('.cinema'), rail: !!document.querySelector('.rail'), under: document.querySelector('.shell').classList.contains('under-cinema') })" | ConvertFrom-Json
    Check "layout" "cinema exit gives the shell back" (-not $back.cinema -and $back.rail -and -not $back.under) "cinema=$($back.cinema) rail=$($back.rail) under=$($back.under)"

    # The profile's own values back, as they were before this run.
    $restore = @()
    foreach ($k in $script:keptStorage.Keys) {
      $v = $script:keptStorage[$k]
      $restore += if ($null -eq $v) { "localStorage.removeItem('$k')" } else { "localStorage.setItem('$k', '$v')" }
    }
    Eval ($restore -join "; ") | Out-Null
    $now = Eval "JSON.stringify({ panel: localStorage.panel ?? null, sidebarCollapsed: localStorage.sidebarCollapsed ?? null })" | ConvertFrom-Json
    Check "layout" "profile storage restored" ($now.panel -eq $script:keptStorage.panel -and $now.sidebarCollapsed -eq $script:keptStorage.sidebarCollapsed) "panel=$($now.panel) sidebarCollapsed=$($now.sidebarCollapsed) (before: panel=$($script:keptStorage.panel) sidebarCollapsed=$($script:keptStorage.sidebarCollapsed))"
  }

  # ---------------------------------------------------------------- browse ----
  # The browse pages in the new layout (layout spec "Layout novo", 04/12/26; task T4): the full
  # library page, search, Explore, a genre, "Show all" and the profile (yours and someone else's).
  # Each page is reached by a click from inside the page, checked for its pieces (the big title
  # with its dim part, the counts as big thin numbers, the pills, the floating cards, the corner
  # button), for overflow and overlap, and captured in both themes, at 1280x800 with Your Library
  # and the queue open (the narrowest page column at that size) and at 960x620.
  # Nothing reaches the account: play calls are held back by the recorder, and the writes that go
  # through spotify_query (recent searches, follow) are answered here, never sent (the guard proves
  # itself with a probe op first). New playlist only opens its dialog. The library page's saved
  # view, sort and group are read from the profile first and written back at the end.

  $script:t4Guard = @'
(() => {
  const W = ["saveRecentSearches", "removeRecentSearches", "followUsers", "unfollowUsers", "__t4probe"];
  const writes = (window.__t4Writes = []);
  const prev = window.fetch;
  const text = (b) => (typeof b === "string" ? b : b instanceof ArrayBuffer ? new TextDecoder().decode(b) : ArrayBuffer.isView(b) ? new TextDecoder().decode(b) : "");
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (/^(?:https?:\/\/ipc\.localhost|ipc:\/\/localhost)\/spotify_query/.test(url)) {
      let op = null;
      try { op = JSON.parse(text(init && init.body)).op; } catch (e) { op = "__unreadable__"; }
      // A body this guard cannot read is held back too: it might be a write.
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

  # The page in .main under $root: its title, its counts, what sticks out of the page column and
  # what overlaps, and any piece of it painted in the accent (only play, playing and the heart may).
  $script:t4Check = @'
((rootSel) => {
  const main = document.querySelector('.main'); const m = main.getBoundingClientRect();
  const root = document.querySelector(rootSel);
  if (!root) return { missing: true, crumb: (document.querySelector('.topbar-crumb') || {}).innerText };
  const sels = '.view-head,.view-title,.view-stats,.kit-stat,.kit-card,.search-tabs,.library-page-tools,.library-page-tools > *,.genre-band,.profile-hero,.card-grid,.category-grid,.mood-chips,.tracklist,.shelf-head';
  const all = [...root.querySelectorAll(sels)].concat(root.matches(sels) ? [root] : []).concat([...document.querySelectorAll('.main .search-head, .main .search-tabs')]);
  const out = all.filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.left < m.left - 1 || b.right > m.right + 1); }).slice(0, 5).map((e) => e.className);
  const q = (s) => document.querySelector('.main ' + s);
  const ov = (a, b) => { if (!a || !b) return false; const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); return x.width && y.width && x.right > y.left + 0.5 && x.left < y.right - 0.5 && x.bottom > y.top + 0.5 && x.top < y.bottom - 0.5; };
  const pairs = [['.view-title', '.view-stats'], ['.search-head', '.search-tabs'], ['.profile-avatar', '.profile-text'], ['.profile-text', '.profile-hero .kit-corner-btn'], ['.top-result-wrap', '.search-songs'], ['.view-head', '.library-page-tools'], ['.genre-band .kit-title', '.genre-art']];
  const hits = pairs.filter(([a, b]) => ov(q(a), q(b))).map((p) => p.join(' / '));
  const stats = [...root.querySelectorAll('.kit-stat')];
  const statOut = stats.filter((s) => { const b = s.getBoundingClientRect(); return b.right > m.right + 1 || s.querySelector('.kit-stat-value').scrollWidth > s.getBoundingClientRect().width + 1; }).length;
  const title = root.querySelector('.kit-title'); const dim = title && title.querySelector('.kit-dim');
  const tc = title && getComputedStyle(title);
  const toRgb = (h) => /^#[0-9a-f]{6}$/i.test(h) ? 'rgb(' + parseInt(h.slice(1, 3), 16) + ', ' + parseInt(h.slice(3, 5), 16) + ', ' + parseInt(h.slice(5, 7), 16) + ')' : h;
  const accent = toRgb(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
  const yellow = [...root.querySelectorAll('.kit-pill, .kit-seg-btn, .kit-seg-pill, .kit-corner-btn, .profile-avatar, .kit-card, .view-head *, .search-tabs, .pill, .card-remove')].filter((e) => getComputedStyle(e).backgroundColor === accent || getComputedStyle(e).color === accent).map((e) => e.className);
  return {
    overflow: main.scrollWidth - main.clientWidth, doc: document.documentElement.scrollWidth - innerWidth, out, hits, statOut, yellow,
    title: title ? { text: title.innerText.replace(/\s+/g, ' '), size: tc.fontSize, weight: tc.fontWeight, color: tc.color, dim: dim ? dim.innerText : null, dimColor: dim ? getComputedStyle(dim).color : null, lines: Math.round(title.getBoundingClientRect().height / parseFloat(tc.lineHeight)) } : null,
    stats: stats.map((s) => { const v = s.querySelector('.kit-stat-value'); const cs = getComputedStyle(v); return [s.querySelector('.kit-stat-label').innerText, v.innerText, cs.fontSize, cs.fontWeight]; }),
    cards: root.querySelectorAll('.kit-card').length,
    crumb: (document.querySelector('.topbar-crumb') || {}).innerText,
  };
})
'@

  # Runs the guard after a reload, and proves it holds a write back: a probe op must land in
  # __t4Writes, not reach the app.
  function T4Guard {
    Eval $script:t4Guard | Out-Null
    $held = [bool](Eval "(async () => { await window.__TAURI_INTERNALS__.invoke('spotify_query', { op: '__t4probe', variables: {}, locale: 'pt' }).catch(() => {}); return __t4Writes.includes('__t4probe'); })()")
    Check "browse" "write guard holds the probe" $held
    if (-not $held) { throw "the write guard did not hold the probe op back: stopping before any click that could write" }
  }

  function T4Wait([string]$expr, [int]$seconds = 15) { WaitFor $expr $seconds }

  # The checks of one page; $expect: dim (regex for the title's dim part, "" for none), stats (the
  # least number of big numbers), cards (the least number of floating cards).
  function T4Page([string]$size, [string]$page, [string]$root, $expect) {
    $r = Eval "JSON.stringify(($($script:t4Check))('$root'))" | ConvertFrom-Json
    if ($r.missing) { Check "browse" "$size $page reached" $false "no $root, crumb '$($r.crumb)'"; return }
    Check "browse" "$size $page reached" $true "crumb '$($r.crumb -replace '\s+', ' ')'"
    $t = $r.title
    $dimOk = if ($expect.dim) { $t.dim -and $t.dim -match $expect.dim -and $t.dimColor -ne $t.color } else { $true }
    Check "browse" "$size $page big title" ($t -and $t.size -eq "34px" -and $t.weight -eq "600" -and $dimOk -and $t.lines -le 2) "$(if ($t) { "'$($t.text)' $($t.size)/$($t.weight), dim '$($t.dim)' $($t.dimColor) on $($t.color), $($t.lines) line(s)" } else { 'none' })"
    if ($expect.stats) {
      $good = @($r.stats | ? { $_[2] -eq "44px" -and $_[3] -eq "300" -and $_[1] -match '^\d' }).Count
      Check "browse" "$size $page big numbers" ($good -ge $expect.stats -and $good -eq @($r.stats).Count -and $r.statOut -eq 0) "$(($r.stats | % { "$($_[0]): $($_[1]) ($($_[2])/$($_[3]))" }) -join '; '), cut or outside: $($r.statOut)"
    }
    if ($expect.cards) { Check "browse" "$size $page floating cards" ($r.cards -ge $expect.cards) "$($r.cards) .kit-card" }
    Check "browse" "$size $page no overflow" ($r.overflow -le 0 -and $r.doc -le 0 -and @($r.out).Count -eq 0) "page column $($r.overflow), page $($r.doc), outside: $($r.out -join ', ')"
    Check "browse" "$size $page no overlap" (@($r.hits).Count -eq 0) ($r.hits -join ", ")
    Check "browse" "$size $page no accent" (@($r.yellow).Count -eq 0) ($r.yellow -join ", ")
  }

  function T4Shots([string]$name) {
    foreach ($theme in "dark", "light") { SetTheme $theme; Shot "browse-$name-$theme" }
    SetTheme "dark"
  }

  # Search through the title bar's pill and the palette, as a person does (Ctrl Enter: every result).
  function T4Search([string]$term) {
    Eval "(async () => { document.querySelector('.topbar-search').click(); await new Promise((r) => setTimeout(r, 400)); const i = document.querySelector('.palette input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '$term'); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 900)); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); })()" | Out-Null
    Start-Sleep -Milliseconds 600
  }

  $script:t4Sel = "(s, v) => { const e = document.querySelector(s); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, v); e.dispatchEvent(new Event('change', { bubbles: true })); }"

  function T4Library([string]$size) {
    $open = "(document.querySelector('.sidebar .sidebar-title') || document.querySelector('.rail .side-kind')).click()"
    Click $open
    $ok = T4Wait "!!document.querySelector('.library-page .kit-stat') && !!document.querySelector('.library-page .card, .library-page .library-row')" 20
    Check "browse" "$size library loads its items and counts" $ok
    T4Page $size "library" ".library-page" @{ dim = "Sua Biblioteca"; stats = 1 }
    $tools = Eval "JSON.stringify({ seg: document.querySelectorAll('.library-page .library-views.kit-seg .kit-seg-btn').length, selects: document.querySelectorAll('.library-page-tools select').length, search: !!document.querySelector('.library-page-tools .list-search input'), add: !!document.querySelector('.library-page .library-new'), h: [...document.querySelectorAll('.library-page-tools .list-sort-pill, .library-page-tools .list-search')].map((e) => Math.round(e.getBoundingClientRect().height)) })" | ConvertFrom-Json
    Check "browse" "$size library tools as pills" ($tools.seg -eq 3 -and $tools.selects -eq 2 -and $tools.search -and $tools.add -and @($tools.h | ? { $_ -ne 30 }).Count -eq 0) "views $($tools.seg), selects $($tools.selects), search $($tools.search), new playlist $($tools.add), pill heights $($tools.h -join '/')"
    # Grid (the start, from the storage the recorder answers), then list and compact.
    $grid = Eval "JSON.stringify({ cards: document.querySelectorAll('.library-page .card-grid .card').length, drag: document.querySelectorAll('.library-page .card-grid .card[draggable=true]').length, pins: document.querySelectorAll('.library-page .card-pin').length, folders: document.querySelectorAll('.library-page .card .shape-folder').length })" | ConvertFrom-Json
    Check "browse" "$size library grid of floating cards" ($grid.cards -gt 0 -and $grid.drag -gt 0) "cards $($grid.cards), draggable $($grid.drag), pinned $($grid.pins), folders (pile) $($grid.folders)"
    T4Shots "library-grid-$size"
    Click "document.querySelectorAll('.library-page .library-views .kit-seg-btn')[0].click()"
    $list = Eval "JSON.stringify({ card: !!document.querySelector('.library-page .library-rows.kit-card.list'), rows: document.querySelectorAll('.library-page .library-row:not(.library-row-head)').length, drag: document.querySelectorAll('.library-page .library-row[draggable=true]').length, pins: document.querySelectorAll('.library-page .library-row .pin').length, on: document.querySelector('.library-page .library-views .kit-seg-btn.on').getAttribute('aria-label') })" | ConvertFrom-Json
    Check "browse" "$size library list view in one card" ($list.card -and $list.rows -gt 0 -and $list.drag -gt 0) "card $($list.card), rows $($list.rows), draggable $($list.drag), pinned $($list.pins), on '$($list.on)'"
    T4Page $size "library list" ".library-page" @{ dim = "Sua Biblioteca"; stats = 1 }
    T4Shots "library-list-$size"
    Click "document.querySelectorAll('.library-page .library-views .kit-seg-btn')[1].click()"
    $compact = [bool](Eval "!!document.querySelector('.library-page .library-rows.kit-card.compact .library-row:not(.library-row-head)')")
    Check "browse" "$size library compact view" $compact
    # Sort and group: the choice applies (a new read, groups with names).
    $n = Eval "__qtCalls.length"
    Eval "($($script:t4Sel))('.library-page-tools select', 'Alphabetical')" | Out-Null
    Start-Sleep -Milliseconds 1500
    $sort = Eval "JSON.stringify({ v: document.querySelectorAll('.library-page-tools select')[0].value, reads: __qtCalls.slice($n).filter((c) => c === 'spotify_query').length })" | ConvertFrom-Json
    Check "browse" "$size library sort fires" ($sort.v -eq "Alphabetical" -and $sort.reads -gt 0) "value $($sort.v), new reads $($sort.reads)"
    Eval "(() => { const e = document.querySelectorAll('.library-page-tools select')[1]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, 'creator'); e.dispatchEvent(new Event('change', { bubbles: true })); })()" | Out-Null
    $grouped = T4Wait "document.querySelectorAll('.library-page .library-group-name').length > 0" 15
    Check "browse" "$size library group fires" $grouped "$(Eval "document.querySelectorAll('.library-page .library-group-name').length") groups"
    T4Page $size "library grouped" ".library-page" @{ dim = "Sua Biblioteca"; stats = 1 }
    Eval "(() => { const e = document.querySelectorAll('.library-page-tools select')[1]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, 'none'); e.dispatchEvent(new Event('change', { bubbles: true })); })()" | Out-Null
    Eval "(() => { const e = document.querySelectorAll('.library-page-tools select')[0]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, 'Recents'); e.dispatchEvent(new Event('change', { bubbles: true })); })()" | Out-Null
    Start-Sleep -Milliseconds 800
    # Search in the kind: a read with the text, and Escape clears it.
    $n = Eval "__qtCalls.length"
    Eval "(() => { const i = document.querySelector('.library-page-tools .list-search input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'a'); i.dispatchEvent(new Event('input', { bubbles: true })); })()" | Out-Null
    Start-Sleep -Milliseconds 1500
    $typed = Eval "JSON.stringify({ v: document.querySelector('.library-page-tools .list-search input').value, reads: __qtCalls.slice($n).filter((c) => c === 'spotify_query').length })" | ConvertFrom-Json
    Eval "document.querySelector('.library-page-tools .list-search input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))" | Out-Null
    Start-Sleep -Milliseconds 500
    $cleared = Eval "document.querySelector('.library-page-tools .list-search input').value"
    Check "browse" "$size library search fires and Escape clears" ($typed.v -eq "a" -and $typed.reads -gt 0 -and $cleared -eq "") "typed '$($typed.v)', new reads $($typed.reads), after Escape '$cleared'"
    # New playlist opens its dialog (closed with Escape, nothing made).
    Click "document.querySelector('.library-page .library-new').click()"
    $dlg = [bool](Eval "!!document.querySelector('.dialog-backdrop')")
    Click $script:escKey
    $gone = -not [bool](Eval "!!document.querySelector('.dialog-backdrop')")
    Check "browse" "$size library New playlist opens its dialog" ($dlg -and $gone) "opened $dlg, closed by Escape $gone"
    # A folder: its page, "Folder" dimmed and the count inside.
    Click "document.querySelectorAll('.library-page .library-views .kit-seg-btn')[2].click()"
    $hasFolder = [bool](Eval "(() => { const f = document.querySelector('.library-page .card .shape-folder'); if (!f) return false; f.closest('.card').click(); return true; })()")
    if ($hasFolder) {
      $ok = T4Wait "!!document.querySelector('.library-page .kit-stat') && /Pasta/.test((document.querySelector('.library-page .kit-dim') || {}).innerText || '')" 15
      Check "browse" "$size folder page opens" $ok
      T4Page $size "folder" ".library-page" @{ dim = "^Pasta$"; stats = 1 }
      T4Shots "folder-$size"
    } else { Note "no folder in the Dev account's playlists: the folder page was not reached" }
  }

  function T4SearchPages([string]$size) {
    T4Search "rock"
    $ok = T4Wait "!!document.querySelector('.search .top-result, .search .tracklist')" 20
    Check "browse" "$size search shows results" $ok
    T4Page $size "search" ".search-view" @{ dim = "^rock$"; cards = 1 }
    $tabs = Eval "JSON.stringify((() => { const bar = document.querySelector('.search-tabs'), m = document.querySelector('.main').getBoundingClientRect(), b = bar.getBoundingClientRect(); return { pills: bar.querySelectorAll('.kit-pill').length, on: [...bar.querySelectorAll('.kit-pill.on')].map((e) => e.innerText), w: Math.round(b.width), main: Math.round(m.width), bg: getComputedStyle(bar).backgroundColor, radius: getComputedStyle(bar).borderTopLeftRadius }; })())" | ConvertFrom-Json
    Check "browse" "$size search kinds as pills on a floating bar" ($tabs.pills -eq 8 -and @($tabs.on).Count -eq 1 -and $tabs.w -lt $tabs.main - 8) "pills $($tabs.pills), on '$($tabs.on -join ',')', bar $($tabs.w)px of the column's $($tabs.main)px, $($tabs.bg), radius $($tabs.radius)"
    $top = Eval "JSON.stringify({ card: !!document.querySelector('.search .top-result.kit-card'), play: !!document.querySelector('.search .top-result .top-play'), songs: document.querySelectorAll('.search .search-songs .track-row').length })" | ConvertFrom-Json
    Check "browse" "$size search top result card and songs" ($top.card -and $top.play) "top result card $($top.card), play $($top.play), song rows $($top.songs)"
    T4Shots "search-$size"
    # The pills stay at the top while the results scroll.
    $stick = Eval "(async () => { const m = document.querySelector('.main'); m.scrollTop = 500; await new Promise((r) => setTimeout(r, 400)); const d = Math.round(document.querySelector('.search-tabs').getBoundingClientRect().top - m.getBoundingClientRect().top); const moved = m.scrollTop; m.scrollTop = 0; return moved + ' ' + d; })()"
    $sp = "$stick".Split(" ")
    Check "browse" "$size search pills stay at the top" ([int]$sp[0] -le 0 -or ([int]$sp[1] -ge 0 -and [int]$sp[1] -le 12)) "scrolled $($sp[0])px, bar $($sp[1])px under the column's top"
    # The top result's play: held back by the recorder, and the result remembered (held back too).
    $n = Eval "__qtCalls.length"
    Click "document.querySelector('.search .top-result .top-play').click()"
    $fired = Eval "JSON.stringify({ play: __qtCalls.slice($n).filter((c) => /spotify_play_context|spotify_resume|spotify_pause/.test(c)), saved: __t4Writes.includes('saveRecentSearches') })" | ConvertFrom-Json
    Check "browse" "$size search top result play fires" (@($fired.play).Count -gt 0 -and $fired.saved) "held back: $($fired.play -join ','), recent search held back: $($fired.saved)"
    # A kind: Artists.
    Click "document.querySelectorAll('.search-tabs .kit-pill')[2].click()"
    $ok = T4Wait "document.querySelectorAll('.search .card-grid .card').length > 0" 15
    $on = Eval "document.querySelector('.search-tabs .kit-pill.on').innerText"
    Check "browse" "$size search kind pill fires" ($ok -and $on -eq "Artistas") "on '$on', grid $ok"
    T4Page $size "search artists" ".search-view" @{ dim = "^rock$" }
    T4Shots "search-artists-$size"
    # Profiles, and someone else's profile from there.
    Click "document.querySelectorAll('.search-tabs .kit-pill')[7].click()"
    $ok = T4Wait "document.querySelectorAll('.search .card-grid .card').length > 0" 15
    if ($ok) {
      Click "document.querySelector('.search .card-grid .card').click()"
      $ok = T4Wait "!!document.querySelector('.profile .profile-hero .kit-stat')" 20
      Check "browse" "$size someone's profile opens" $ok
      T4Page $size "profile (someone)" ".profile" @{ stats = 2; cards = 1 }
      $f = T4Wait "!!document.querySelector('.profile .save-btn:not(:disabled)')" 10
      if ($f) {
        $before = Eval "document.querySelector('.profile .save-btn').innerText"
        Click "document.querySelector('.profile .save-btn').click()"
        $after = Eval "document.querySelector('.profile .save-btn').innerText"
        $w = Eval "JSON.stringify(__t4Writes.filter((o) => /followUsers|unfollowUsers/.test(o)))"
        Check "browse" "$size Follow fires (held back)" ($after -ne $before -and $w -ne "[]") "'$before' to '$after', held back: $w"
        Click "document.querySelector('.profile .save-btn').click()"
      } else { Check "browse" "$size Follow ready" $false "the button stayed disabled (is-following never answered)" }
      T4Corner $size "profile (someone)"
      T4Shots "profile-other-$size"
    } else { Note "no profiles for 'rock': someone else's profile was not reached" }
    # Nothing found: the empty state in a floating card.
    T4Search "zzqxv qjzzkx vvq"
    $ok = T4Wait "!!document.querySelector('.main .empty-state')" 20
    Check "browse" "$size search with nothing found" $ok
    T4Page $size "search empty" ".search-view" @{ dim = "zzqxv" }
    T4Shots "search-empty-$size"
  }

  # The card's corner button opens the menu; Escape closes it.
  function T4Corner([string]$size, [string]$page) {
    $c = Eval "JSON.stringify((() => { const b = document.querySelector('.main .kit-card > .kit-corner-btn'); if (!b) return null; const r = b.getBoundingClientRect(), p = b.parentElement.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top - p.top), right: Math.round(p.right - r.right), label: b.getAttribute('aria-label') }; })())" | ConvertFrom-Json
    if (-not $c) { Check "browse" "$size $page corner button" $false "none"; return }
    Click "document.querySelector('.main .kit-card > .kit-corner-btn').click()"
    $menu = [bool](Eval "!!document.querySelector('.menu')")
    Click $script:escKey
    $closed = -not [bool](Eval "!!document.querySelector('.menu')")
    Check "browse" "$size $page corner button opens the menu" ($c.w -eq 28 -and $c.h -eq 28 -and $c.top -eq 12 -and $c.right -eq 12 -and $menu -and $closed) "$($c.w)x$($c.h) at $($c.top)/$($c.right) from the corner, '$($c.label)', menu $menu, closed $closed"
  }

  function T4ExploreGenreCards([string]$size) {
    RailClick "Explorar"
    $ok = T4Wait "document.querySelectorAll('.explore .category').length > 0" 20
    Check "browse" "$size Explore loads" $ok
    T4Page $size "explore" ".explore" @{ dim = "g.neros e humores"; cards = 2 }
    $e = Eval "JSON.stringify({ pills: document.querySelectorAll('.explore .mood-chips .kit-pill').length, sections: document.querySelectorAll('.explore .category-card.kit-card').length, colours: new Set([...document.querySelectorAll('.explore .category')].map((c) => c.style.background)).size, tiles: document.querySelectorAll('.explore .category').length })" | ConvertFrom-Json
    Check "browse" "$size Explore pills and tile colours" ($e.pills -gt 0 -and $e.sections -ge 2 -and $e.colours -gt 1) "mood pills $($e.pills), section cards $($e.sections), tiles $($e.tiles) in $($e.colours) colours"
    $all = Eval "(async () => { const c = document.querySelector('.explore .category-card'); const g = c.querySelector('.category-grid'); const b = c.querySelector('.show-all'); const h0 = g.getBoundingClientRect().height; b.click(); await new Promise((r) => setTimeout(r, 500)); const h1 = g.getBoundingClientRect().height; const open = !g.classList.contains('one-row'); b.click(); await new Promise((r) => setTimeout(r, 300)); return JSON.stringify({ h0: Math.round(h0), h1: Math.round(h1), open, back: g.classList.contains('one-row') }); })()" | ConvertFrom-Json
    Check "browse" "$size Explore Show all and less" ($all.open -and $all.back -and $all.h1 -gt $all.h0) "one row $($all.h0)px, all $($all.h1)px, back to one row $($all.back)"
    T4Shots "explore-$size"
    # A mood pill opens its page: the band in the tile's colour, the title white in both themes.
    Click "document.querySelector('.explore .mood-chips .kit-pill').click()"
    $ok = T4Wait "!!document.querySelector('.browse .genre-band') && document.querySelectorAll('.browse .shelf').length > 0" 20
    Check "browse" "$size mood pill opens its page" $ok
    T4Page $size "genre" ".browse" @{ dim = "G.neros|Humor e momento|Descobrir" }
    SetTheme "light"
    $white = Eval "JSON.stringify({ t: getComputedStyle(document.querySelector('.genre-band .kit-title')).color, d: getComputedStyle(document.querySelector('.genre-band .kit-dim')).color, tint: getComputedStyle(document.querySelector('.genre-band')).getPropertyValue('--tint').trim() })" | ConvertFrom-Json
    SetTheme "dark"
    Check "browse" "$size genre title white on its colour (light theme)" ($white.t -eq "rgb(255, 255, 255)" -and $white.d -match "^rgba\(255, 255, 255" -and $white.tint -and $white.tint -ne "#3a3a3a") "title $($white.t), dim $($white.d), tint $($white.tint)"
    T4Shots "genre-$size"
    $genre = Eval "document.querySelector('.genre-band .kit-title').firstChild.textContent.trim()"
    $has = [bool](Eval "(() => { const b = document.querySelector('.browse .show-all'); if (b) b.click(); return !!b; })()")
    if ($has) {
      $ok = T4Wait "document.querySelectorAll('.cards-page .card-grid .card').length > 0" 20
      Check "browse" "$size genre Show all opens" $ok
      T4Page $size "show all (genre)" ".cards-page" @{ dim = [regex]::Escape($genre) }
      T4Shots "showall-genre-$size"
    } else { Note "the genre page has no row with Show all" }
    # Show all from Home: "Home" dimmed, in Portuguese.
    RailClick $RAIL.home
    $has = T4Wait "!!document.querySelector('.main .show-all')" 15
    if ($has) {
      Click "document.querySelector('.main .show-all').click()"
      $ok = T4Wait "document.querySelectorAll('.cards-page .card-grid .card').length > 0" 20
      Check "browse" "$size Home Show all opens" $ok
      T4Page $size "show all (home)" ".cards-page" @{ dim = "^In.cio$" }
      T4Shots "showall-home-$size"
    } else { Note "Home has no row with Show all" }
  }

  function T4OwnProfile([string]$size) {
    Eval "(async () => { document.querySelector('.avatar-btn').click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector('.avatar-menu-head').click(); })()" | Out-Null
    $ok = T4Wait "!!document.querySelector('.profile .profile-hero .kit-stat')" 20
    Check "browse" "$size your profile opens" $ok
    T4Page $size "profile (yours)" ".profile" @{ stats = 2; cards = 1 }
    Check "browse" "$size your profile Copy link button" ([bool](Eval "!!document.querySelector('.profile .profile-actions .pill-button')")) "(not clicked: it writes the clipboard)"
    T4Corner $size "profile (yours)"
    T4Shots "profile-me-$size"
  }

  function BrowseRun {
    "--- browse"
    $block = $BLOCK_DRAG + $WINDOW_CMDS + @("spotify_play_context", "spotify_play_tracks", "spotify_pause", "spotify_resume", "spotify_add_to_queue")
    $keys = @("libraryPageView", "librarySort", "libraryGroup")
    $kept = Eval "JSON.stringify({ libraryPageView: localStorage.libraryPageView ?? null, librarySort: localStorage.librarySort ?? null, libraryGroup: localStorage.libraryGroup ?? null })" | ConvertFrom-Json
    "  profile storage before: view=$($kept.libraryPageView) sort=$($kept.librarySort) group=$($kept.libraryGroup)"
    $start = @{ lang = "pt"; libraryPageView = "grid"; librarySort = "Recents"; libraryGroup = "none" }
    try {
      foreach ($sz in @(@{ name = "1280"; w = 1280; h = 800; storage = @{ sidebarCollapsed = "0"; panel = "queue" } }, @{ name = "960"; w = 960; h = 620; storage = @{ sidebarCollapsed = $null; panel = $null } })) {
        SetSize $sz.w $sz.h
        $st = @{} + $start; foreach ($k in $sz.storage.Keys) { $st[$k] = $sz.storage[$k] }
        Reload @{ block = $block; fake = @{}; storage = $st } ".rail"
        T4Guard
        T4Library $sz.name
        T4SearchPages $sz.name
        T4ExploreGenreCards $sz.name
        T4OwnProfile $sz.name
      }
      # 960 with Your Library opened by Ctrl B: the narrowest page column; overflow and overlap only.
      Click $script:ctrlB
      Check "browse" "960 Ctrl B opens Your Library" ([bool](Eval "!!document.querySelector('.sidebar')"))
      Click "document.querySelector('.sidebar .sidebar-title').click()"
      T4Wait "!!document.querySelector('.library-page .kit-stat')" 15 | Out-Null
      T4Page "960 open" "library" ".library-page" @{ dim = "Sua Biblioteca"; stats = 1 }
      Shot "browse-library-960open-dark"
      T4Search "rock"; T4Wait "!!document.querySelector('.search .top-result, .search .tracklist')" 20 | Out-Null
      T4Page "960 open" "search" ".search-view" @{ dim = "^rock$" }
      Shot "browse-search-960open-dark"
      RailClick "Explorar"; T4Wait "document.querySelectorAll('.explore .category').length > 0" 20 | Out-Null
      T4Page "960 open" "explore" ".explore" @{ dim = "g.neros" }
      Eval "(async () => { document.querySelector('.avatar-btn').click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector('.avatar-menu-head').click(); })()" | Out-Null
      T4Wait "!!document.querySelector('.profile .profile-hero .kit-stat')" 20 | Out-Null
      T4Page "960 open" "profile" ".profile" @{ stats = 2 }
      Shot "browse-profile-960open-dark"
      Click $script:ctrlB
    } finally {
      # The profile's own values back, as they were before this run.
      $restore = @()
      foreach ($k in $keys) {
        $v = $kept.$k
        $restore += if ($null -eq $v) { "localStorage.removeItem('$k')" } else { "localStorage.setItem('$k', $(ConvertTo-Json -Compress $v))" }
      }
      Eval ($restore -join "; ") | Out-Null
      $now = Eval "JSON.stringify({ libraryPageView: localStorage.libraryPageView ?? null, librarySort: localStorage.librarySort ?? null, libraryGroup: localStorage.libraryGroup ?? null })" | ConvertFrom-Json
      Check "browse" "library storage restored" ($now.libraryPageView -eq $kept.libraryPageView -and $now.librarySort -eq $kept.librarySort -and $now.libraryGroup -eq $kept.libraryGroup) "view=$($now.libraryPageView) sort=$($now.librarySort) group=$($now.libraryGroup)"
      $w = Eval "JSON.stringify(window.__t4Writes || [])"
      "  writes held back by the guard: $w"
    }
  }

  # ---------------------------------------------------------------- run ----

  if ($CloseToTrayOff) {
    # The other half of the close button: with "close to tray" off it quits, like the old X. The
    # file is kept byte for byte and only that one value is changed, so its text (a device name
    # with accents) comes back exactly.
    $backup = [IO.File]::ReadAllBytes($SettingsFile)
    $hash = (Get-FileHash $SettingsFile).Hash
    try {
      $text = [IO.File]::ReadAllText($SettingsFile, [Text.Encoding]::UTF8)
      $off = [regex]::Replace($text, '("close_to_tray"\s*:\s*)true', '${1}false')
      [IO.File]::WriteAllText($SettingsFile, $off, (New-Object Text.UTF8Encoding($false)))
      Launch; Connect
      if (-not (WaitFor "!!document.querySelector('.topbar .window-controls')" 40)) { throw "no shell" }
      Eval "document.querySelectorAll('.topbar .window-controls button')[2].click()" | Out-Null
      $gone = $false
      for ($i = 0; $i -lt 20 -and -not $gone; $i++) { Start-Sleep -Milliseconds 500; $gone = -not (Get-Process -Id $script:procId -ErrorAction SilentlyContinue) }
      Check "shell" "close quits (setting off)" $gone "exited=$gone"
    } finally {
      Stop-App
      [IO.File]::WriteAllBytes($SettingsFile, $backup)
      Check "settings" "settings file restored" ((Get-FileHash $SettingsFile).Hash -eq $hash) $SettingsFile
    }
  } else {
    Launch; Connect
    foreach ($name in $Screens) { if ($name -and $SURFACES.Contains($name)) { RunSurface $name } }
    if ($Screens -contains "layout") { LayoutRun }
    if ($Screens -contains "browse") { BrowseRun }
    if (-not $SkipExtras) { ShellExtras }
  }
} finally {
 # The lock is freed in its own finally: an error while closing up must not leave it to the next run
 # as abandoned.
 try {
  if (Get-Command Stop-App -ErrorAction SilentlyContinue) { Stop-App } else { [QW]::CloseDesk() }
  $fgSeen = [QW]::StopWatch()
  if ($fgSeen.Count) {
    $ours = @($script:procId) + @($script:viewPids) | ? { $_ }
    $fgList = ($fgSeen.Keys | % { "$([QW]::NameOf($_))($_) x$($fgSeen[$_])" }) -join ", "
    if ($Desktop) {
      # A window on another desktop cannot take this one's foreground at all: shown, not counted.
      "  user's foreground during the run (not a check on a separate desktop): $fgList"
    } else {
      Check "user" "foreground never ours" (@($fgSeen.Keys | ? { $ours -contains $_ }).Count -eq 0) $fgList | Out-Host
    }
  }
  # Written even when the run stopped before any check: an empty report says so.
  ConvertTo-Json -InputObject $script:results.ToArray() -Depth 4 | Set-Content (Join-Path $Out "report$(if ($CloseToTrayOff) { '-tray-off' }).json") -Encoding UTF8
  $bad = @($script:results | ? { -not $_.ok })
  "{0} checks, {1} failed" -f $script:results.Count, $bad.Count
 } finally {
  if ($script:locked) {
    if (Test-Path $ownerFile) { $o = ReadOwner; if ($o -and $o.harnessPid -eq $PID) { Remove-Item $ownerFile -Force } }
    $script:mutex.ReleaseMutex()
    Note "lock on $Identifier released"
  }
  $script:mutex.Dispose()
 }
}
