/**
 * CalicoPet main process.
 *
 * Architecture note (important for future changes):
 * the pet lives in a SMALL window that is just big enough for the sprite plus a
 * few pixels of padding, and that window follows the pet around the work area.
 * Input is therefore completely ordinary: a click on the cat is a click on the
 * window, with no click-through state to toggle.
 *
 * This replaced a full-screen transparent overlay. That overlay needed
 * `setIgnoreMouseEvents` to be flipped continuously, and on Windows
 * `setIgnoreMouseEvents(true, { forward: true })` left the window permanently
 * click-through, so real clicks never reached the pet. A pet-sized window has no
 * such failure mode.
 */

import {
  BrowserWindow,
  Menu,
  MenuItemConstructorOptions,
  Tray,
  app,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Point,
  type Rectangle,
} from 'electron';
import { appendFileSync, existsSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { ConfigStore, COAT_LABELS, PET_COATS, PET_NAME_MAX_LENGTH, type PetConfig, type PetScale } from './config';
import {
  CompanionScheduler,
  formatCountdown,
  type CompanionEnvironment,
  type CompanionEvent,
  type CompanionSettings,
} from './companion-core';
import { decidePresence, reasonHidesWindow, type ForegroundReport, type PresenceReason } from './fullscreen-policy';
import { FullscreenWatch, windowsPowerShellPath } from './fullscreen-watch';
import type {
  CompanionAction,
  CompanionSnapshot,
  FrameInfo,
  SettingsState,
} from '../shared/ipc';
import type { ProbeContext, SmokeDiag } from './test-probe';

const APP_DIR = app.getAppPath();
const IS_PACKED = app.isPackaged;
const RENDERER_HTML = join(APP_DIR, 'dist', 'renderer', 'renderer', 'index.html');
const SETTINGS_HTML = join(APP_DIR, 'dist', 'renderer', 'settings', 'index.html');
const BUBBLE_HTML = join(APP_DIR, 'dist', 'renderer', 'bubble', 'index.html');
/**
 * The full-screen detector's helper script. It has to be a real file for
 * PowerShell to run, so it sits next to the other scripts while developing and
 * is shipped unpacked (package.json "extraResources") when packaged. There the
 * destination has to be spelled out as the whole file path: a single file whose
 * "to" is a bare folder is written as a file of that name instead, and the
 * switch would silently stay off. The full-screen case of the behaviour matrix,
 * run against the packaged exe, starts the real helper and so notices.
 */
const FULLSCREEN_PROBE_SCRIPT = IS_PACKED
  ? join(process.resourcesPath, 'probes', 'fullscreen-probe.ps1')
  : join(APP_DIR, 'scripts', 'fullscreen-probe.ps1');

// Keep the userData directory identical between `electron .` and the packaged
// exe, otherwise dev runs and installed runs would keep separate configs (and
// leave a stray %APPDATA%\desktop-pet behind).
app.setName('CalicoPet');

// Chromium's --user-data-dir does not override app.getPath('userData') after a
// custom app name is set, so the regression scripts need an explicit override.
// This is test-only: normal launches never set the variable and keep using
// %APPDATA%\CalicoPet.
const TEST_USER_DATA_DIR = process.env.PET_USER_DATA_DIR;
if (TEST_USER_DATA_DIR) app.setPath('userData', TEST_USER_DATA_DIR);

/** native sprite dimensions -- must match assets/sprites/pet.json */
const SPRITE_NATIVE = { w: 76, h: 68 };
/** transparent margin around the sprite, inside the window */
const WINDOW_PAD = 6;

/** PET_SMOKE_MS=4000 boots the app, reports, then quits -- used by scripts/smoke.ps1 */
const SMOKE_MS = Number(process.env.PET_SMOKE_MS ?? 0) || 0;

/** PET_TEST_CONFIG='{"paused":true,"scale":4}' forces a config for a smoke run */
const TEST_CONFIG: Partial<PetConfig> = (() => {
  const raw = process.env.PET_TEST_CONFIG;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Partial<PetConfig>;
  } catch (err) {
    console.error('[main] PET_TEST_CONFIG is not valid JSON:', err);
    return {};
  }
})();

/** PET_TEST_PROBE=<name> runs a named interaction check after boot */
const TEST_PROBE = process.env.PET_TEST_PROBE ?? '';

/** PET_LOG=<file> overrides the default per-user log used by packaged builds. */
const LOG_FILE = process.env.PET_LOG ?? '';
let runtimeLogFile = LOG_FILE;

function resolveRuntimeLogFile(): string {
  if (runtimeLogFile) return runtimeLogFile;
  try {
    // app.getPath('userData') is not reliable before app.whenReady on every
    // Electron/Windows combination, so resolve the default lazily on first use.
    runtimeLogFile = join(app.getPath('userData'), 'pet.log');
  } catch {
    // Logging must never prevent startup; a later write can retry.
  }
  return runtimeLogFile;
}

/** the log size is probed only after this much has been written since the last probe */
const LOG_PROBE_BYTES = 64 * 1024;
let logSinceProbe = LOG_PROBE_BYTES;

function formatLogArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack ?? arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return inspect(arg, { depth: 3, breakLength: Infinity });
  }
}

const writeLog = (level: string, args: unknown[]) => {
  const file = resolveRuntimeLogFile();
  if (!file) return;
  try {
    const line = `${new Date().toISOString()} [${level}] ${args.map(formatLogArg).join(' ')}\n`;
    // Keep the diagnostic log bounded; losing old log history is preferable to
    // filling the user's disk over long idle periods. The size is only probed
    // once a meaningful amount has been written since the last probe, instead
    // of two synchronous stat calls for every single line.
    logSinceProbe += line.length;
    if (logSinceProbe > LOG_PROBE_BYTES) {
      logSinceProbe = 0;
      if (existsSync(file) && statSync(file).size > 1_000_000) truncateSync(file, 0);
    }
    appendFileSync(file, line, 'utf8');
  } catch {
    /* logging must never break the app */
  }
};

for (const level of ['log', 'warn', 'error'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    writeLog(level, args);
    original(...args);
  };
}

const store = new ConfigStore();

let win: BrowserWindow | null = null;
let settingsWin: BrowserWindow | null = null;
let bubbleWin: BrowserWindow | null = null;
let bubbleLoaded = false;
let bubbleHideTimer: NodeJS.Timeout | null = null;
let bubblePending: { name: string; text: string; kind: string; period: string } | null = null;
let lastBubblePlacement: { placement: 'above' | 'below'; tailX: number } | null = null;
let tray: Tray | null = null;
const TRAY_TOOLTIP = '桌宠猫咪 · 左键摸头 / 右键菜单';
/** an error worth showing in the tray until it is cleared again */
let trayNotice: string | null = null;
let lastTrayTooltip = TRAY_TOOLTIP;
let windowOrigin = { x: 0, y: 0 };
let latestShape: Rectangle[] = [];
let shapeVersion = 0;
const shapeStats = { updates: 0, errors: 0, rectangles: 0 };
let rendererRecoveryAttempts = 0;
let lastRendererRecoveryAt = 0;
let rendererBootFailures = 0;
let lastRendererBootFailureAt = 0;
let smokeStarted = false;
let quitting = false;
/** display used when config.displayId is null (automatic mode) */
let autoDisplayId: number | null = null;

