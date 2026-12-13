# Behaviour matrix check: boots the app several times with forced configs and
# asserts what the renderer reports. Covers the things a human would otherwise
# have to click through: pause/resume, every scale, every behaviour mode, drag,
# and that the pet window hugs the sprite (so clicks land on the cat).
#
#   powershell -File scripts/verify-behaviour.ps1
#   powershell -File scripts/verify-behaviour.ps1 -Exe dist\portable\CalicoPet-portable-0.1.0.exe

param(
  [string]$Exe = '',
  [string]$LogDir = 'dist\smoke',
  [string]$Only = ''
)

$ErrorActionPreference = 'Stop'
# The host tooling may launch this script with Electron forced into Node mode
# (ELECTRON_RUN_AS_NODE=1) and with an injected NODE_OPTIONS preload. Both make
# electron.exe exit before app.whenReady; the app test must start a real runtime.
$env:ELECTRON_RUN_AS_NODE = $null
$env:NODE_OPTIONS = $null
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$logDirFull = (Resolve-Path $LogDir).Path
$resultsDir = Join-Path $logDirFull 'results'
Remove-Item $resultsDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $resultsDir | Out-Null
$script:caseResults = @()

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not $Exe -and -not (Test-Path $electron)) { throw "electron runtime missing: $electron" }
if ($Exe -and -not (Test-Path -LiteralPath $Exe)) { throw "exe not found: $Exe" }

# native sprite size from assets/sprites/chibi-hd/meta.json, and the window pad
$NW = 76
$NH = 68
$PAD = 6