// A stray exception must not make the pet vanish without a trace. Log it, mark
// the tray so the user can tell something is wrong, and carry on: the pet's
// jobs (window, tray, config) all re-read their state on every call. Only a
// storm -- this many within a minute -- ends the app, since that state is not
// recoverable and would otherwise spin silently.
const MAX_UNCAUGHT_PER_MINUTE = 6;
const uncaught = { windowStart: 0, count: 0, quietTimer: null as NodeJS.Timeout | null };
/** the tray does not exist yet during boot and is gone during shutdown */
const setTrayNotice = (text: string | null): void => {
  trayNotice = text;
  refreshTrayTooltip();
};
process.on('uncaughtException', (err) => {
  const now = Date.now();
  if (now - uncaught.windowStart > 60_000) {
    uncaught.windowStart = now;
    uncaught.count = 0;
  }
  uncaught.count++;
  if (uncaught.count >= MAX_UNCAUGHT_PER_MINUTE) {
    writeLog('fatal', [`${uncaught.count} uncaught exceptions within a minute; giving up`, err]);
    app.exit(1);
    return;
  }
  writeLog('uncaught', [err]);
  setTrayNotice('CalicoPet 发生错误，详情见用户目录中的 pet.log');
  if (uncaught.quietTimer) clearTimeout(uncaught.quietTimer);
  uncaught.quietTimer = setTimeout(() => {
    uncaught.quietTimer = null;
    setTrayNotice(null);
  }, 60_000);
});
process.on('unhandledRejection', (reason) => {
  writeLog('fatal', [reason]);
});

// ---------------------------------------------------------------------------
// geometry
// ---------------------------------------------------------------------------

/**
 * The display list only changes with the system events handled in
 * handleDisplayChange(). The window is repositioned up to 60 times a second
 * while the cat travels, and each of those calls used to re-query it; now it is
 * read once and re-read after a display event.
 */
let displayCache: { list: Electron.Display[]; primary: Electron.Display } | null = null;

function displays(): { list: Electron.Display[]; primary: Electron.Display } {
  if (!displayCache) {
    displayCache = { list: screen.getAllDisplays(), primary: screen.getPrimaryDisplay() };
  }
  return displayCache;
}

function activeDisplay(): Electron.Display {
  const cfg = store.all();
  const { list, primary } = displays();
  let display: Electron.Display | undefined;
  if (cfg.displayId != null) {
    display = list.find((d) => d.id === cfg.displayId);
  } else {
    if (autoDisplayId != null) display = list.find((d) => d.id === autoDisplayId);
    if (!display && cfg.x != null && cfg.y != null) {
      display = screen.getDisplayNearestPoint({ x: cfg.x, y: cfg.y });
    }
    if (!display && win) display = screen.getDisplayMatching(win.getContentBounds());
  }
  // A removed display (or one stale saved id) must never leave the pet off-screen.
  display ??= primary;
  autoDisplayId = display.id;
  return display;
}

function activeArea(): Rectangle {
  return activeDisplay().workArea;
}

function clampAnchorToArea(anchorX: number, anchorY: number, area: Rectangle, scale: PetScale): Point {
  const s = spriteSize(scale);
  return {
    x: Math.min(Math.max(anchorX, area.x + s.w / 2), area.x + area.width - s.w / 2),
    y: Math.min(Math.max(anchorY, area.y + s.h), area.y + area.height),
  };
}

/** automatic mode follows the cursor only for follow/drag, never for idle roam */
function setAutoDisplayFromPoint(point: Point): void {
  if (store.all().displayId != null) return;
  const display = screen.getDisplayNearestPoint(point);
  if (display.id === autoDisplayId) return;
  autoDisplayId = display.id;
  win?.webContents.send('pet:frame', frameInfo());
}

function spriteSize(scale: PetScale): { w: number; h: number } {
  return { w: SPRITE_NATIVE.w * scale, h: SPRITE_NATIVE.h * scale };
}

function windowSize(scale: PetScale): { w: number; h: number } {
  const s = spriteSize(scale);
  return { w: s.w + WINDOW_PAD * 2, h: s.h + WINDOW_PAD * 2 };
}

/** default resting place: bottom-right of the work area, a little inset */
function homeAnchor(area: Rectangle, scale: PetScale): { x: number; y: number } {
  const s = spriteSize(scale);
  return {
    x: area.x + area.width - s.w * 0.72,
    y: area.y + area.height,
  };
}

/**
 * Place the window so the pet anchor lands at (anchorX, anchorY) in work-area
 * coordinates.
 *
 * Uses setPosition rather than setBounds: this runs every frame while the pet
 * walks or is dragged. Windows can retain an invisible, DPI-dependent outer
 * frame even for a frameless transparent window, so all coordinates in the
 * renderer contract are CONTENT bounds rather than outer-window bounds.
 *
 * Every report carries a sequence number. The renderer draws against the newest
 * target immediately and ignores older native echoes; this keeps the sprite at a
 * stable local anchor instead of letting an old echo pull it sideways for one
 * frame (the visible "ghost"/twitch during fast roam and drag).
 */
function moveWindowToAnchor(anchorX: number, anchorY: number, seq = 0): void {
  if (!win) return;
  moveStats.requested++;
  const scale = store.all().scale;
  const s = spriteSize(scale);
  const { w, h } = windowSize(scale);
  const anchor = clampAnchorToArea(anchorX, anchorY, activeArea(), scale);
  const x = Math.round(anchor.x - WINDOW_PAD - s.w / 2);
  const y = Math.round(anchor.y - WINDOW_PAD - s.h);
  if (x !== windowOrigin.x || y !== windowOrigin.y) {
    // Windows adds a DPI-dependent invisible frame even to some frameless
    // windows. setPosition() addresses that outer frame; the renderer draws in
    // CONTENT coordinates. Address the content rectangle directly so 150%/175%
    // scaling cannot introduce a few pixels of relative sprite/window motion.
    win.setContentBounds({ x, y, width: w, height: h });
    moveStats.sent++;
  } else {
    moveStats.deduped++;
  }
  const actual = win.getContentBounds();
  windowOrigin = { x: actual.x, y: actual.y };
  // The sequence lets the renderer discard an echo for an older pet position.
  moveStats.last = { x: actual.x, y: actual.y };
  win.webContents.send('pet:windowMoved', {
    x: actual.x,
    y: actual.y,
    width: actual.width,
    height: actual.height,
    seq,
  });
  positionBubble();
}

function currentWindowRect(): Rectangle {
  const { w, h } = windowSize(store.all().scale);
  return { x: windowOrigin.x, y: windowOrigin.y, width: w, height: h };
}

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