# case name -> @{ config; probe; expect = <scriptblock taking the diag> }
# each case gets a throwaway --user-data-dir so cases cannot pollute each other
# (and so a smoke run never touches the real %APPDATA%\CalicoPet config)
$cases = @(
  @{ name = 'default-rest-3x'; config = @{}; expect = {
      param($d)
      $d.scale -eq 3 -and $d.mode -eq 'rest' -and -not $d.paused -and $d.css.w -eq ($NW * 3) } },
  @{ name = 'paused'; config = @{ paused = $true }; expect = {
      param($d) $d.paused -eq $true } },
  @{ name = 'scale-2x'; config = @{ scale = 2 }; expect = {
      param($d) $d.scale -eq 2 -and $d.css.w -eq ($NW * 2) -and $d.css.h -eq ($NH * 2) } },
  @{ name = 'scale-4x'; config = @{ scale = 4 }; expect = {
      param($d) $d.scale -eq 4 -and $d.css.w -eq ($NW * 4) -and $d.css.h -eq ($NH * 4) } },
  @{ name = 'scale-6x'; config = @{ scale = 6 }; expect = {
      param($d) $d.scale -eq 6 -and $d.css.w -eq ($NW * 6) -and $d.css.h -eq ($NH * 6) } },
  @{ name = 'mode-roam'; config = @{ mode = 'roam' }; expect = {
      param($d) $d.mode -eq 'roam' } },
  @{ name = 'mode-follow'; config = @{ mode = 'follow' }; expect = {
      param($d) $d.mode -eq 'follow' } },
  # drag must actually move the pet -- this regressed once (a stale interactive
  # flag swallowed the pointerdown) so it is checked on every run
  @{ name = 'drag-moves'; config = @{}; probe = 'drag'; expect = {
      param($d)
      $d.drag.moved -eq $true -and $d.drag.started -eq $true -and `
      $d.drag.hitAtFrom -eq $true -and $d.drag.landedAt -eq $true } },
  # the pet window must hug the sprite: that is what makes a click on the cat a
  # click on the window, with no click-through machinery involved
  @{ name = 'window-hugs-pet'; config = @{}; probe = 'window'; expect = {
      param($d) $d.windowCheck.sizedRight -eq $true } },
  # the pixel hit test must accept the cat and reject the transparent padding;
  # this is what caught the canvas-offset coordinate bug
  @{ name = 'hit-test'; config = @{}; probe = 'hittest'; expect = {
      param($d) $d.hitCheck.ok -eq $true -and $d.hitCheck.centreProbe.hit -eq $true } },
  # window motion must not oscillate. Twitching is a feedback loop, so direction
  # reversals are the real signal. Movement is judged by the total distance
  # travelled, not the displacement over the window: roam stands still between
  # destinations, so a rest inside the window can leave spanX near zero.
  @{ name = 'smooth-roam'; config = @{ mode = 'roam' }; probe = 'smooth'; expect = {
      param($d) $d.smooth.ok -eq $true -and ($d.smooth.pathX + $d.smooth.pathY) -gt 40 -and $d.smooth.maxStepY -le 260 } },
  # At fast speed the old 120ms recentre throttle moved the native window in
  # batches whose median step was ~32px. A median over moving frames is robust
  # to one OS scheduling spike while still rejecting that batchy cadence.
  @{ name = 'smooth-roam-fast'; config = @{ mode = 'roam'; roamSpeed = 'fast' }; probe = 'smooth'; smokeMs = 7000; waitMs = 35000; expect = {
      param($d) $d.smooth.ok -eq $true -and ($d.smooth.pathX + $d.smooth.pathY) -gt 40 -and $d.smooth.medianStepX -le 10 -and $d.smooth.medianStepY -le 10 } },
  @{ name = 'smooth-follow'; config = @{ mode = 'follow' }; probe = 'smooth'; expect = {
      param($d) $d.smooth.ok -eq $true -and ($d.smooth.pathX + $d.smooth.pathY) -gt 40 -and `
      $d.smooth.medianStepX -le 12 -and $d.smooth.medianStepY -le 12 } },
  # a drag must track the pointer 1:1 and never move backwards
  @{ name = 'drag-path'; config = @{}; probe = 'dragpath'; expect = {
      param($d) $d.dragPath.ok -eq $true -and $d.dragPath.backSteps -eq 0 } },
  # the alpha-silhouette hit area must sit inside the rendered sprite
  @{ name = 'hit-grid'; config = @{}; probe = 'hitgrid'; expect = {
      param($d) $d.hitGrid.ok -eq $true } },
  # walk only while the controller is moving, never while resting between legs
  @{ name = 'gait-anim'; config = @{}; probe = 'gait'; expect = {
      param($d) $d.gaitCheck.ok -eq $true } },
  # FOCUS. The context menu is the one time the pet window may be activatable.
  # Closing it from the keyboard must leave the foreground where it is (never
  # push it onto whichever window is next in Z order), and going back to another
  # window must make the pet non-activatable again.
  @{ name = 'menu-focus'; config = @{}; probe = 'menu'; smokeMs = 8000; waitMs = 30000; expect = {
      param($d) $d.menuCheck.ok -eq $true } },
  # ANIMATION vs LOCOMOTION. A blink is a seated pose and must not ride along
  # with a walking cat; a reaction holds the next step until it has played; a
  # roaming cat never dozes at a stop, while a resting cat still does.
  @{ name = 'anim-travel'; config = @{}; probe = 'travel'; smokeMs = 12000; waitMs = 60000; expect = {
      param($d)
      $d.travelCheck.ok -eq $true -and $d.travelCheck.blinkRides -eq $false -and `
      $d.travelCheck.reactionHolds -eq $true -and $d.travelCheck.reactionResumes -eq $true -and `
      $d.travelCheck.dozesAtStop -eq $false -and $d.travelCheck.restDozes -eq $true } },
  # the canvas must be hit-testable: `pointer-events: none` on it makes pointer
  # events never target it, and dragging silently stops working
  @{ name = 'dom-target'; config = @{}; probe = 'domtarget'; expect = {
      param($d)
      $d.domTarget.ok -eq $true -and $d.domTarget.hitIsCanvas -eq $true -and `
      $d.domTarget.bubbled -eq $true } },
  # LONG-PRESS DRAG. This drives real pointer events through the DOM rather than
  # the renderer's test hook, because the hook cannot see: a wrong grab offset
  # (the pet then runs the wrong way), or a pointer that outruns the small pet
  # window and leaves `dragging` stuck true (the pet then ignores the mouse).
  @{ name = 'drag-pointer'; config = @{}; probe = 'dragprobe'; smokeMs = 9000; waitMs = 45000; expect = {
      param($d)
      $d.dragProbe.ok -eq $true -and $d.dragProbe.gotToFirstMove -eq $true -and `
      $d.dragProbe.gotToSecondMove -eq $true -and $d.dragProbe.stuckAfterRelease -eq $false -and `
      $d.dragProbe.releasedCleanly -eq $true -and $d.dragProbe.dragWindowDrift -le 20 -and `
      $d.dragProbe.dragWindowSettleMs -le 50 } },
  # CARRY: dragging must hold the "picked up by the scruff" pose for the WHOLE
  # drag. As a transient it expired after ~0.3s, and an idle blink could steal it.
  @{ name = 'carry-pose'; config = @{}; probe = 'carry'; smokeMs = 14000; expect = {
      param($d)
      $d.carryCheck.ok -eq $true -and $d.carryCheck.held.override -eq 'carry' -and `
      $d.carryCheck.held.persistent -eq $true } },
  # WINDOW-POSITION SYNC: the renderer converts pointer client coordinates to
  # screen coordinates with the window rectangle it knows, so that copy must stay
  # current while the window moves. When it did not, the hit test was off by up to
  # 904px and the cat could not be grabbed at all -- in every mode, which is
  # exactly what the user reported.
  @{ name = 'window-sync'; config = @{ mode = 'roam'; roamSpeed = 'fast' }; probe = 'stale'; smokeMs = 14000; expect = {
      param($d) $d.staleCheck.ok -eq $true -and $d.staleCheck.samples -gt 5 } },
  @{ name = 'gesture'; config = @{}; probe = 'gesture'; smokeMs = 12000; expect = {
      param($d) $d.gestureCheck.ok -eq $true -and $d.gestureCheck.clickHadNoImmediateCarry -eq $true -and `
      $d.gestureCheck.pausedTray.Count -eq 0 -and $d.gestureCheck.pauseEndedDrag -eq $true } },
  @{ name = 'display-check'; config = @{}; probe = 'display'; expect = {
      param($d) $d.displayCheck.ok -eq $true -and $d.displayCheck.fixedInside -eq $true -and `
      $d.displayCheck.autoPreserved -eq $true -and $d.displayCheck.clamped -eq $true } },
  @{ name = 'natural-check'; config = @{}; probe = 'natural'; smokeMs = 40000; expect = {
      param($d) $d.naturalCheck.ok -eq $true -and $d.naturalCheck.results.Count -ge 1 } },
  @{ name = 'dialogue-check'; config = @{}; probe = 'dialogue'; smokeMs = 14000; expect = {
      param($d) $d.dialogueCheck.ok -eq $true -and $d.dialogueCheck.hiddenOnDisable -eq $true -and `
      $d.dialogueCheck.randomOff -eq $true -and $d.dialogueCheck.periodLabel -eq $true -and `
      $d.dialogueCheck.belowPlacement -eq $true -and $d.dialogueCheck.tailFollows -eq $true -and $d.dialogueCheck.edgeInside -eq $true } },
  # v1.1 also checks, on the same page: no trace of the removed plugin tab, the
  # six coat cards and what picking one does, the full-screen switch, the
  # pomodoro and reminder controls, and that no page is clipped in either theme
  # at the default window size or the narrowest one.
  @{ name = 'settings-check'; config = @{}; probe = 'settings'; smokeMs = 50000; waitMs = 90000; expect = {
      param($d) $d.settingsCheck.ok -eq $true -and $d.settingsCheck.tabs.Count -eq 7 -and `
      $d.settingsCheck.restoredScale -eq $d.settingsCheck.beforeScale -and `
      $d.settingsCheck.features.noPluginLeftovers -eq $true -and `
      $d.settingsCheck.features.coatCards -eq $true -and $d.settingsCheck.features.coatSwitch -eq $true -and `
      $d.settingsCheck.features.coatKeyboard -eq $true -and $d.settingsCheck.features.autoHideSwitch -eq $true -and `
      $d.settingsCheck.features.durations -eq $true -and $d.settingsCheck.features.reminderControls -eq $true -and `
      $d.settingsCheck.features.sessionFromPage -eq $true -and $d.settingsCheck.layoutClean -eq $true -and `
      $d.settingsCheck.layout.wide.Count -eq 14 -and $d.settingsCheck.layout.narrow.Count -eq 14 } },
  @{ name = 'shape-check'; config = @{}; probe = 'shape'; smokeMs = 8000; expect = {
      param($d) $d.shapeCheck.ok -eq $true -and $d.shapeCheck.initialBody -eq $true -and `
      $d.shapeCheck.initialPaddingExcluded -eq $true -and $d.shapeCheck.scaleUpdated -eq $true -and `
      $d.shapeCheck.errors -eq 0 } },
  @{ name = 'pixel-check'; config = @{ paused = $true }; probe = 'pixels'; smokeMs = 9000; expect = {
      param($d) $d.pixelCheck.ok -eq $true -and $d.pixelCheck.nativeWidth -eq $NW -and `
      $d.pixelCheck.nativeHeight -eq $NH -and $d.pixelCheck.unexpectedColors.Count -eq 0 -and `
      $d.pixelCheck.carry.ok -eq $true -and $d.pixelCheck.carry.frame -match '^carry_\d\.png$' } },
  @{ name = 'perf-check'; config = @{}; probe = 'perf'; smokeMs = 15000; waitMs = 30000; expect = {
      param($d) $d.perfCheck.ok -eq $true -and $d.perfCheck.pausedStable -eq $true -and `
      $d.perfCheck.maskEfficient -eq $true -and $d.perfCheck.normal60Hz -eq $true -and `
      $d.perfCheck.saver30Hz -eq $true } },
  @{ name = 'recovery-check'; config = @{}; probe = 'recovery'; smokeMs = 20000; waitMs = 30000; expect = {
      param($d) $d.recoveryCheck.ok -eq $true -and $d.recoveryCheck.didReload -eq $true -and `
      $d.recoveryCheck.ready -eq $true -and $d.recoveryCheck.attempts -eq 1 } },
  @{ name = 'power-check'; config = @{ mode = 'follow' }; probe = 'power'; smokeMs = 10000; expect = {
      param($d) $d.powerCheck.ok -eq $true -and $d.powerCheck.hiddenStopped -eq $true -and `
      $d.powerCheck.restored -eq $true -and $d.powerCheck.lockStopped -eq $true -and `
      $d.powerCheck.saver30Hz -eq $true -and $d.powerCheck.pausedPreserved -eq $true } },
  # FREE ROAM must use the WHOLE work area, not just the bottom strip: the pet
  # used to walk along the ground line only, so nothing ever moved vertically.
  @{ name = 'roam-vertical'; config = @{ mode = 'roam' }; probe = 'roam'; smokeMs = 40000; waitMs = 70000; expect = {
      param($d)
      $d.roamCheck.ok -eq $true -and $d.roamCheck.slicesVisited -ge 4 -and `
      $d.roamCheck.offFloorSamples -gt 20 -and $d.roamCheck.leftGroundBy -gt 400 } },
  # FACING is not probed separately: the drawing faces the way the cat moves, and
  # drag-pointer covers it (a leftward drag must report facing -1, a rightward one
  # +1). The mirroring itself is checked against the artwork in
  # tools/check_facing_metric.py, which is where it belongs.
  # WALK SPEED presets: slow / normal / fast must actually differ. Reads the
  # renderer's measured per-frame speed, so it is short and deterministic.
  @{ name = 'speed-slow'; config = @{ mode = 'roam'; roamSpeed = 'slow' }; probe = 'speed'; smokeMs = 12000; expect = {
      param($d) $d.speedCheck.peakSpeed -ge 45 -and $d.speedCheck.peakSpeed -le 80 } },
  @{ name = 'speed-normal'; config = @{ mode = 'roam'; roamSpeed = 'normal' }; probe = 'speed'; smokeMs = 12000; expect = {
      param($d) $d.speedCheck.peakSpeed -ge 95 -and $d.speedCheck.peakSpeed -le 150 } },
  @{ name = 'speed-fast'; config = @{ mode = 'roam'; roamSpeed = 'fast' }; probe = 'speed'; smokeMs = 12000; expect = {
      param($d) $d.speedCheck.peakSpeed -ge 175 -and $d.speedCheck.peakSpeed -le 250 } },
  # v1.1 COATS. Every coat is the calico artwork recoloured through the 22-colour
  # lookup and nothing else. The real backing store is compared with an
  # independently recoloured copy of the source frame at 2x/3x/4x/6x and in both
  # facings, and the click mask and the native window shape with the calico's.
  @{ name = 'coat-check'; config = @{}; probe = 'coat'; smokeMs = 50000; waitMs = 90000; expect = {
      param($d)
      $d.coatCheck.ok -eq $true -and $d.coatCheck.audits -eq 48 -and $d.coatCheck.auditFailures -eq 0 -and `
      $d.coatCheck.shapeFailures -eq 0 -and $d.coatCheck.maskMismatches -eq 0 -and `
      $d.coatCheck.shapeMismatches -eq 0 -and $d.coatCheck.carriedOn -eq $true -and `
      $d.coatCheck.roundTrip -eq $true -and $d.coatCheck.hotSwitchMs -ge 0 -and $d.coatCheck.hotSwitchMs -le 400 } },
  # v1.1 FULL-SCREEN AUTO-HIDE. The pet steps aside for a full-screen app on its
  # own display and comes back unchanged: nothing persisted, the frame loop at
  # rest, no dozing on return, the user's own hide still winning, a locked screen
  # outranking it. Runs one real detector helper and checks, after the app has
  # exited, that no helper was left behind.
  @{ name = 'fullscreen-check'; config = @{}; probe = 'fullscreen'; smokeMs = 55000; waitMs = 100000; expect = {
      param($d)
      $d.fullscreenCheck.ok -eq $true -and $d.fullscreenCheck.hidesForFullscreen -eq $true -and `
      $d.fullscreenCheck.nothingPersisted -eq $true -and $d.fullscreenCheck.loopStopped -eq $true -and `
      $d.fullscreenCheck.manualWins -eq $true -and $d.fullscreenCheck.helperAnswered -eq $true -and `
      $d.fullscreenCheck.helperStoppedOnLock -eq $true }; after = {
      param($d, $AppProcess)
      $pids = @($d.fullscreenCheck.helper.pid, $d.fullscreenCheck.helper.secondPid) | Where-Object { $_ }
      $deadline = (Get-Date).AddSeconds(8)
      do {
        $alive = @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
        if ($alive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
      } while ((Get-Date) -lt $deadline)
      if ($alive.Count -gt 0) { return $false }
      # a detector helper whose parent is gone is an orphan; one whose parent is
      # alive belongs to a CalicoPet that is still running
      $helpers = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
        Where-Object { $_.CommandLine -like '*fullscreen-probe.ps1*' })
      $orphans = @($helpers | Where-Object { -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue) })
      return ($orphans.Count -eq 0) } },
  # v1.1 POMODORO + REMINDERS, end to end: the settings page and the menu drive
  # the scheduler in the main process, the cat performs each cue and its bubble
  # carries a line of its own personality, reminders wait while the pet is hidden
  # and are skipped rather than replayed late, a locked screen stops the clock.
  @{ name = 'companion-check'; config = @{}; probe = 'companion'; smokeMs = 60000; waitMs = 110000; expect = {
      param($d)
      $d.companionCheck.ok -eq $true -and $d.companionCheck.catSettlesDown -eq $true -and `
      $d.companionCheck.startLineSaid -eq $true -and $d.companionCheck.wokeToStretch -eq $true -and `
      $d.companionCheck.reminderWaits -eq $true -and $d.companionCheck.reminderSkipped -eq $true -and `
      $d.companionCheck.lockStopsClock -eq $true } }
)

if ($Only) {
  $cases = @($cases | Where-Object { $_.name -eq $Only })
  if ($cases.Count -eq 0) { throw "unknown behaviour case: $Only" }
}

function Save-CaseResult {
  param(
    [string]$CaseName,
    [bool]$Passed,
    [string]$SummaryText,
    [string]$LogPath,
    $Diag = $null
  )
  $record = [ordered]@{
    name = $CaseName
    passed = $Passed
    summary = $SummaryText
    log = $LogPath
    recordedAt = (Get-Date -Format o)
    diagnostics = $Diag
  }
  $record | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath (Join-Path $resultsDir "$CaseName.json") -Encoding UTF8
  $brief = [pscustomobject]@{ name = $CaseName; passed = $Passed; summary = $SummaryText; log = $LogPath }
  $script:caseResults = @($script:caseResults) + @($brief)
  $passedCount = @($script:caseResults | Where-Object { $_.passed }).Count
  $progress = [ordered]@{
    total = $cases.Count
    completed = $script:caseResults.Count
    passed = $passedCount
    failed = $script:caseResults.Count - $passedCount
    complete = $script:caseResults.Count -eq $cases.Count
    cases = $script:caseResults
  }
  $progress | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $logDirFull 'summary.json') -Encoding UTF8
  $lines = @($script:caseResults | ForEach-Object { "{0}  {1}  {2}" -f $(if ($_.passed) { 'PASS' } else { 'FAIL' }), $_.name, $_.summary })
  $lines += "completed=$($script:caseResults.Count)/$($cases.Count) passed=$passedCount failed=$($script:caseResults.Count - $passedCount)"
  $lines | Set-Content -LiteralPath (Join-Path $logDirFull 'summary.txt') -Encoding UTF8
}

$failures = 0
foreach ($case in $cases) {
  $log = Join-Path $logDirFull "$($case.name).log"
  Remove-Item $log -Force -ErrorAction SilentlyContinue
  $env:PET_LOG = $log
  # per-case timing: probes that watch the pet for a while need a longer run
  $smokeMs = if ($case.smokeMs) { $case.smokeMs } else { 6000 }
  $waitMs = if ($case.waitMs) { $case.waitMs } else { 30000 }
  $env:PET_SMOKE_MS = "$smokeMs"
  $env:PET_TEST_CONFIG = ($case.config | ConvertTo-Json -Compress)
  if ($case.probe) { $env:PET_TEST_PROBE = $case.probe } else { Remove-Item Env:PET_TEST_PROBE -ErrorAction SilentlyContinue }

  $userData = Join-Path $logDirFull "userdata-$($case.name)"
  Remove-Item $userData -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $userData | Out-Null
  # --user-data-dir alone is ignored once app.setName() has changed the default
  # path, so pass the explicit test-only override as well.
  $env:PET_USER_DATA_DIR = $userData
  $common = @('--user-data-dir', $userData)

  if ($Exe) {
    $proc = Start-Process -FilePath $Exe -ArgumentList $common -PassThru
  } else {
    # No -NoNewWindow: Windows PowerShell 5.1 fails to start a child when the
    # inherited environment contains case-duplicated variables such as
    # HTTPS_PROXY/https_proxy. The app writes its own log, so sharing this
    # console is not required.
    $proc = Start-Process -FilePath $electron -ArgumentList (@('.') + $common) -PassThru -WorkingDirectory $root
  }
  $proc.WaitForExit($waitMs) | Out-Null
  if (-not $proc.HasExited) { try { $proc.Kill() } catch { } }

  $text = if (Test-Path $log) { Get-Content $log -Raw -Encoding UTF8 } else { '' }
  $m = [regex]::Match($text, '\[smoke\] renderer ready: (\{.*\})')
  if (-not $m.Success) {
    Write-Host ("FAIL  {0,-18} renderer never reported ready | exit={1} logExists={2}" -f $case.name, $proc.ExitCode, (Test-Path $log))
    if (Test-Path -LiteralPath $log) {
      Write-Host "--- $($case.name) detailed log ---"
      Get-Content -LiteralPath $log -Encoding UTF8 | ForEach-Object { Write-Host $_ }
      Write-Host "--- end $($case.name) log ---"
    }
    Save-CaseResult -CaseName $case.name -Passed $false -SummaryText "renderer never reported ready; exit=$($proc.ExitCode); logExists=$(Test-Path $log)" -LogPath $log
    $failures++
    continue
  }
  $diag = $m.Groups[1].Value | ConvertFrom-Json
  $expectation = $case['expect']
  if ($expectation -isnot [scriptblock]) { throw "missing expectation scriptblock for $($case.name)" }
  $ok = & $expectation $diag
  # some cases also judge what the app left behind once it had exited
  if ($case['after']) {
    $post = & $case['after'] $diag $proc
    if ($post -ne $true) {
      $ok = $false
      $summary = "left something behind after exit"
    }
  }
  $summary = "scale={0} css={1}x{2} mode={3} paused={4} ground={5}" -f `
    $diag.scale, $diag.css.w, $diag.css.h, $diag.mode, $diag.paused, $diag.pos.ground
  if ($diag.drag) {
    $summary += " | drag dx={0} dy={1} moved={2} started={3} landedAt={4}" -f `
      $diag.drag.dx, $diag.drag.dy, $diag.drag.moved, $diag.drag.started, $diag.drag.landedAt
  }
  if ($diag.windowCheck) {
    $summary += " | window {0}x{1} sprite {2}x{3} sizedRight={4}" -f `
      $diag.windowCheck.bounds.width, $diag.windowCheck.bounds.height, `
      $diag.windowCheck.sprite.w, $diag.windowCheck.sprite.h, $diag.windowCheck.sizedRight
  }
  if ($diag.hitCheck) {
    $summary += " | hit centre={0} padding={1} pad={2}" -f `
      $diag.hitCheck.centreProbe.hit, $diag.hitCheck.paddingProbe.hit, $diag.hitCheck.pad
  }
  if ($diag.smooth) {
    $summary += " | smooth path={0}/{1} spanX={2} flipsX={3} flipsY={4} stepMed={5}/{6} stepMax={7}/{8}" -f `
      $diag.smooth.pathX, $diag.smooth.pathY, $diag.smooth.spanX, $diag.smooth.flipsX, `
      $diag.smooth.flipsY, $diag.smooth.medianStepX, $diag.smooth.medianStepY, `
      $diag.smooth.maxStepX, $diag.smooth.maxStepY
  }
  if ($diag.dragPath) {
    $summary += " | dragPath pointer={0} pet={1} back={2} winDelta={3}" -f `
      $diag.dragPath.pointerDelta, $diag.dragPath.petDelta, `
      $diag.dragPath.backSteps, $diag.dragPath.winDelta
  }
  if ($diag.hitGrid) {
    $summary += " | hitGrid hits={0} delta={1},{2} ok={3}" -f `
      $diag.hitGrid.hits, $diag.hitGrid.delta.x, $diag.hitGrid.delta.y, $diag.hitGrid.ok
  }
  if ($diag.gaitCheck) {
    $summary += " | gait rest={0} moving={1} stopped={2}" -f `
      $diag.gaitCheck.resting, $diag.gaitCheck.moving, $diag.gaitCheck.stopped
  }
  if ($diag.travelCheck) {
    $summary += " | travel blinkRides={0} reactionHolds={1} reactionResumes={2} dozesAtStop={3} restDozes={4}" -f `
      $diag.travelCheck.blinkRides, $diag.travelCheck.reactionHolds, $diag.travelCheck.reactionResumes, `
      $diag.travelCheck.dozesAtStop, $diag.travelCheck.restDozes
  }
  if ($diag.menuCheck) {
    $summary += " | menu before={0}/{1} open={2}/{3} closed={4}/{5} afterBlur={6}/{7} keptForeground={8}" -f `
      $diag.menuCheck.before.focusable, $diag.menuCheck.before.focused, $diag.menuCheck.open.focusable, $diag.menuCheck.open.focused, `
      $diag.menuCheck.closed.focusable, $diag.menuCheck.closed.focused, $diag.menuCheck.afterBlur.focusable, $diag.menuCheck.afterBlur.focused, $diag.menuCheck.keptForeground
  }
  if ($diag.domTarget) {
    $summary += " | dom hit={0} bubbled={1} pointerEvents={2}" -f `
      $diag.domTarget.hitIsCanvas, $diag.domTarget.bubbled, $diag.domTarget.pointerEvents
  }
  if ($diag.dragProbe) {
    $summary += " | dragPointer first={0} second={1} stuckAfterRelease={2} clean={3} petted={4} facing={5}/{6}/{7} winDrift={8} settle={9}ms" -f `
      $diag.dragProbe.gotToFirstMove, $diag.dragProbe.gotToSecondMove, `
      $diag.dragProbe.stuckAfterRelease, $diag.dragProbe.releasedCleanly, $diag.dragProbe.pettedAfter, `
      $diag.dragProbe.facingFar, $diag.dragProbe.facingMid, $diag.dragProbe.facingThird, `
      $diag.dragProbe.dragWindowDrift, $diag.dragProbe.dragWindowSettleMs
  }
  if ($diag.roamCheck) {
    $summary += " | roam slices={0}/{1} upper={2} offFloor={3} maxStepY={4} used={5}..{6} leftGroundBy={7}" -f `
      $diag.roamCheck.slicesVisited, $diag.roamCheck.slicesAvailable, `
      $diag.roamCheck.upperHalfVisited, $diag.roamCheck.offFloorSamples, `
      $diag.roamCheck.maxStepY, $diag.roamCheck.usedTop, $diag.roamCheck.usedBottom, `
      $diag.roamCheck.leftGroundBy
  }
  if ($diag.speedCheck) {
    $summary += " | speed preset={0} peak={1}px/s" -f `
      $diag.speedCheck.preset, $diag.speedCheck.peakSpeed
  }
  if ($diag.carryCheck) {
    $summary += " | carry idle={0} held={1}(persistent {2}) released={3}" -f `
      $diag.carryCheck.idle.active, $diag.carryCheck.held.override, `
      $diag.carryCheck.held.persistent, $diag.carryCheck.released.override
  }
  if ($diag.gestureCheck) {
    $summary += " | single={0} double={1} drag={2} pausedTray={3} pauseEndedDrag={4}" -f `
      ($diag.gestureCheck.single -join ','), ($diag.gestureCheck.double -join ','), `
      ($diag.gestureCheck.drag -join ','), $diag.gestureCheck.pausedTray.Count, `
      $diag.gestureCheck.pauseEndedDrag
  }
  if ($diag.displayCheck) {
    $summary += " | displays={0} fixed={1} auto={2} clamped={3}" -f `
      $diag.displayCheck.displays.Count, $diag.displayCheck.fixedInside, `
      $diag.displayCheck.autoPreserved, $diag.displayCheck.clamped
  }
  if ($diag.pixelCheck) {
    $summary += " | pixels={0}x{1} dpr={2} alpha={3} extra={4}" -f `
      $diag.pixelCheck.nativeWidth, $diag.pixelCheck.nativeHeight, $diag.pixelCheck.dpr, `
      ($diag.pixelCheck.alphaValues -join ','), $diag.pixelCheck.unexpectedColors.Count
  }
  if ($diag.staleCheck) {
    $summary += " | windowSync samples={0} maxDriftX={1} maxDriftY={2} (limit {3})" -f `
      $diag.staleCheck.samples, $diag.staleCheck.maxDriftX, `
      $diag.staleCheck.maxDriftY, $diag.staleCheck.limit
  }
  if ($diag.coatCheck) {
    $summary += " | coats audits={0} built={1} hotSwitch={2}ms drift={3} maskDiff={4} shapeDiff={5}" -f `
      $diag.coatCheck.audits, $diag.coatCheck.framesBuilt, $diag.coatCheck.hotSwitchMs, `
      $diag.coatCheck.positionDrift, $diag.coatCheck.maskMismatches, $diag.coatCheck.shapeMismatches
  }
  if ($diag.fullscreenCheck) {
    $summary += " | fullscreen hide={0} loopStopped={1} sleepy={2} manualWins={3} helper={4} cadence={5} stopped={6}" -f `
      $diag.fullscreenCheck.hidesForFullscreen, $diag.fullscreenCheck.loopStopped, `
      $diag.fullscreenCheck.restoreNotSleepy, $diag.fullscreenCheck.manualWins, `
      $diag.fullscreenCheck.helperAnswered, $diag.fullscreenCheck.helperCadence, $diag.fullscreenCheck.helperStoppedOnLock
  }
  if ($diag.companionCheck) {
    $summary += " | companion start={0} wake={1} break={2} autoNext={3} sit={4} water={5} waits={6} skips={7} lock={8}" -f `
      $diag.companionCheck.catSettlesDown, $diag.companionCheck.wokeToStretch, $diag.companionCheck.breakEndsSoftly, `
      $diag.companionCheck.autoNext, $diag.companionCheck.sitReminder, $diag.companionCheck.waterReminder, `
      $diag.companionCheck.reminderWaits, $diag.companionCheck.reminderSkipped, $diag.companionCheck.lockStopsClock
  }
  if ($diag.settingsCheck -and $diag.settingsCheck.page) {
    $summary += " | settings tabs={0} cards={1} switch={2} session={3} layout={4}" -f `
      ($diag.settingsCheck.tabs -join ','), $diag.settingsCheck.page.coatOrder.Count, `
      $diag.settingsCheck.features.coatSwitch, $diag.settingsCheck.features.sessionFromPage, `
      $diag.settingsCheck.layoutClean
  }
  Save-CaseResult -CaseName $case.name -Passed ([bool]$ok) -SummaryText $summary -LogPath $log -Diag $diag
  if ($ok) { Write-Host ("PASS  {0,-18} {1}" -f $case.name, $summary) }
  else {
    Write-Host ("FAIL  {0,-18} {1}" -f $case.name, $summary)
    # CI otherwise keeps only this short verdict and discards the detailed boot
    # probe with the runner. Print the failed case's own log for diagnosis; PASS
    # output stays compact and no user configuration is involved.
    if (Test-Path -LiteralPath $log) {
      Write-Host "--- $($case.name) detailed log ---"
      Get-Content -LiteralPath $log -Encoding UTF8 | ForEach-Object { Write-Host $_ }
      Write-Host "--- end $($case.name) log ---"
    }
    $failures++
  }
}

Remove-Item Env:PET_USER_DATA_DIR -ErrorAction SilentlyContinue
Write-Host ''
if ($failures -gt 0) { Write-Host "$failures case(s) failed."; exit 1 }
Write-Host "All $($cases.Count) cases passed."
exit 0