function createWindow(): void {
  const cfg = store.all();
  const area = activeArea();
  const s = spriteSize(cfg.scale);
  const { w, h } = windowSize(cfg.scale);

  const anchor = cfg.x != null && cfg.y != null
    ? { x: cfg.x, y: cfg.y }
    : homeAnchor(area, cfg.scale);

  const x = Math.round(anchor.x - WINDOW_PAD - s.w / 2);
  const y = Math.round(anchor.y - WINDOW_PAD - s.h);
  windowOrigin = { x, y };

  win = new BrowserWindow({
    x,
    y,
    width: w,
    height: h,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    // Not activatable on purpose: a left click on the cat used to make this
    // window the foreground window, silently taking keyboard focus away from
    // whatever the user was typing in. Mouse input is delivered all the same;
    // only the context menu lends the window activatability (popupMenu).
    focusable: false,
    show: false,
    alwaysOnTop: cfg.alwaysOnTop,
    acceptFirstMouse: true,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setContentSize(w, h);
  win.setContentBounds({ x, y, width: w, height: h });
  windowOrigin = { x: win.getContentBounds().x, y: win.getContentBounds().y };
  win.setAlwaysOnTop(cfg.alwaysOnTop, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  // no input gymnastics needed any more: the window IS the cat
  win.setIgnoreMouseEvents(false);

  // A pet that must not be on screen right now stays hidden until that changes.
  win.once('ready-to-show', () => {
    if (!reasonHidesWindow(presenceReason)) win?.showInactive();
  });
  // Alt+F4 while the cat happens to be the active window, or any other stray
  // close, must not take the pet down. Quitting goes through app.quit() (the
  // tray and context menus), which sets `quitting` in before-quit first.
  win.on('close', (event) => {
    if (!quitting) event.preventDefault();
  });
  win.on('closed', () => {
    win = null;
    foregroundUntilBlur = null;
  });

  win.on('moved', () => {
    if (win) {
      const b = win.getContentBounds();
      windowOrigin = { x: b.x, y: b.y };
    }
  });

  if (!existsSync(RENDERER_HTML)) {
    console.error('[main] renderer bundle missing at', RENDERER_HTML);
  }

  // The pet is a local, offline surface. It never opens child windows or
  // navigates away, so deny both instead of relying on the CSP alone.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win?.webContents.getURL()) {
      console.error('[main] blocked renderer navigation:', url);
      event.preventDefault();
    }
  });
  win.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (isMainFrame) console.error(`[main] renderer load failed (${code} ${description}): ${url}`);
  });
  win.webContents.on('did-finish-load', () => {
    refreshPowerSaving();
    if (!activityActive) win?.webContents.send('pet:activity', false);
    // the window exists now: start (or restart) the cursor feed for follow mode.
    // Calling this only from applyConfig was not enough -- that runs before the
    // window is created, so the feed never started and follow fell back to
    // stale window-local pointer events.
    syncCursorPolling();
    if (SMOKE_MS > 0 && !smokeStarted) {
      smokeStarted = true;
      startSmokeRun();
    }
  });
  void win.loadFile(RENDERER_HTML).catch((err) => {
    console.error('[main] failed to load renderer:', err);
  });

  if (process.env.PET_DEVTOOLS === '1') {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[main] renderer gone:', details.reason);
    // whatever it was holding has been put down, and it will not say so itself
    if (petHeld) {
      petHeld = false;
      companion.setEnvironment(companionEnvironment());
    }
    if (quitting || details.reason === 'clean-exit') return;
    if (SMOKE_MS > 0 && TEST_PROBE !== 'recovery') return;
    const now = Date.now();
    if (now - lastRendererRecoveryAt > 60000) rendererRecoveryAttempts = 0;
    if (rendererRecoveryAttempts >= 2) {
      console.error('[main] renderer recovery paused after repeated failures');
      return;
    }
    rendererRecoveryAttempts++;
    lastRendererRecoveryAt = now;
    const delay = rendererRecoveryAttempts * 750;
    console.warn(`[main] recovering renderer in ${delay}ms (attempt ${rendererRecoveryAttempts})`);
    setTimeout(() => {
      if (!quitting && win && !win.isDestroyed()) win.webContents.reload();
    }, delay);
  });

  win.webContents.on('unresponsive', () => console.warn('[main] renderer became unresponsive'));
  win.webContents.on('responsive', () => console.log('[main] renderer responsive again'));

  // surface renderer console output in the main log; a packaged build has no
  // devtools, so this is the only way to see renderer errors
  win.webContents.on('console-message', (...args: unknown[]) => {
    const a = args as [unknown, unknown, unknown?, unknown?, unknown?];
    let level: number | string = 0;
    let message = '';
    let source = '';
    let line = 0;
    if (typeof a[1] === 'object' && a[1] !== null) {
      const d = a[1] as { level?: number | string; message?: string; sourceId?: string; lineNumber?: number };
      level = d.level ?? 0;
      message = d.message ?? '';
      source = d.sourceId ?? '';
      line = d.lineNumber ?? 0;
    } else {
      level = (a[1] as number) ?? 0;
      message = String(a[2] ?? '');
      line = Number(a[3] ?? 0);
      source = String(a[4] ?? '');
    }
    const isError = level === 3 || level === 'error' || level === 2 || level === 'warning';
    console[isError ? 'error' : 'log'](`[renderer] ${message} (${source}:${line})`);
  });
}

// ---------------------------------------------------------------------------
// speech bubble: a separate click-through window, never part of the pet's shape
// ---------------------------------------------------------------------------

const BUBBLE_SIZE = { width: 340, height: 104 };
const NATURAL_ACTION_KEYS = ['stretch', 'groom', 'scratch', 'lieDown', 'roll', 'greet', 'wakeUp'];

function positionBubble(): void {
  if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible()) return;
  const area = activeArea();
  const rect = currentWindowRect();
  const x = Math.max(area.x, Math.min(
    Math.round(rect.x + rect.width / 2 - BUBBLE_SIZE.width / 2),
    area.x + area.width - BUBBLE_SIZE.width,
  ));
  const above = rect.y - BUBBLE_SIZE.height - 7;
  const below = rect.y + rect.height + 7;
  const placement = above >= area.y ? 'above' : 'below';
  const y = placement === 'above' ? above : Math.min(below, area.y + area.height - BUBBLE_SIZE.height);
  bubbleWin.setContentBounds({ x, y: Math.max(area.y, y), ...BUBBLE_SIZE });
  const tailX = Math.max(24, Math.min(BUBBLE_SIZE.width - 24,
    Math.round(rect.x + rect.width / 2 - x)));
  if (
    bubbleLoaded &&
    (!lastBubblePlacement ||
      lastBubblePlacement.placement !== placement ||
      lastBubblePlacement.tailX !== tailX)
  ) {
    lastBubblePlacement = { placement, tailX };
    bubbleWin.webContents.send('bubble:placement', lastBubblePlacement);
  }
}

function ensureBubbleWindow(): BrowserWindow {
  if (bubbleWin && !bubbleWin.isDestroyed()) return bubbleWin;
  const created = new BrowserWindow({
    width: BUBBLE_SIZE.width,
    height: BUBBLE_SIZE.height,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    show: false,
    alwaysOnTop: store.all().alwaysOnTop,
    webPreferences: {
      preload: join(__dirname, 'bubble-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  bubbleWin = created;
  bubbleLoaded = false;
  lastBubblePlacement = null;
  created.setIgnoreMouseEvents(true);
  created.setAlwaysOnTop(store.all().alwaysOnTop, 'screen-saver');
  created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  created.on('closed', () => {
    if (bubbleWin === created) bubbleWin = null;
    bubbleLoaded = false;
    bubblePending = null;
    lastBubblePlacement = null;
  });
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  created.webContents.on('will-navigate', (event, url) => {
    if (url !== created.webContents.getURL()) event.preventDefault();
  });
  created.webContents.on('did-finish-load', () => {
    bubbleLoaded = true;
    lastBubblePlacement = null;
    if (bubblePending) created.webContents.send('bubble:show', bubblePending);
    // Re-send placement after the listener exists; showInactive() can precede
    // the first did-finish-load when the bubble window is created lazily.
    positionBubble();
  });
  void created.loadFile(BUBBLE_HTML).catch((err) => {
    console.error('[bubble] failed to load:', err);
  });
  return created;
}

function hideBubble(): void {
  if (bubbleHideTimer) {
    clearTimeout(bubbleHideTimer);
    bubbleHideTimer = null;
  }
  bubblePending = null;
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
}

function showPetBubble(payload: { name?: unknown; text?: unknown; kind?: unknown; period?: unknown }): void {
  if (!store.all().bubblesEnabled || !activityActive) return;
  const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 80) : '';
  if (!text) return;
  const clean = {
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 12) : store.all().petName,
    text,
    kind: typeof payload.kind === 'string' ? payload.kind.slice(0, 16) : 'random',
    period: typeof payload.period === 'string' ? payload.period.slice(0, 16) : '',
  };
  const created = ensureBubbleWindow();
  bubblePending = clean;
  if (bubbleLoaded) created.webContents.send('bubble:show', clean);
  if (!created.isVisible()) created.showInactive();
  positionBubble();
  if (bubbleHideTimer) clearTimeout(bubbleHideTimer);
  bubbleHideTimer = setTimeout(hideBubble, 4600);
}

// ---------------------------------------------------------------------------
// settings centre
// ---------------------------------------------------------------------------

function settingsState(): SettingsState {
  const current = displays();
  return {
    config: store.all(),
    version: app.getVersion(),
    hidden: manuallyHidden,
    autoHidden: presenceReason === 'fullscreen',
    fullscreenWatch: fullscreenWatch?.polling === true,
    displays: current.list.map((display) => ({
      id: display.id,
      width: display.workArea.width,
      height: display.workArea.height,
      primary: display.id === current.primary.id,
    })),
  };
}

function settingsOpen(): boolean {
  return !!settingsWin && !settingsWin.isDestroyed();
}

function sendSettingsState(): void {
  if (settingsOpen()) {
    settingsWin?.webContents.send('settings:state', settingsState());
  }
}

/** the timers alone, pushed without re-rendering the whole settings page */
function sendCompanionState(): void {
  if (settingsOpen()) settingsWin?.webContents.send('settings:companion', companion.snapshot());
}

function openSettingsWindow(): BrowserWindow {
  // An automated run is started from a background shell while somebody may be
  // typing in another program. Its settings window is driven through script,
  // never through the keyboard or mouse, so it is shown without being activated
  // and lets real clicks through to whatever is underneath. A window opened by
  // the user behaves as any other: it comes to the front and takes the keyboard.
  const automated = isTestMode();
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (automated) settingsWin.showInactive();
    else {
      settingsWin.show();
      settingsWin.focus();
    }
    sendSettingsState();
    syncCompanionTicker();
    return settingsWin;
  }
  const themeBg = store.all().settingsTheme === 'pixel' ? '#f5efe2' : '#f7f4ef';
  const created = new BrowserWindow({
    width: 880,
    height: 660,
    minWidth: 680,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: themeBg,
    title: 'CalicoPet 设置中心',
    icon: trayImage(),
    webPreferences: {
      preload: join(__dirname, 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  settingsWin = created;
  created.once('ready-to-show', () => {
    if (automated) created.showInactive();
    else created.show();
  });
  if (automated) created.setIgnoreMouseEvents(true);
  created.on('closed', () => {
    if (settingsWin === created) settingsWin = null;
    // nothing is displayed on the page any more: the once-a-second push can rest
    syncCompanionTicker();
  });
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  created.webContents.on('will-navigate', (event, url) => {
    if (url !== created.webContents.getURL()) event.preventDefault();
  });
  created.webContents.on('did-finish-load', () => sendSettingsState());
  syncCompanionTicker();
  void created.loadFile(SETTINGS_HTML).catch((err) => {
    console.error('[settings] failed to load:', err);
  });
  return created;
}

/** shown to the renderer on boot and whenever the frame changes */
function frameInfo(): FrameInfo {
  const area = activeArea();
  return {
    config: store.all(),
    windowRect: currentWindowRect(),
    workArea: area,
    pad: WINDOW_PAD,
    version: app.getVersion(),
    activityActive,
    powerSaving,
    focusActive: companion ? companion.snapshot().pomodoro.phase === 'focus' && !companion.snapshot().pomodoro.paused : false,
    /** test hooks are installed only for automated runs, never in normal use */
    testMode: isTestMode(),
    forceGreet: process.env.PET_NATURAL_STARTUP === '1',
    fastIdle: process.env.PET_NATURAL_AUTO_WAKE === '1',
  };
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

function patch(part: Partial<PetConfig>): PetConfig {
  const previous = store.all();
  const next = store.patch(part);
  applyConfig(previous, next, part);
  return next;
}

function applyConfig(previous: PetConfig, cfg: PetConfig, part: Partial<PetConfig>): void {
  // Persisting the pet's position happens after every drag. It must not resize
  // the native window, rebuild the tray menu, or bounce a config copy through
  // IPC: those are UI changes, not position changes.
  const keys = Object.keys(part);
  const positionOnly = keys.length > 0 && keys.every((key) => key === 'x' || key === 'y' || key === 'facing');
  if (positionOnly) return;

  if (previous.autostart !== cfg.autostart) applyAutostart(cfg.autostart);

  if (win) {
    if (previous.alwaysOnTop !== cfg.alwaysOnTop) {
      win.setAlwaysOnTop(cfg.alwaysOnTop, 'screen-saver');
      bubbleWin?.setAlwaysOnTop(cfg.alwaysOnTop, 'screen-saver');
    }
    if (previous.scale !== cfg.scale) {
      const { w, h } = windowSize(cfg.scale);
      const b = win.getContentBounds();
      const oldSize = spriteSize(previous.scale);
      const anchor = clampAnchorToArea(
        b.x + WINDOW_PAD + oldSize.w / 2,
        b.y + WINDOW_PAD + oldSize.h,
        activeArea(),
        cfg.scale,
      );
      // Resize around the pet's current world anchor instead of its old
      // top-left corner, so a scale change does not visibly shift or clip it.
      win.setContentBounds({
        x: Math.round(anchor.x - WINDOW_PAD - spriteSize(cfg.scale).w / 2),
        y: Math.round(anchor.y - WINDOW_PAD - spriteSize(cfg.scale).h),
        width: w,
        height: h,
      });
      const actual = win.getContentBounds();
      windowOrigin = { x: actual.x, y: actual.y };
      // The old native region must not clip the resized frame while the renderer
      // builds its new mask. The next pet:setShape message replaces this rectangle.
      win.setShape([{ x: 0, y: 0, width: w, height: h }]);
      latestShape = [];
    }
    win.webContents.send('config:changed', { ...cfg });
    if (previous.displayId !== cfg.displayId && cfg.displayId != null) {
      const home = homeAnchor(activeArea(), cfg.scale);
      moveWindowToAnchor(home.x, home.y);
      win.webContents.send('pet:recenter', frameInfo());
    }
  }
  if (!cfg.bubblesEnabled || cfg.paused) hideBubble();
  if (!cfg.autoHideFullscreen) {
    // the switch went off: whatever the detector last saw no longer hides the pet
    fullscreenCovering = false;
    fullscreenWatch?.forget();
  }
  if (companionSettingsChanged(previous, cfg)) companion.applySettings(companionSettingsOf(cfg));
  if (previous.settingsTheme !== cfg.settingsTheme && settingsOpen()) {
    settingsWin?.setBackgroundColor(cfg.settingsTheme === 'pixel' ? '#f5efe2' : '#f7f4ef');
  }
  refreshTrayMenu();
  sendSettingsState();
  // pausing, turning bubbles off or flipping the auto-hide switch each change
  // whether the pet is on screen and whether a reminder may be shown
  syncActivity();
  // Idempotent, and only relevant when mode or paused changed; keeping the call
  // unconditional here avoids duplicating the eligibility rules in two places.
  syncCursorPolling();
  refreshPowerSaving();
}

// ---------------------------------------------------------------------------
// Presence
//
// One place decides whether the pet is on screen and animating. The rules are
// pure and unit-tested (fullscreen-policy.ts); this section feeds them the
// current flags and acts on the answer. Hiding here is a runtime state: it
// never touches the persisted pause setting, and "hidden by the user" is a
// separate runtime flag from "hidden by a full-screen app", so ending the
// full-screen app never brings back a cat the user hid on purpose.
// ---------------------------------------------------------------------------

let manuallyHidden = false;
let screenLocked = false;
let systemSuspended = false;
let activityActive = true;
let powerSaving = false;
/** why the pet is (or was last) off screen */
let presenceReason: PresenceReason = 'visible';
/** a full-screen app covers the display the pet lives on */
let fullscreenCovering = false;
/** the renderer reported that the pointer is carrying the cat */
let petHeld = false;
let fullscreenWatch: FullscreenWatch | null = null;
/** the last few detector answers, for the probe and the log */
const fullscreenSamples: ForegroundReport[] = [];
/** every detector answer since boot, including the ones the ring buffer dropped */
let fullscreenSampleCount = 0;

function companionSettingsOf(cfg: PetConfig): CompanionSettings {
  return {
    pomodoroFocusMinutes: cfg.pomodoroFocusMinutes,
    pomodoroBreakMinutes: cfg.pomodoroBreakMinutes,
    pomodoroAutoNext: cfg.pomodoroAutoNext,
    breakReminderEnabled: cfg.breakReminderEnabled,
    breakReminderMinutes: cfg.breakReminderMinutes,
  };
}

function companionSettingsChanged(previous: PetConfig, next: PetConfig): boolean {
  return previous.pomodoroFocusMinutes !== next.pomodoroFocusMinutes ||
    previous.pomodoroBreakMinutes !== next.pomodoroBreakMinutes ||
    previous.pomodoroAutoNext !== next.pomodoroAutoNext ||
    previous.breakReminderEnabled !== next.breakReminderEnabled ||
    previous.breakReminderMinutes !== next.breakReminderMinutes;
}

function companionEnvironment(): CompanionEnvironment {
  const cfg = store.all();
  return {
    screenLocked,
    systemSuspended,
    manuallyHidden,
    autoHidden: presenceReason === 'fullscreen',
    paused: cfg.paused,
    bubblesEnabled: cfg.bubblesEnabled,
    held: petHeld,
  };
}

function syncActivity(): void {
  const decision = decidePresence({
    manuallyHidden,
    screenLocked,
    systemSuspended,
    autoHideEnabled: store.all().autoHideFullscreen,
    fullscreenCovering,
  });
  syncFullscreenWatch(decision.polling);
  // a hidden cat cannot be mid-drag; the renderer's "put down" may never arrive
  if (!decision.visible && petHeld) petHeld = false;
  if (decision.reason !== presenceReason) {
    const wasHidden = reasonHidesWindow(presenceReason);
    presenceReason = decision.reason;
    if (win && !win.isDestroyed() && reasonHidesWindow(decision.reason) !== wasHidden) {
      if (wasHidden) win.showInactive();
      else win.hide();
    }
    activityActive = decision.visible;
    if (!activityActive) hideBubble();
    if (win && !win.isDestroyed()) win.webContents.send('pet:activity', activityActive);
    syncCursorPolling();
    refreshTrayMenu();
    refreshTrayTooltip();
    sendSettingsState();
  }
  // Last, and in every case: the reminder rules read the flags set above, and a
  // reminder this releases (one that waited for the cat to come back) must find
  // the cat back already, or it would be handed over and dropped in one step.
  companion.setEnvironment(companionEnvironment());
}

/**
 * The detector only runs while it can matter. Automated runs boot dozens of
 * isolated instances; only the probe that exercises the detector starts a
 * helper, so no matrix case leaves one behind.
 */
function syncFullscreenWatch(shouldPoll: boolean): void {
  if (!shouldPoll) {
    fullscreenWatch?.stop();
    return;
  }
  if (!fullscreenWatch) {
    if (SMOKE_MS > 0 && TEST_PROBE !== 'fullscreen') return;
    fullscreenWatch = createFullscreenWatch();
  }
  fullscreenWatch.start();
}

function createFullscreenWatch(): FullscreenWatch {
  return new FullscreenWatch({
    petWindow: () => win,
    appPid: process.pid,
    probeScript: FULLSCREEN_PROBE_SCRIPT,
    powershellPath: windowsPowerShellPath(),
    onSample: (report) => {
      fullscreenSamples.push(report);
      fullscreenSampleCount++;
      if (fullscreenSamples.length > 6) fullscreenSamples.shift();
    },
    onChange: (covering) => {
      console.log(`[fullscreen] ${covering ? 'a full-screen app is covering the pet display' : 'the pet display is free again'}`);
      fullscreenCovering = covering;
      syncActivity();
    },
    log: (message) => console.log(`[fullscreen] ${message}`),
  });
}

function togglePetVisibility(): void {
  manuallyHidden = !manuallyHidden;
  syncActivity();
}

// ---------------------------------------------------------------------------
// Companion timers: the pomodoro and the sedentary / water reminders
//
// The rules live in companion-core.ts and are unit-tested on a fake clock;
// this section wires them to the tray, the settings page and the pet. The main
// process owns the timers so that they survive a renderer reload and can drive
// the tray; the renderer owns the performance (which animation, which line).
// ---------------------------------------------------------------------------

let companion: CompanionScheduler<NodeJS.Timeout>;
let companionTicker: NodeJS.Timeout | null = null;
/** what the tray menu's status line last said, so it is rebuilt once a minute */
let lastMenuTimerLabel = '';

const companionHost = {
  now: () => Date.now(),
  setTimer: (callback: () => void, ms: number): NodeJS.Timeout => setTimeout(callback, ms),
  clearTimer: (timer: NodeJS.Timeout): void => clearTimeout(timer),
};

function companionAction(action: CompanionAction): CompanionSnapshot {
  if (action === 'start') companion.start();
  else if (action === 'pause') companion.pause();
  else if (action === 'resume') companion.resume();
  else companion.reset();
  return companion.snapshot();
}

function onCompanionEvent(event: CompanionEvent): void {
  if (event.type === 'cue') {
    console.log(`[companion] cue ${event.cue}`);
    // A cue is only handed over once the cat can be seen. The renderer still
    // checks that it is not mid-drag, and queues what it cannot play at once.
    if (win && !win.isDestroyed() && activityActive) win.webContents.send('pet:cue', event.cue);
    return;
  }
  console.log(`[companion] pomodoro ${event.phase}${event.paused ? ' (paused)' : ''}`);
  if (win && !win.isDestroyed()) {
    win.webContents.send('pet:companion', { phase: event.phase, paused: event.paused });
  }
  refreshTrayMenu();
  refreshTrayTooltip();
  sendCompanionState();
  syncCompanionTicker();
}

/** "专注中 18:42" or "已暂停 · 休息中 03:05"; empty with no session */
function pomodoroLabel(): string {
  const state = companion.snapshot().pomodoro;
  if (state.phase === 'idle') return '';
  const phase = state.phase === 'focus' ? '专注中' : '休息中';
  return state.paused ? `已暂停 · ${phase} ${formatCountdown(state.remainingMs)}` : `${phase} ${formatCountdown(state.remainingMs)}`;
}

/** the tray tooltip: the base hint, plus whatever is worth knowing right now */
function refreshTrayTooltip(): void {
  if (quitting || !tray || tray.isDestroyed()) return;
  const parts: string[] = [];
  if (trayNotice) {
    parts.push(trayNotice);
  } else {
    if (presenceReason === 'fullscreen') parts.push('全屏应用运行中 · 桌宠已自动隐藏');
    const timer = pomodoroLabel();
    if (timer) parts.push(`番茄钟：${timer}`);
    parts.push('左键摸头 / 右键菜单');
  }
  lastTrayTooltip = `桌宠猫咪 · ${parts.join(' · ')}`;
  try {
    tray.setToolTip(lastTrayTooltip);
  } catch {
    /* it went away between the check and the call; a tooltip is not worth another exception */
  }
}

/** once a second while a session runs, and while the settings page is open */
function syncCompanionTicker(): void {
  const needed = !quitting && (companion?.snapshot().pomodoro.phase !== 'idle' || settingsOpen());
  if (needed && companionTicker === null) {
    companionTicker = setInterval(companionTick, 1000);
  } else if (!needed && companionTicker !== null) {
    clearInterval(companionTicker);
    companionTicker = null;
  }
}

function companionTick(): void {
  // the deadline timer normally crosses a boundary; this is the safety net for
  // a timer that a time jump or a suspended machine left behind
  companion.evaluate();
  refreshTrayTooltip();
  if (settingsOpen()) sendCompanionState();
  // the tray menu is a snapshot, so it only needs rebuilding when its line changes
  const state = companion.snapshot().pomodoro;
  const label = `${state.phase}|${state.paused}|${Math.ceil(state.remainingMs / 60_000)}`;
  if (label !== lastMenuTimerLabel) {
    lastMenuTimerLabel = label;
    refreshTrayMenu();
  }
}

// ---------------------------------------------------------------------------
// Global cursor feed
//
// "Follow the mouse" cannot be driven by window-local pointer events: they only
// arrive while the cursor is inside the pet's small window, so tracking worked
// only in the region the window happened to cover. The main process can read the
// cursor for the WHOLE screen, so it pushes the position down instead. This is
// the architectural fix for "it only follows the cursor in some places".
// ---------------------------------------------------------------------------

let cursorTimer: NodeJS.Timeout | null = null;
let lastCursorSent = { x: NaN, y: NaN };
/** diagnostics: how many cursor samples were read and actually delivered */
const cursorStats = { polls: 0, sent: 0, skipped: 0 };
/** diagnostics: window moves requested vs. echoed to the renderer */
const moveStats = { requested: 0, sent: 0, deduped: 0, last: { x: 0, y: 0 } };

function pushCursor(): void {
  cursorStats.polls++;
  if (!win || win.isDestroyed()) {
    cursorStats.skipped++;
    return;
  }
  const p = screen.getCursorScreenPoint();
  setAutoDisplayFromPoint(p);
  if (p.x === lastCursorSent.x && p.y === lastCursorSent.y) {
    cursorStats.skipped++;
    return;
  }
  lastCursorSent = p;
  cursorStats.sent++;
  win.webContents.send('pet:cursor', p);
}

/** follow needs a live cursor; other modes get it from the window's own events */
function syncCursorPolling(): void {
  const cfg = store.all();
  const needs = cfg.mode === 'follow' && !cfg.paused && activityActive;
  if (needs && !cursorTimer) {
    cursorTimer = setInterval(pushCursor, 40);
    pushCursor();
  } else if (!needs && cursorTimer) {
    clearInterval(cursorTimer);
    cursorTimer = null;
    lastCursorSent = { x: NaN, y: NaN };
  }
}

function refreshTrayMenu(): void {
  tray?.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

function applyPowerSaving(enabled: boolean): void {
  if (enabled === powerSaving) return;
  powerSaving = enabled;
  if (win && !win.isDestroyed()) win.webContents.send('pet:powerSaving', enabled);
}

function refreshPowerSaving(): void {
  applyPowerSaving(store.all().batterySaver && powerMonitor.isOnBatteryPower());
}

function togglePaused(): void {
  patch({ paused: !store.all().paused });
}

let simulatedAutostart: boolean | null = null;

function loginItemOptions(enabled: boolean): { openAtLogin: boolean; path: string; args: string[] } {
  // A portable build runs from a temp folder that the launcher deletes the
  // moment the app exits, so registering process.execPath would write a Run
  // entry pointing at a path that no longer exists -- autostart would then
  // silently do nothing on the next boot. The portable launcher exports the
  // real .exe location in PORTABLE_EXECUTABLE_FILE; prefer it when present.
  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
  const usePortableLauncher = Boolean(portableExe && existsSync(portableExe));
  return {
    openAtLogin: enabled,
    path: usePortableLauncher ? (portableExe as string) : process.execPath,
    args: usePortableLauncher || IS_PACKED ? [] : [APP_DIR],
  };
}

function applyAutostart(enabled: boolean): void {
  if (SMOKE_MS > 0) {
    // Never change the developer's real Windows Run entry during a smoke run.
    simulatedAutostart = process.env.PET_TEST_AUTOSTART_FAILURE === '1' ? !enabled : enabled;
    return;
  }
  try {
    app.setLoginItemSettings(loginItemOptions(enabled));
  } catch (err) {
    console.error('[main] autostart failed:', err);
  }
}

function autostartMatches(enabled: boolean): boolean {
  if (SMOKE_MS > 0) return simulatedAutostart === enabled;
  try {
    const options = loginItemOptions(enabled);
    return app.getLoginItemSettings({ path: options.path, args: options.args }).openAtLogin === enabled;
  } catch (err) {
    console.error('[main] autostart readback failed:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// tray + context menu
// ---------------------------------------------------------------------------

function trayImage(): Electron.NativeImage {
  const file = IS_PACKED
    ? join(process.resourcesPath, 'app.asar', 'assets', 'tray.png')
    : join(APP_DIR, 'assets', 'tray.png');
  const img = nativeImage.createFromPath(existsSync(file) ? file : join(APP_DIR, 'assets', 'tray.png'));
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

function buildMenuTemplate(): MenuItemConstructorOptions[] {
  const cfg = store.all();
  const pomodoro = companion.snapshot().pomodoro;
  const timerStatus = pomodoro.phase === 'idle'
    ? '番茄钟：未开始'
    : `番茄钟：${pomodoroLabel()}`;
  const timerControl: MenuItemConstructorOptions = pomodoro.phase === 'idle'
    ? { label: '开始专注', click: () => companionAction('start') }
    : pomodoro.paused
      ? { label: '继续计时', click: () => companionAction('resume') }
      : { label: '暂停计时', click: () => companionAction('pause') };
  return [
    { label: cfg.paused ? '继续动作' : '暂停动作', click: () => togglePaused() },
    { label: manuallyHidden ? '显示桌宠' : '隐藏桌宠', click: () => togglePetVisibility() },
    // say so, because "隐藏桌宠" above reads as if the user had hidden it
    ...(presenceReason === 'fullscreen'
      ? [{ label: '全屏应用运行中 · 已自动隐藏', enabled: false } as MenuItemConstructorOptions]
      : []),
    { type: 'separator' },
    {
      label: '猫咪花色',
      submenu: PET_COATS.map((coat) => ({
        label: COAT_LABELS[coat],
        type: 'radio' as const,
        checked: cfg.coat === coat,
        click: () => {
          if (store.all().coat !== coat) patch({ coat });
        },
      })),
    },
    {
      label: '番茄钟',
      submenu: [
        { label: timerStatus, enabled: false },
        timerControl,
        { label: '重置', enabled: pomodoro.phase !== 'idle', click: () => companionAction('reset') },
      ],
    },
    { type: 'separator' },
    { label: '设置中心…', click: () => openSettingsWindow() },
    { type: 'separator' },
    { label: `CalicoPet v${app.getVersion()}`, enabled: false },
    { label: '退出', click: () => app.quit() },
  ];
}

/** Re-clamp both native window and renderer after DPI/display topology changes. */
function handleDisplayChange(): void {
  // whatever was cached about the displays is stale from this moment on
  displayCache = null;
  if (!win) return;
  const cfg = store.all();
  const area = activeArea();
  const bounds = win.getContentBounds();
  const s = spriteSize(cfg.scale);
  const anchor = clampAnchorToArea(
    bounds.x + WINDOW_PAD + s.w / 2,
    bounds.y + WINDOW_PAD + s.h,
    area,
    cfg.scale,
  );
  moveWindowToAnchor(anchor.x, anchor.y);
  win.webContents.send('pet:frame', frameInfo());
  sendSettingsState();
}

function createTray(): void {
  tray = new Tray(trayImage());
  tray.setToolTip(TRAY_TOOLTIP);
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
  tray.on('click', () => {
    if (manuallyHidden) togglePetVisibility();
    else win?.webContents.send('pet:pat');
  });
}

/**
 * The window that was activated for its context menu and has not lost the
 * foreground yet (see popupMenu).
 */
let foregroundUntilBlur: BrowserWindow | null = null;

/**
 * The context menu, opened by a right-click on the cat.
 *
 * The pet window is deliberately not activatable (see createWindow), so that
 * petting or dragging the cat never pulls keyboard focus out of the user's
 * work. A popup menu is the one thing that needs an activated owner: on a
 * non-activatable window it still opens, but a click outside no longer closes
 * it, and merely dropping the style is not enough (both measured with real
 * mouse input). Asking for a menu is an explicit request, so the window is
 * activated for as long as the menu is open.
 *
 * Dropping activatability afterwards is deliberately deferred: taking it from
 * the window that currently has the foreground makes Windows hand the
 * foreground to whichever window comes next in Z order (measured: the
 * desktop), so keystrokes meant for the user's work would land on an
 * arbitrary window. As in any other app, the window keeps the foreground
 * until the user clicks or switches elsewhere, and becomes non-activatable
 * at that moment. A click outside the menu takes that route on its own.
 */
function popupMenu(): Menu | null {
  const target = win;
  if (!target || target.isDestroyed()) return null;
  target.setFocusable(true);
  target.focus();
  const menu = Menu.buildFromTemplate(buildMenuTemplate());
  menu.popup({
    window: target,
    callback: () => releaseForeground(target),
  });
  return menu;
}

function releaseForeground(target: BrowserWindow): void {
  if (win !== target || target.isDestroyed()) return;
  if (!target.isFocused()) {
    target.setFocusable(false);
    return;
  }
  if (foregroundUntilBlur === target) return;
  foregroundUntilBlur = target;
  target.once('blur', () => {
    foregroundUntilBlur = null;
    if (!target.isDestroyed()) target.setFocusable(false);
  });
}

// ---------------------------------------------------------------------------
// ipc
// ---------------------------------------------------------------------------

function isTestMode(): boolean {
  return SMOKE_MS > 0 || TEST_PROBE.length > 0;
}

function isWindowSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
  target: BrowserWindow | null,
): boolean {
  return !!target && !target.isDestroyed() && event.sender === target.webContents;
}

function registerIpc(): void {
  /** the renderer tells us where the pet's feet are (work-area coordinates) */
  ipcMain.on('pet:pos', (e, pos: { x: number; y: number; seq?: number; displayPoint?: Point }) => {
    if (!isWindowSender(e, win) || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    if (pos.displayPoint && Number.isFinite(pos.displayPoint.x) && Number.isFinite(pos.displayPoint.y)) {
      setAutoDisplayFromPoint(pos.displayPoint);
    }
    moveWindowToAnchor(pos.x, pos.y, Number.isFinite(pos.seq) ? pos.seq : 0);
  });

  /** Position persistence is deliberately separate from general config writes. */
  ipcMain.on('pet:position', (e, pos: { x?: unknown; y?: unknown; facing?: unknown }) => {
    if (!isWindowSender(e, win) || !pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    const part: Partial<PetConfig> = { x: pos.x, y: pos.y };
    if (pos.facing === 1 || pos.facing === -1) part.facing = pos.facing;
    patch(part);
  });

  ipcMain.on('pet:flush-position', (e, pos: { x?: unknown; y?: unknown; facing?: unknown }) => {
    e.returnValue = false;
    if (!isWindowSender(e, win) || !pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    const part: Partial<PetConfig> = { x: pos.x, y: pos.y };
    if (pos.facing === 1 || pos.facing === -1) part.facing = pos.facing;
    patch(part);
    e.returnValue = store.saveNow().ok;
  });

  ipcMain.on('pet:reportError', (e, message: unknown) => {
    if (!isWindowSender(e, win)) return;
    console.error('[renderer] startup failure:', String(message).slice(0, 2000));
    if (isTestMode() || quitting) return;
    const now = Date.now();
    if (now - lastRendererBootFailureAt > 60_000) rendererBootFailures = 0;
    if (rendererBootFailures >= 2) {
      setTrayNotice('CalicoPet 启动失败，请查看用户目录中的 pet.log');
      return;
    }
    rendererBootFailures++;
    lastRendererBootFailureAt = now;
    setTimeout(() => {
      if (!quitting && win && !win.isDestroyed()) win.webContents.reload();
    }, rendererBootFailures * 500);
  });

  // Native hit region: outside these rectangles Windows delivers input to the
  // window behind the pet. Rectangles arrive in content-local DIP coordinates.
  ipcMain.on('pet:setShape', (e, rects: Rectangle[]) => {
    if (!isWindowSender(e, win) || !win || win.isDestroyed() || !Array.isArray(rects) || rects.length > 3000) return;
    const bounds = win.getContentBounds();
    const clean: Rectangle[] = [];
    for (const r of rects) {
      if (![r.x, r.y, r.width, r.height].every(Number.isFinite)) continue;
      const x0 = Math.max(0, Math.floor(r.x));
      const y0 = Math.max(0, Math.floor(r.y));
      const x1 = Math.min(bounds.width, Math.ceil(r.x + r.width));
      const y1 = Math.min(bounds.height, Math.ceil(r.y + r.height));
      if (x1 > x0 && y1 > y0) clean.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    }
    if (clean.length === 0) return;
    try {
      win.setShape(clean);
      latestShape = clean;
      shapeVersion++;
      shapeStats.updates++;
      shapeStats.rectangles = clean.length;
    } catch (err) {
      shapeStats.errors++;
      console.error('[main] native window shape failed:', err);
      win.setShape([{ x: 0, y: 0, width: bounds.width, height: bounds.height }]);
    }
  });

  /** the renderer reports its sprite size so the window can be sized to match */
  ipcMain.handle('app:ready-bundle', (e) => {
    if (!isWindowSender(e, win)) throw new Error('Unauthorized IPC sender');
    return frameInfo();
  });

  /** Generic config mutation is test-only; production persists position via pet:position. */
  ipcMain.handle('config:patch', (e, part: Partial<PetConfig>) => {
    if (!isWindowSender(e, win) || !isTestMode()) throw new Error('Config patch is only available in test mode');
    return patch(part);
  });

  ipcMain.handle('settings:get-state', (e) => {
    if (!isWindowSender(e, settingsWin)) throw new Error('Unauthorized IPC sender');
    return settingsState();
  });
  ipcMain.handle('settings:update', (e, part: Partial<PetConfig>) => {
    if (!isWindowSender(e, settingsWin)) throw new Error('Unauthorized IPC sender');
    // The name is the one free-text field. An empty one is refused instead of
    // being silently swapped for the previous name while the page reports
    // success, and an over-long one is cut to what is really stored. Either
    // way the page is re-rendered from the saved configuration.
    if (Object.prototype.hasOwnProperty.call(part, 'petName')) {
      const name = typeof part.petName === 'string' ? part.petName.trim() : '';
      if (!name) {
        sendSettingsState();
        throw new Error('名字不能为空');
      }
      part = { ...part, petName: name.slice(0, PET_NAME_MAX_LENGTH) };
    }
    const next = patch(part);
    const saved = store.saveNow();
    if (!saved.ok) throw new Error(`配置已应用，但保存失败：${saved.error ?? '未知错误'}`);
    if (Object.prototype.hasOwnProperty.call(part, 'autostart') && !autostartMatches(next.autostart)) {
      throw new Error('配置已保存，但系统开机自启未生效，请检查 Windows 启动项权限');
    }
    return next;
  });
  ipcMain.on('settings:close', (e) => {
    if (isWindowSender(e, settingsWin)) settingsWin?.close();
  });
  ipcMain.on('settings:toggle-hidden', (e) => {
    if (isWindowSender(e, settingsWin)) togglePetVisibility();
  });
  ipcMain.handle('settings:get-companion', (e) => {
    if (!isWindowSender(e, settingsWin)) throw new Error('Unauthorized IPC sender');
    return companion.snapshot();
  });
  ipcMain.handle('settings:companion', (e, action: CompanionAction) => {
    if (!isWindowSender(e, settingsWin)) throw new Error('Unauthorized IPC sender');
    if (action !== 'start' && action !== 'pause' && action !== 'resume' && action !== 'reset') {
      throw new Error('未知的番茄钟操作');
    }
    return companionAction(action);
  });
  ipcMain.handle('settings:open-repository', async (e) => {
    if (!isWindowSender(e, settingsWin)) throw new Error('Unauthorized IPC sender');
    await shell.openExternal('https://github.com/CiQian233/desktop-pet');
  });
  ipcMain.handle('settings:preview-natural', (e, key: string) => {
    if (!isWindowSender(e, settingsWin)) throw new Error('Unauthorized IPC sender');
    if (!NATURAL_ACTION_KEYS.includes(key)) throw new Error('未知自然动作');
    const target = win;
    if (!target || target.isDestroyed()) throw new Error('桌宠尚未就绪');
    if (manuallyHidden) togglePetVisibility();
    if (store.all().paused) patch({ paused: false });
    target.webContents.send('pet:previewNatural', key);
  });

  ipcMain.on('app:openMenu', (e) => {
    if (isWindowSender(e, win)) popupMenu();
  });

  // A press on the cat brings its window to the front, as a click on any other
  // window does. This one cannot do that on its own, because it is never
  // activated by a click (see createWindow), so the Z order is changed
  // explicitly, without activating anything.
  ipcMain.on('pet:raise', (e) => {
    if (isWindowSender(e, win)) win?.moveTop();
  });

  ipcMain.on('pet:bubble', (e, payload: { name?: unknown; text?: unknown; kind?: unknown; period?: unknown }) => {
    if (isWindowSender(e, win)) showPetBubble(payload);
  });

  /** the pointer picked the cat up or put it down: a reminder waits for that */
  ipcMain.on('pet:held', (e, held: unknown) => {
    if (!isWindowSender(e, win)) return;
    petHeld = held === true;
    companion.setEnvironment(companionEnvironment());
  });

  ipcMain.on('app:quit', (e) => {
    if (isWindowSender(e, win)) app.quit();
  });

  /**
   * The window's REAL screen bounds, answered synchronously.
   *
   * Only the automated probes use this, to measure how far the renderer's idea of
   * the window is from the real one at a single instant. An async round trip would
   * let the window move in between, and comparing samples from different moments
   * measures the pet's travel rather than the lag.
   */
  ipcMain.on('pet:realBounds', (e) => {
    e.returnValue = isWindowSender(e, win) && isTestMode() ? win?.getContentBounds() ?? null : null;
  });

  // window resized under us (scale change completed) -> tell the renderer
  ipcMain.on('pet:requestFrame', (e) => {
    if (isWindowSender(e, win)) win?.webContents.send('pet:frame', frameInfo());
  });
}

// ---------------------------------------------------------------------------
// smoke-run probe (automated verification; see scripts/)
// ---------------------------------------------------------------------------

function createProbeContext(): ProbeContext {
  return {
    getWin: () => win,
    store,
    activeArea,
    spriteSize,
    moveWindowToAnchor,
    currentWindowRect,
    openSettingsWindow,
    openContextMenu: popupMenu,
    ensureBubbleWindow,
    patch,
    togglePetVisibility,
    applyPowerSaving,
    refreshPowerSaving,
    hideBubble,
    autostartMatches,
    applyAutostart,
    handleDisplayChange,
    clampAnchorToArea,
    isManuallyHidden: () => manuallyHidden,
    isCursorPolling: () => cursorTimer !== null,
    setScreenLocked: (value) => {
      screenLocked = value;
      syncActivity();
    },
    getRendererRecoveryAttempts: () => rendererRecoveryAttempts,
    getShapeSnapshot: () => ({
      version: shapeVersion,
      rects: latestShape.map((r) => ({ ...r })),
      stats: { ...shapeStats },
    }),
    getMoveStats: () => ({ ...moveStats, last: { ...moveStats.last } }),
    getCursorStats: () => ({ ...cursorStats }),
    spriteNative: SPRITE_NATIVE,
    windowPad: WINDOW_PAD,
    naturalActionKeys: NATURAL_ACTION_KEYS,
    testProbe: TEST_PROBE,
    logFile: LOG_FILE,
    // v1.1: the companion timers and the full-screen auto-hide
    companion: {
      snapshot: () => companion.snapshot(),
      action: companionAction,
      advance: (ms) => companion.advance(ms),
      pendingCue: () => companion.pendingCue,
    },
    fullscreen: {
      simulate: (hit) => fullscreenWatch?.simulate(hit),
      unsimulate: () => fullscreenWatch?.unsimulate(),
      covering: () => fullscreenCovering,
      polling: () => fullscreenWatch?.polling === true,
      helperPid: () => fullscreenWatch?.helperPid ?? null,
      lastHelperPid: () => fullscreenWatch?.lastHelper ?? null,
      helperAlive: () => fullscreenWatch?.helperAlive() ?? false,
      whenHelperGone: () => (fullscreenWatch ? fullscreenWatch.whenHelperGone() : Promise.resolve()),
      samples: () => fullscreenSamples.map((sample) => ({ ...sample })),
      sampleCount: () => fullscreenSampleCount,
    },
    presence: {
      reason: () => presenceReason,
      activityActive: () => activityActive,
      refresh: syncActivity,
      trayTooltip: () => lastTrayTooltip,
    },
    menuTemplate: buildMenuTemplate,
  };
}

function startSmokeRun(): void {
  const deadline = Date.now() + SMOKE_MS;
  let probeDone = false;
  const poll = () => {
    win?.webContents
      .executeJavaScript('window.__petDiag ?? null')
      .then(async (diag: SmokeDiag | null) => {
        if (diag && diag.ready) {
          if (TEST_PROBE && !probeDone) {
            probeDone = true;
            try {
              const { runProbe } = await import('./test-probe');
              const outcome = await runProbe(diag, createProbeContext());
              console.log('[smoke] renderer ready:', JSON.stringify({ ...diag, ...outcome }));
            } catch (err) {
              console.error('[probe] failed:', err);
              app.exit(4);
              return;
            }
            setTimeout(() => app.quit(), 200);
            return;
          }
          console.log('[smoke] renderer ready:', JSON.stringify(diag));
          console.log('[smoke] window bounds:', JSON.stringify(win?.getContentBounds()));
          setTimeout(() => app.quit(), 300);
        } else if (Date.now() > deadline) {
          console.error('[smoke] renderer never became ready within', SMOKE_MS, 'ms');
          app.exit(2);
        } else {
          setTimeout(poll, 200);
        }
      })
      .catch((err) => {
        console.error('[smoke] probe failed:', err);
        app.exit(3);
      });
  };
  setTimeout(poll, 400);
}


// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

// Every smoke case owns an isolated userData directory. Bypass the production
// singleton for those short-lived probes: hosted runners can serialize process
// teardown unpredictably, and a previous test instance must never suppress the
// next one's boot log. Normal launches retain the single-instance behaviour.
const gotLock = SMOKE_MS > 0 || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) createWindow();
    manuallyHidden = false;
    syncActivity();
    // a second launch must not put the cat over a full-screen app either
    if (!reasonHidesWindow(presenceReason)) win?.showInactive();
    win?.webContents.send('pet:pat');
    refreshTrayMenu();
  });

  app.on('will-quit', () => {
    if (bubbleHideTimer) {
      clearTimeout(bubbleHideTimer);
      bubbleHideTimer = null;
    }
    if (cursorTimer) {
      clearInterval(cursorTimer);
      cursorTimer = null;
    }
    if (companionTicker) {
      clearInterval(companionTicker);
      companionTicker = null;
    }
    companion?.dispose();
    // closing the helper's stdin is what makes it exit; nothing waits for that here
    fullscreenWatch?.stop();
  });

  app.whenReady().then(() => {
    store.load();
    if (SMOKE_MS > 0) {
      // A smoke run must be reproducible and must not leave traces: ignore what
      // is on disk, apply any forced config, and never write anything back.
      store.setReadOnly(true);
      store.reset(TEST_CONFIG);
      console.log('[main] smoke run: config reset to defaults', JSON.stringify(TEST_CONFIG));
    }
    if (!autostartMatches(store.all().autostart)) applyAutostart(store.all().autostart);
    // before the first window and IPC: the reminder rules read the flags these set up
    companion = new CompanionScheduler<NodeJS.Timeout>(
      companionHost,
      companionSettingsOf(store.all()),
      companionEnvironment(),
    );
    companion.setListener(onCompanionEvent);
    registerIpc();
    createWindow();
    createTray();
    refreshPowerSaving();
    // settle the initial state: an app that starts on a locked desktop must not animate
    syncActivity();

    powerMonitor.on('on-battery', refreshPowerSaving);
    powerMonitor.on('on-ac', refreshPowerSaving);
    powerMonitor.on('lock-screen', () => {
      screenLocked = true;
      syncActivity();
    });
    powerMonitor.on('unlock-screen', () => {
      screenLocked = false;
      syncActivity();
    });
    powerMonitor.on('suspend', () => {
      systemSuspended = true;
      syncActivity();
    });
    powerMonitor.on('resume', () => {
      systemSuspended = false;
      syncActivity();
      refreshPowerSaving();
    });

    screen.on('display-metrics-changed', handleDisplayChange);
    screen.on('display-added', handleDisplayChange);
    screen.on('display-removed', handleDisplayChange);
  });

  app.on('before-quit', () => {
    quitting = true;
    store.saveNow();
  });

  app.on('window-all-closed', () => {
    // the pet has no taskbar entry: closing every window means "quit"
    app.quit();
  });
}
