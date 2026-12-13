import { SpriteAtlas } from './core/atlas';
import { Animator } from './core/animator';
import { CoatFrames } from './core/coat-bitmap';
import { buildColorLut, coatPalette, packRgb, remapRgba, CALICO_PALETTE, STRUCTURAL_KEYS, type PaletteKey } from './core/coats';
import { PetController } from './core/controller';
import { chooseDialogue, type DialogueKind, type DialogueLine } from './core/dialogue';
import { IdleScheduler, type IdleHost, type IdleSnapshot } from './core/idle-scheduler';
import type { CompanionCue, FrameInfo, PetConfig } from './config-types';

const META_URL = 'sprites/pet.json';

const canvas = document.getElementById('pet') as HTMLCanvasElement;
// Keep the visible canvas on the same deterministic CPU rasterisation path as
// maskCanvas. GPU nearest-neighbour sampling at fractional DPR can choose a
// different source texel on isolated ear/outline pixels.
const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: true })!;

let cfg: PetConfig;
let atlas: SpriteAtlas;
let anim: Animator;
let pet: PetController;
/**
 * Recoloured frames for the coat in use. The calico never goes through it:
 * its own PNGs are drawn exactly as they are, which is what keeps the default
 * cat pixel-identical to the artwork.
 */
let coatFrames: CoatFrames;
/**
 * Automated runs drive pointer events synthetically. A real cursor resting over
 * the moving window would otherwise inject trusted pointermove events into the
 * middle of a probe and overwrite its scripted path, making the result depend
 * on where the physical mouse happened to be.
 */
let testMode = false;
let fastIdle = false;

/** the pet window's rectangle in screen coordinates, kept up to date by main */
let windowRect = { x: 0, y: 0, width: 0, height: 0 };
let workArea = { x: 0, y: 0, width: 0, height: 0 };
let pad = 6;

let dragging = false;
let dragOffset = { x: 0, y: 0 };
let dragMoved = 0;
/** the pointer that owns the current drag, so capture can be taken/released */
let pointerId: number | null = null;
/** a real pointer press is a click until it moves far enough or becomes a hold */
let pendingPress: { id: number; x: number; y: number; timer: number } | null = null;
let tapTimer: number | null = null;
let lastTapAt = 0;
let lastTapPos = { x: 0, y: 0 };
const LONG_PRESS_MS = 180;
const DOUBLE_TAP_MS = 280;
/** Gesture thresholds in CSS/DIP screen pixels (screenX/Y are already DIPs). */
const DRAG_START_DISTANCE_DIP = 6;
const CLICK_MOVE_THRESHOLD_DIP = 7;
const DOUBLE_TAP_RADIUS_DIP = 10;
/** last time the pointer produced a drag event; a stale value means a lost drag */
let lastDragAt = 0;
/** latest pointer position in SCREEN coordinates (windowRect + client) */
let pointer = { x: 0, y: 0 };
/**
 * Global cursor position pushed by the main process. This is the source of truth
 * for follow mode; `pointer` only updates while the cursor is over the pet.
 */
let cursor = { x: 0, y: 0 };
let lastCursorSeen = 0;
/** true once the main process has delivered at least one real cursor position */
let haveCursor = false;
let lastPointerMove = performance.now();
/** travel speed measured over the last frame, px/s (published in diagnostics) */
let petSpeed = 0;
/** animation override transitions, for diagnosing a stolen held pose */
const animHistory: Array<{ t: number; override: string | null; persistent: boolean; src?: string }> = [];
let lastAnimOverride: string | null = null;
function noteAnimTransition(src?: string): void {
  const key = anim.ch.override;
  if (key === lastAnimOverride) return;
  lastAnimOverride = key;
  // a small ring buffer: enough to see who stole a pose, cheap on every frame
  animHistory.push({ t: Math.round(performance.now()), override: key, persistent: anim.ch.persistent === true, src });
  if (animHistory.length > 32) animHistory.shift();
}
/** how many window-move notifications arrived, and the last one (diagnostics) */
let windowMovedCount = 0;
let lastWindowMoved = { x: 0, y: 0 };
/** monotonically increasing pet-position report, used to reject stale native echoes */
let moveSeq = 0;

/** pixel-accurate sprite coverage, rebuilt when the frame or facing changes */
const MASK_CELL = 4;
let spriteMask: Uint8Array | null = null;
let maskW = 0;
let maskH = 0;
let maskKey = '';
let shapeKey = '';
/** the mask the native window shape was last built from (see syncWindowShape) */
let shapeMask: Uint8Array | null = null;
/** cached alpha masks per (frame.src, facing, scale); cleared when scale changes */
const maskCache = new Map<string, { data: Uint8Array; w: number; h: number }>();

function sameMask(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return a !== null;
  return a !== null && b !== null && a.length === b.length && a.every((cell, index) => cell === b[index]);
}
let shapeRectCount = 0;
let shapeRevision = 0;
/** scratch canvas for mask rasterisation, reused across rebuilds */
const maskCanvas = document.createElement('canvas');
const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true })!;
/** test-only clean reference captured at the same instant as the real draw */
const referenceCanvas = document.createElement('canvas');
/** last devicePixelRatio sized into the visible canvas backing store */
let lastDpr = 0;

/** input counters, published in diagnostics so a drag regression stays visible */
const inputStats = { down: 0, up: 0, move: 0, hit: 0, dragStarts: 0, cancel: 0, mask: false, maskCell: '' };
/** follow-mode trace, populated only when window.__petTrace is set */
const trace: Array<{
  t: number;
  target: number;
  pet: number;
  mode: string;
  y: number;
  hover: number;
  drawY: number;
  targetY: number;
}> = [];

// ---------------------------------------------------------------------------
// diagnostics
// ---------------------------------------------------------------------------

interface PetDiagnostics {
  ready: boolean;
  error: string | null;
  sprites: number;
  anims: string[];
  canvas: { w: number; h: number };
  css: { w: number; h: number };
  scale: number;
  paused: boolean;
  active: boolean;
  powerSaving: boolean;
  motionHz: number;
  loopCount: number;
  activityResets: number;
  mode: string;
  /** instantaneous travel speed, px/s: how fast the cat is actually moving */
  speed: number;
  /** the sequence on screen; `persistent` marks a held pose (drag) */
  anim?: { active: string; override: string | null; persistent: boolean };
  pos: { x: number; y: number; ground: boolean };
  facing: 1 | -1;
  roamSpeed: string;
  hitBox: { x: number; y: number; w: number; h: number } | null;
  windowRect: { x: number; y: number; width: number; height: number };
  /** window-move notifications received from main, for diagnosing input offsets */
  windowMoved?: { count: number; last: { x: number; y: number } };
  input: typeof inputStats;
  trace: Array<{
    t: number;
    target: number;
    pet: number;
    mode: string;
    y: number;
    hover: number;
    drawY: number;
    targetY: number;
  }>;
  diagFrames: number;
  shape: { rectangles: number; revision: number };
  perf: { draws: number; maskBuilds: number; positionReports: number };
  follow: {
    cursor: { x: number; y: number };
    cursorAgeMs: number;
    pointer: { x: number; y: number };
    idleMs: number;
    target: number;
    hover: number;
    drawY: number;
    chasing: boolean;
  };
  /** roam-mode wander state; present so hopping can be debugged from the log */
  wander?: Record<string, unknown>;
  dialogue?: { shown: number; lastKind: string; lastPeriod: string; randomScheduled: boolean; enabled: boolean; randomEnabled: boolean };
  natural?: { played: number; last: string; randomScheduled: boolean; enabled: boolean; frequency: string };
  /** the coat on screen, and how many recoloured frames it has needed */
  coat: { current: string; framesBuilt: number };
  /** the focus session and the cues acted out so far */
  companion: { focus: boolean; played: Record<string, number>; last: string; queued: string[] };
}
/** result of the test-only coat audit: the cat on screen against an independent recolour */
interface CoatAudit {
  coat: string;
  frame: string;
  facing: number;
  scale: number;
  nativeWidth: number;
  nativeHeight: number;
  /** pixels on the real canvas that differ from the independently recoloured frame */
  mismatchedPixels: number;
  stalePixels: number;
  missingPixels: number;
  changedPixels: number;
  /** source pixels the coat recoloured (0 for the calico) */
  recolouredPixels: number;
  alphaValues: number[];
  /** opaque colours on the real canvas that the coat's palette does not contain */
  unexpectedColors: number[];
  /** opaque colours in the source frame */
  sourceColours: number[];
  /** outline pixels of the source that are no longer outline pixels */
  outlineChanged: number;
  /** pupil, highlight, whisker, shadow, nose or ear pixels that changed colour */
  structuralChanged: number;
  /** source fur colours the lookup did not know (they would have stayed calico) */
  unmappedColours: number[];
  /** the current coat is drawn from the untouched source image */
  passthrough: boolean;
  /** recoloured frames built since boot (0 while only the calico has been shown) */
  framesBuilt: number;
  ok: boolean;
}

declare global {
  interface Window {
    __petDiag?: PetDiagnostics;
    __petTest?: {
      beginDrag(x: number, y: number): boolean;
      updateDrag(x: number, y: number): void;
      finishDrag(): void;
      trayPat(): void;
      hitTest(x: number, y: number): boolean;
      info(): unknown;
      /** the artwork currently on screen, for pixel-level probes (e.g. facing) */
      currentFrame(): HTMLImageElement;
      /** the current frame in the current coat, compared with an independently recoloured copy */
  pixelAudit(): {
    stalePixels: number;
    missingPixels: number;
    changedPixels: number;
    mismatchedPixels: number;
    expectedDataUrl: string;
  };
      /** config bridge, so a probe can freeze the animation while measuring */
      patch(part: Record<string, unknown>): Promise<unknown>;
      /** compare the real backing store with the current frame in the current coat */
      coatAudit(): CoatAudit;
      /** the focus session and the cues acted out so far */
      companionState(): { focus: boolean; played: Record<string, number>; last: string; queued: string[] };
      /** this work area's home corner (bottom-right), in work-area coordinates */
      home(): { x: number; y: number };
      /** raw animation channel, for diagnosing held/transient poses */
      animState(): unknown;
      say(kind: DialogueKind, hour?: number): DialogueLine | null;
      dialogueSample(kind: DialogueKind, hour: number): DialogueLine;
      playNatural(key: string): boolean;
      naturalState(): { played: number; last: string; randomScheduled: boolean; enabled: boolean; frequency: string };
      ageIdle(ms: number): void;
    };
  }
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function boot(): Promise<void> {
  atlas = await SpriteAtlas.load(META_URL);
  anim = new Animator(atlas);

  const frame = await window.pet.ready();
  cfg = frame.config;
  activityActive = frame.activityActive;
  powerSaving = frame.powerSaving;
  testMode = frame.testMode;
  fastIdle = frame.fastIdle === true;
  applyFrame(frame);

  // The controller works in WORK-AREA (world) coordinates: that is the frame the
  // window itself is positioned in, so the pet's position and the window's
  // position live in the same space. Only drawing and hit testing convert to
  // window-local coordinates (world - windowRect).
  pet = new PetController(atlas, anim, { ...workArea }, cfg.scale, cfg.mode, cfg.roamSpeed);
  coatFrames = new CoatFrames(atlas.width, atlas.height);
  // NOTE: pet.restore() clamps against the controller's area, which is the work
  // area in the SAME (world) space as cfg.x / cfg.y -- so pass them through
  // unscaled. Mixing in window-local coordinates here caused the pet to be
  // placed far outside the window.
  const want = cfg.x != null && cfg.y != null ? { x: cfg.x, y: cfg.y } : defaultHome();
  pet.restore(want.x, want.y, cfg.facing);

  applyScale();
  layoutCanvas();
  wireIpc();
  wireInput();
  window.addEventListener('beforeunload', () => {
    if (!pet) return;
    window.pet.flushPosition({
      x: Math.round(pet.visualX),
      y: Math.round(pet.visualY),
      facing: pet.facing,
    });
  });
  // Introspection hooks stay out of normal builds. Smoke/behaviour runs opt in
  // through main's `testMode`, so packaged users never get a global API that can
  // drive drags or mutate config from the page.
  if (frame.testMode) installTestHook();
  idle = new IdleScheduler(idleHost, { testMode, fastIdle });
  idle.start(cfg);
  idle.setRunning(!cfg.paused && activityActive);
  if (frame.focusActive) setFocus(true);
  if (!testMode || frame.forceGreet) {
    if (atlas.anims.has('greet')) playNatural('greet');
    if (!testMode) window.setTimeout(() => showDialogue('startup'), 1400);
  }
  reportPosition(true);

  // Produce the first pixels and diagnostics synchronously. On an occluded or
  // hosted Windows desktop the initial zero-delay timer can be dropped; with an
  // initially paused config there would be no later tick to recover readiness.
  loop(performance.now());

  console.log(
    `[pet] 就绪：${atlas.anims.size} 组动画，原生 ${atlas.width}x${atlas.height}，` +
      `倍率 ${pet.scale}× (${pet.spriteW}x${pet.spriteH})，模式 ${pet.mode}，` +
      `窗口 ${windowRect.width}x${windowRect.height} @ ${windowRect.x},${windowRect.y}`,
  );
}

function defaultHome(): { x: number; y: number } {
  // default resting place: bottom-right, a little inset. Uses the SCALED sprite
  // width -- using the native one put the pet at the wrong place at every scale.
  const spriteW = atlas.width * cfg.scale;
  return {
    x: workArea.x + workArea.width - spriteW * 0.72,
    y: workArea.y + workArea.height,
  };
}

function applyFrame(frame: FrameInfo): void {
  windowRect = frame.windowRect;
  workArea = frame.workArea;
  pad = frame.pad;
  // the pet's position is in work-area coordinates and does NOT change when the
  // window moves -- the window is the thing that follows the pet, not vice versa
  if (pet) {
    pet.setArea({ ...workArea });
    syncCanvasDpr();
  }
}

/** the sprite's bottom-centre in window-local coordinates (what drawing needs) */
function localAnchor(): { x: number; y: number } {
  // pet.y is the grounded foot position; follow mode lifts the sprite with
  // `hover`, and everything visual must use the lifted position
  return { x: pet.visualX - windowRect.x, y: pet.visualY - windowRect.y };
}

/**
 * Where the sprite's bottom-centre sits in SCREEN coordinates. This is the point
 * the pointer must hit and the point the window is positioned around.
 */
function visualAnchor(): { x: number; y: number } {
  return { x: pet.visualX, y: pet.visualY };
}

/** the sprite sits bottom-centre inside the window, offset by the transparent pad */
function layoutCanvas(): void {
  // The canvas covers the WHOLE window, including its transparent pad. Drawing
  // applies the pad once, and the coordinate conversions subtract that same
  // pad. Previously the canvas was sprite-sized and shifted by `pad` in CSS,
  // while draw() also translated by `pad`: the sprite was offset twice and its
  // right/bottom edge was clipped by the smaller canvas.
  const dpr = window.devicePixelRatio || 1;
  lastDpr = dpr;
  const cssW = pet.spriteW + pad * 2;
  const cssH = pet.spriteH + pad * 2;
  canvas.width = Math.max(1, Math.round(cssW * dpr));
  canvas.height = Math.max(1, Math.round(cssH * dpr));
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  canvas.style.left = '0';
  canvas.style.top = '0';
  ctx.imageSmoothingEnabled = false;
}

/** Resize the backing store when moving across monitors with different DPI scaling. */
function syncCanvasDpr(): boolean {
  const dpr = window.devicePixelRatio || 1;
  if (dpr === lastDpr) return false;
  layoutCanvas();
  lastDrawKey = '';
  return true;
}

function applyScale(): void {
  layoutCanvas();
}

// ---------------------------------------------------------------------------
// idle life: blink now and then, doze off when nothing happens for a while.
//
// The rules live in core/idle-scheduler and are unit-tested on a fake clock;
// this section only wires them to the animator, the bubble and the frame loop.
// ---------------------------------------------------------------------------

const dialogueStats = { shown: 0, lastKind: '', lastPeriod: '' };
const naturalStats = { played: 0, last: '' };

/** what the cat is doing right now, in the terms the scheduler understands */
const idleSnapshot = (): IdleSnapshot => ({
  paused: cfg.paused,
  active: activityActive,
  dragging,
  moving: pet.isMoving,
  base: anim.ch.base,
  transient: anim.isTransient,
  held: anim.isHeld,
});

const idleHost: IdleHost<number> = {
  state: idleSnapshot,
  now: () => performance.now(),
  random: () => Math.random(),
  setTimer: (callback, ms) => window.setTimeout(callback, ms),
  clearTimer: (timer) => window.clearTimeout(timer),
  hasAnim: (key) => atlas.anims.has(key),
  blink: () => {
    anim.playTransient('blink');
    wakeLoop();
  },
  chatter: () => showDialogue(Math.random() < 0.5 ? 'time' : 'random'),
  natural: () => {
    const choices = NATURAL_RANDOM_KEYS.filter((key) => atlas.anims.has(key));
    if (choices.length > 0) playNatural(choices[Math.floor(Math.random() * choices.length)]);
  },
  wake: () => playNatural('wakeUp'),
};

/** created in boot(), once the test-mode switches are known */
let idle: IdleScheduler<number>;

function showDialogue(kind: DialogueKind, hour?: number): DialogueLine | null {
  if (!cfg.bubblesEnabled || cfg.paused || !activityActive) return null;
  const date = hour == null ? new Date() : new Date(2026, 0, 1, hour);
  const line = chooseDialogue(cfg, kind, date);
  window.pet.showBubble({ name: cfg.petName, text: line.text, kind: line.kind, period: line.period });
  dialogueStats.shown++;
  dialogueStats.lastKind = line.kind;
  dialogueStats.lastPeriod = line.period;
  return line;
}

const NATURAL_RANDOM_KEYS = ['stretch', 'groom', 'scratch', 'lieDown', 'roll'];

function playNatural(key: string): boolean {
  if (!atlas.anims.has(key) || anim.isHeld) return false;
  anim.playTransient(key);
  naturalStats.played++;
  naturalStats.last = key;
  wakeLoop();
  return true;
}

// ---------------------------------------------------------------------------
// Companion timers: focus sessions and reminders
//
// The main process decides WHEN (companion-core.ts); this section is the
// performance. A focus session keeps the cat still and quiet, and each cue is
// a natural action plus one line in the cat's own voice. Nothing here opens a
// window or takes focus: the reminder is the cat stretching and its bubble.
// ---------------------------------------------------------------------------

/** true while a focus session runs and its timer is not paused */
let focusActive = false;
const cueStats = { played: {} as Record<string, number>, last: '' };
/** natural actions a cue asked for, waiting for the animator to be free */
const cueQueue: string[] = [];
/** a queued animation that could not start by then is dropped: late is worse than never */
let cueQueueExpiresAt = 0;
const CUE_QUEUE_TTL_MS = 15_000;

/** what each cue looks like, given whether the cat is dozing */
const CUE_ANIMS: Record<CompanionCue, (dozing: boolean) => string[]> = {
  // the cat tucks itself down and is left in peace
  'focus-start': (dozing) => (dozing ? [] : ['lieDown']),
  // woken, then a good stretch: time to get up
  'focus-end': (dozing) => (dozing ? ['wakeUp', 'stretch'] : ['stretch']),
  'break-end': () => ['greet'],
  'next-round': () => ['greet'],
  'sit-break': (dozing) => (dozing ? ['wakeUp', 'stretch'] : ['stretch']),
  'water-break': (dozing) => (dozing ? ['wakeUp', 'greet'] : ['greet']),
};

function isCompanionCue(value: unknown): value is CompanionCue {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CUE_ANIMS, value);
}

function setFocus(on: boolean): void {
  if (focusActive === on) return;
  focusActive = on;
  idle.setFocus(on);
  // no more legs and no more chasing until the session ends
  if (on) pet.settle();
  wakeLoop(true);
  publishDiagnostics();
}

/** Act a cue out: queue its animation and say its line in the cat's own voice. */
function performCue(cue: CompanionCue): boolean {
  if (!isCompanionCue(cue)) return false;
  const dozing = anim.ch.base === 'sleep';
  cueQueue.length = 0;
  cueQueue.push(...CUE_ANIMS[cue](dozing).filter((key) => atlas.anims.has(key)));
  cueQueueExpiresAt = performance.now() + CUE_QUEUE_TTL_MS;
  cueStats.played[cue] = (cueStats.played[cue] ?? 0) + 1;
  cueStats.last = cue;
  // something happened: the cat does not doze off again the moment it is done
  idle.noteInteraction();
  idle.noteCompanionCue();
  showDialogue(cue);
  pumpCueQueue();
  wakeLoop(true);
  publishDiagnostics();
  return true;
}

/** start the next queued animation as soon as the cat has its paws free */
function pumpCueQueue(): void {
  if (cueQueue.length === 0) return;
  if (performance.now() > cueQueueExpiresAt) {
    cueQueue.length = 0;
    return;
  }
  // never yank a pose the user is holding, and let what is on screen finish
  if (dragging || anim.isHeld) return;
  if (anim.isTransient && anim.ch.override !== 'blink') return;
  const key = cueQueue.shift();
  if (key) playNatural(key);
}

/** diagnostics: the focus state and the cues acted out so far */
function companionDiag(): { focus: boolean; played: Record<string, number>; last: string; queued: string[] } {
  return { focus: focusActive, played: { ...cueStats.played }, last: cueStats.last, queued: [...cueQueue] };
}

/** diagnostics: the natural-action counters plus the current schedule */
function naturalDiag() {
  return {
    played: naturalStats.played,
    last: naturalStats.last,
    randomScheduled: idle.naturalScheduled,
    enabled: cfg.naturalEnabled,
    frequency: cfg.naturalFrequency,
  };
}

/** true during the "inhale" half of an idle cycle (drives the tiny breath scaling) */
let breathing = false;

function updateBaseAnim(): void {
  // never fight an in-flight reaction (drag/pat/land); the animator hands
  // control back on its own when the transient finishes
  if (anim.isTransient) return;
  // Walk only while the controller is ACTUALLY walking. Mode is not movement:
  // roam rests between destinations and follow stops on arrival. The old
  // mode-based test left the cat walking in place during both pauses.
  if (pet.isMoving) {
    breathing = false;
    anim.setBase('walk');
    return;
  }
  // doze only after being STILL and left alone for a while: a roaming or
  // following cat is never idle, however long ago the last click was
  anim.setBase(idle.sleepy() ? 'sleep' : 'sit');
  // breathe once per base-animation cycle while sitting still
  breathing = !pet.paused && (anim.ch.cycles & 1) === 1;
}

// ---------------------------------------------------------------------------
// ipc
// ---------------------------------------------------------------------------

// Runtime activity is not persisted: hiding, lock-screen and sleep must never
// overwrite the user's explicit pause preference.
let activityActive = true;
let powerSaving = false;
let loopCount = 0;
let activityResets = 0;

function receiveTrayPat(): void {
  if (cfg.paused || !activityActive) return;
  idle.noteInteraction();
  pet.pat();
  wakeLoop();
}

function wireIpc(): void {
  window.pet.onConfig((next) => {
    const prev = cfg;
    if (next.paused && !prev.paused) {
      // A paused pet must not queue a pat or remain captured by a dead pointer.
      cancelPendingPress();
      cancelTap();
      if (dragging) finishDrag(false);
    }
    cfg = next;
    pet.paused = next.paused;
    pet.mode = next.mode;
    idle.applySettings(next);
    // a paused pet has no idle life to schedule
    idle.setRunning(!next.paused && activityActive);
    if (next.scale !== prev.scale) {
      pet.setScale(next.scale);
      applyScale();
      maskCache.clear();
      maskKey = '';                 // sprite size changed: rebuild the hit mask
      window.pet.requestFrame();    // main resizes the window, then sends it back
    }
    // A pause still needs one last frame so the frozen pose reflects the new
    // config; an unpause must wake the loop that was stopped.
    wakeLoop(next.paused);
    // Pausing deliberately does NOT change the pose or add any badge: the pet
    // simply freezes on whatever frame it is showing.
  });

  window.pet.onNaturalPreview((key) => {
    // Explicit previews are user interaction: update idle timing and use the same
    // Animator path as automatic actions, without changing the random schedule.
    idle.noteInteraction();
    playNatural(key);
  });

  window.pet.onFrame((info) => {
    applyFrame(info);
    wakeLoop(true);
  });

  /**
   * The main process moved the window (the pet walked, was dragged, or bounced).
   * Keeping `windowRect` current is what makes clicks land on the cat: every
   * pointer event is converted from client to screen coordinates with it, and a
   * stale copy offsets the hit test by exactly the distance the window travelled
   * -- measured up to 904px, which made the cat impossible to grab.
   */
  window.pet.onWindowMoved((origin) => {
    // Main can finish an older native move after the renderer has already
    // produced a newer pet position. Applying that old echo makes the sprite
    // jump inside its window and is visible as a double image / twitch.
    if (origin.seq > 0 && origin.seq < moveSeq) return;
    windowMovedCount++;
    lastWindowMoved = { x: origin.x, y: origin.y };
    windowRect = {
      x: origin.x,
      y: origin.y,
      width: origin.width,
      height: origin.height,
    };
  });

  /**
   * The authoritative cursor position, in screen coordinates, pushed by the main
   * process. Window-local pointer events only exist while the cursor is inside
   * the pet window, so follow mode must use this instead -- otherwise the pet can
   * only track the cursor over the region its own window covers.
   */
  window.pet.onCursor((pos) => {
    cursor = pos;
    haveCursor = true;
    lastCursorSeen = performance.now();
    lastPointerMove = lastCursorSeen;
    // The loop drops to the animation's own frame rate while the cat rests. A
    // moving cursor is new work, so pull the next update forward immediately.
    if (cfg.mode === 'follow') wakeLoop();
  });

  /**
   * The pet was moved to another display (or the work area changed). The window
   * has already been repositioned by main, so this only refreshes the geometry the
   * renderer draws and hit-tests against.
   */
  window.pet.onRecenter((info) => {
    applyFrame(info);
    // the remembered world position belongs to the old display, so put the cat at
    // this work area's home corner instead of leaving it off-screen
    pet.placeDefault('br');
    pet.facing = -1;              // face inwards, away from the screen edge
    reportPosition(true);
    persistPosition(true);
    wakeLoop(true);
  });

  window.pet.onPowerSaving((enabled) => {
    powerSaving = enabled;
    publishDiagnostics();
    wakeLoop(true);
  });

  window.pet.onActivity((active) => {
    if (activityActive === active) return;
    activityActive = active;
    // hidden / locked / suspended: nothing can animate, so no blink timer either
    idle.setRunning(!cfg.paused && active);
    cancelPendingPress();
    cancelTap();
    if (dragging) finishDrag(false);
    if (!active) {
      if (frameTimer !== null) window.clearTimeout(frameTimer);
      frameTimer = null;
      frameDueAt = 0;
      publishDiagnostics();
      return;
    }
    activityResets++;
    last = performance.now();
    publishDiagnostics();
    wakeLoop(true);
  });

  window.pet.onPat(receiveTrayPat);

  // The main process owns the pomodoro clock; it only tells this page which
  // phase it is in, and hands over a cue when one is due.
  window.pet.onCompanion((state) => setFocus(state.phase === 'focus' && !state.paused));
  window.pet.onCue((cue) => {
    performCue(cue);
  });
}

/** pet position (world) at the last successful report */
let lastReported = { x: NaN, y: NaN };

/**
 * Tell main where the pet's feet are, so it can move the window to match.
 *
 * While the pet is actually moving the window must follow EVERY frame. Applying
 * the stationary 120ms throttle here made fast roam advance the native window
 * in 30px batches roughly eight times per second, which is visible as a stutter
 * even though the sprite itself moved at 60fps.
 *
 * The dead zone remains for a pet that is standing still: the window then stays
 * put instead of chasing sub-pixel breathing/rounding changes. It no longer
 * risks input feedback because pointer input uses absolute screenX/screenY.
 */
const FOLLOW_FRACTION = 0.02;
/** Minimum gap between recentres while the pet is stationary. */
const REPORT_INTERVAL_MS = 120;
let lastReportAt = 0;

function reportPosition(force = false): void {
  const visual = visualAnchor();
  const inMotion = dragging || pet.isMoving || pet.chasing || !pet.onGround;
  if (!force && !inMotion) {
    if (!Number.isNaN(lastReported.x)) {
      const limitX = pet.spriteW * FOLLOW_FRACTION;
      const limitY = pet.spriteH * FOLLOW_FRACTION;
      const withinX = Math.abs(visual.x - lastReported.x) < limitX;
      const withinY = Math.abs(visual.y - lastReported.y) < limitY;
      if (withinX && withinY) return;
      if (performance.now() - lastReportAt < REPORT_INTERVAL_MS) return;
    }
  }
  lastReportAt = performance.now();
  lastReported = { x: visual.x, y: visual.y };
  const x = Math.round(visual.x);
  const y = Math.round(visual.y);
  moveSeq += 1;
  // Draw in the same target content rectangle that this report asks main to
  // use. The sprite therefore stays at a fixed local anchor while Windows moves
  // the whole window. A late echo for an older seq is ignored in wireIpc().
  windowRect = { ...windowRect, x: x - pad - pet.spriteW / 2, y: y - pad - pet.spriteH };
  window.pet.setPos({
    x,
    y,
    seq: moveSeq,
    displayPoint: dragging ? { ...pointer } : undefined,
  });
  perfStats.positionReports++;
}

let persistTimer: number | null = null;
function persistPosition(immediate = false): void {
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  const write = () => {
    persistTimer = null;
    window.pet.setPosition({
      x: Math.round(pet.visualX),
      y: Math.round(pet.visualY),
      facing: pet.facing,
    });
  };
  if (immediate) write();
  else persistTimer = window.setTimeout(write, 700);
}

// ---------------------------------------------------------------------------
// input
// ---------------------------------------------------------------------------

/**
 * Drag handling as plain functions, so the exact production logic can be driven
 * directly by the automated probe instead of only through synthesised events.
 *
 * Coordinates here are SCREEN/(work-area) absolute. That matters: pointer events
 * are window-relative and the window is moving to follow the pet, so using the
 * raw client coordinates would feed the window's own movement back into the
 * drag and make the pet oscillate violently.
 */

/** returns true when a drag actually started */
function beginDrag(x: number, y: number): boolean {
  if (cfg.paused || !activityActive) return false;
  if (!hitTest(x, y)) return false;
  inputStats.hit++;
  idle.noteInteraction();
  dragging = true;
  dragMoved = 0;
  // Grab offset against the sprite's VISUAL anchor (bottom-centre). The internal
  // ground-line value is NOT where the cat is drawn, so using it made the pet
  // jump on mouse-down and drag the wrong way.
  dragOffset = { x: x - pet.visualX, y: y - pet.visualY };
  lastDragAt = performance.now();
  pet.startDrag();
  noteAnimTransition('beginDrag');
  inputStats.dragStarts++;
  // a reminder must not pull a pose while the cat is being carried
  window.pet.setHeld(true);
  if (canvas.setPointerCapture && pointerId !== null) {
    // Capture keeps move/up events coming even when the pointer outruns the
    // small pet window. Without it a fast drag leaves `dragging` stuck true and
    // the pet stops responding to the mouse for the rest of the session.
    try { canvas.setPointerCapture(pointerId); } catch { /* capture is a bonus */ }
  }
  canvas.style.cursor = 'grabbing';
  // beginDrag is also driven directly by the automated hook, which produces no
  // pointerdown. Waking here makes the loop active for every drag source, and
  // syncing the window now means the first pointermove starts from an aligned
  // frame even if the idle scheduler was between ticks.
  reportPosition(true);
  wakeLoop();
  return true;
}

function updateDrag(x: number, y: number): void {
  if (!dragging) return;
  lastDragAt = performance.now();
  const nx = x - dragOffset.x;
  const ny = y - dragOffset.y;
  pointer = { x, y };
  dragMoved += Math.hypot(nx - pet.visualX, ny - pet.visualY);
  pet.dragTo(nx, ny);
}

function finishDrag(allowPat = true): void {
  if (!dragging) return;
  const wasClick = dragMoved < CLICK_MOVE_THRESHOLD_DIP;
  dragging = false;
  if (pointerId !== null && canvas.releasePointerCapture) {
    try { canvas.releasePointerCapture(pointerId); } catch { /* already gone */ }
  }
  pointerId = null;
  canvas.style.cursor = 'grab';
  pet.endDrag();
  window.pet.setHeld(false);
  // Send the final position immediately. The scheduler may have been idle when
  // a hook-driven drag happened, and waiting for its next tick left the native
  // window hundreds of pixels behind the dropped cat.
  reportPosition(true);
  // the drop position is the pet's visual position; persisting the internal
  // ground-line value used to restore the cat to the wrong place
  persistPosition();
  if (wasClick && allowPat) {
    idle.noteInteraction();
    pet.pat();
  }
}

/**
 * Pixel test against the sprite's own silhouette, not its bounding box.
 *
 * Input is window-local (what pointer events give us). The pet lives in
 * work-area coordinates and the sprite is offset by `pad` inside the window, so
 * convert: screen -> window-local -> sprite-local.
 */
function hitTest(x: number, y: number): boolean {
  // x,y are SCREEN coordinates. Build the exact rendered footprint (including
  // breath and landing squash), then inverse-map the point into the sprite's
  // unscaled pixel space where the cached mask lives. There is no window pad in
  // this conversion: the pad is applied once by draw(), not to the artwork.
  const metrics = renderMetrics();
  if (
    x < metrics.left ||
    x > metrics.left + metrics.drawW ||
    y < metrics.top ||
    y > metrics.top + metrics.drawH
  ) {
    return false;
  }
  const sx = ((x - metrics.left) / metrics.drawW) * pet.spriteW;
  const sy = ((y - metrics.top) / metrics.drawH) * pet.spriteH;
  if (spriteMask) {
    const cx = Math.floor(sx / MASK_CELL);
    const cy = Math.floor(sy / MASK_CELL);
    if (cx < 0 || cy < 0 || cx >= maskW || cy >= maskH) return false;
    return spriteMask[cy * maskW + cx] === 1;
  }
  return true;
}

function installTestHook(): void {
  window.__petTest = {
    beginDrag,
    updateDrag,
    finishDrag,
    trayPat: receiveTrayPat,
    hitTest,
    currentFrame: () => anim.currentFrame(),
    pixelAudit,
    coatAudit,
    companionState: companionDiag,
    patch: (part: Record<string, unknown>) => window.pet.patch(part),
    say: (kind: DialogueKind, hour?: number) => showDialogue(kind, hour),
    dialogueSample: (kind: DialogueKind, hour: number) => chooseDialogue(cfg, kind, new Date(2026, 0, 1, hour)),
    playNatural: (key: string) => playNatural(key),
    naturalState: () => naturalDiag(),
    ageIdle: (ms: number) => {
      idle.ageIdle(ms);
      wakeLoop(true);
    },
    home: () => defaultHome(),
    animState: () => ({
      ...anim.ch,
      channel: anim.active().label,
      hasCarry: atlas.anims.has('carry'),
      dragging,
      // every override transition since boot, with the frame time: this is what
      // shows WHO stole a held pose (a diagnostic snapshot would miss it)
      history: animHistory.slice(-24),
    }),
    info: () => ({
      dragging,
      // visual position == the sprite's bottom-centre; follow/roam move it about
      pet: { x: pet.visualX, y: pet.visualY, scale: pet.scale, hover: pet.hover },
      offset: { ...dragOffset },
      // 1 = facing right, -1 = facing left (the artwork itself faces left)
      facing: pet.facing,
      mode: pet.mode,
      /** the controller is travelling this frame (walking or chasing) */
      moving: pet.isMoving,
      windowRect,
      local: localAnchor(),
      stats: { ...inputStats },
      activity: { active: activityActive, powerSaving, motionHz: powerSaving ? 30 : 60, loopCount, activityResets },
      perf: { ...perfStats },
      shape: { rectangles: shapeRectCount, revision: shapeRevision },
    }),
    /** debug hook: step the follow logic directly and report what changed */
    stepChase: (px: number, py: number, dt = 0.016) => {
      const before = { x: pet.x, y: pet.drawY, hover: pet.hover };
      (pet as unknown as { chase: (dt: number, q: { x: number; y: number }) => void }).chase(dt, {
        x: px,
        y: py,
      });
      return { before, after: { x: pet.x, y: pet.drawY, hover: pet.hover } };
    },
  } as unknown as NonNullable<Window['__petTest']>;
}

function cancelTap(): void {
  if (tapTimer !== null) window.clearTimeout(tapTimer);
  tapTimer = null;
  lastTapAt = 0;
}

function cancelPendingPress(): void {
  if (!pendingPress) return;
  window.clearTimeout(pendingPress.timer);
  if (pointerId === pendingPress.id && canvas.releasePointerCapture) {
    try { canvas.releasePointerCapture(pointerId); } catch { /* already released */ }
  }
  pendingPress = null;
  pointerId = null;
}

/** promote a pending real press to the existing, fully tested drag path */
function startPendingDrag(current?: { x: number; y: number }): void {
  const pending = pendingPress;
  if (!pending || cfg.paused || !activityActive) return;
  window.clearTimeout(pending.timer);
  pendingPress = null;
  pointerId = pending.id;
  cancelTap();
  if (beginDrag(pending.x, pending.y)) {
    if (current) updateDrag(current.x, current.y);
    wakeLoop();
  } else {
    if (canvas.releasePointerCapture) {
      try { canvas.releasePointerCapture(pending.id); } catch { /* already released */ }
    }
    pointerId = null;
  }
}

function queueTap(p: { x: number; y: number }): void {
  if (cfg.paused || !activityActive || !hitTest(p.x, p.y)) return;
  const now = performance.now();
  const isDouble = tapTimer !== null && now - lastTapAt <= DOUBLE_TAP_MS &&
    Math.hypot(p.x - lastTapPos.x, p.y - lastTapPos.y) <= DOUBLE_TAP_RADIUS_DIP;
  if (isDouble) {
    cancelTap();
    idle.noteInteraction();
    pet.anger();
    wakeLoop();
    return;
  }
  cancelTap();
  lastTapAt = now;
  lastTapPos = { ...p };
  // Delay the single tap just long enough to distinguish a double click. This
  // prevents two pat animations from flashing before the angry animation.
  tapTimer = window.setTimeout(() => {
    tapTimer = null;
    lastTapAt = 0;
    if (cfg.paused || !activityActive) return;
    idle.noteInteraction();
    pet.pat();
    wakeLoop();
  }, DOUBLE_TAP_MS);
}

function wireInput(): void {
  canvas.style.cursor = 'grab';

  // Use the event's absolute screen coordinates. clientX/clientY are relative
  // to a window that is itself moving under the pointer; during a fast drag
  // Windows synthesises new client coordinates for a stationary cursor, which
  // fed the window's own motion back into dragTo() and made the pet oscillate.
  // screenX/screenY are invariant while the window moves.
  const screenPos = (e: PointerEvent | MouseEvent) => ({ x: e.screenX, y: e.screenY });

  window.addEventListener('pointerdown', (e) => {
    if (testMode && e.isTrusted) return;
    inputStats.down++;
    // in front from the first press, drag included (padding never reaches here:
    // it is click-through)
    window.pet.raise();
    if (e.button !== 0 || dragging || pendingPress) return;
    const p = screenPos(e);
    pointer = p;
    lastPointerMove = performance.now();
    if (cfg.paused || !activityActive || !hitTest(p.x, p.y)) return;
    pointerId = e.pointerId;
    pendingPress = {
      id: e.pointerId,
      x: p.x,
      y: p.y,
      timer: window.setTimeout(() => startPendingDrag(), LONG_PRESS_MS),
    };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* capture is a bonus */ }
    e.preventDefault();
  });

  window.addEventListener('pointermove', (e) => {
    if (testMode && e.isTrusted) return;
    if (pointerId !== null && e.pointerId !== pointerId) return;
    inputStats.move++;
    const p = screenPos(e);
    const changed = p.x !== pointer.x || p.y !== pointer.y;
    pointer = p;
    lastPointerMove = performance.now();
    if (pendingPress && e.pointerId === pendingPress.id && changed) {
      const distance = Math.hypot(p.x - pendingPress.x, p.y - pendingPress.y);
      if (distance >= DRAG_START_DISTANCE_DIP) startPendingDrag(p);
    }
    // Windows synthesises pointermove events when the window moves underneath
    // a stationary cursor. They carry a new clientX/clientY but the SAME
    // screenX/screenY. Ignoring them prevents both drag feedback and endless
    // refresh of the lost-pointer watchdog while the cat is moving.
    if (dragging && changed) updateDrag(p.x, p.y);
  });

  window.addEventListener('pointerup', (e) => {
    if (testMode && e.isTrusted) return;
    if (pointerId !== null && e.pointerId !== pointerId) return;
    inputStats.up++;
    if (pendingPress) {
      const p = screenPos(e);
      cancelPendingPress();
      queueTap(p);
      e.preventDefault();
      return;
    }
    if (!dragging) return;
    finishDrag(false);
    e.preventDefault();
  });

  // A drag must never outlive its pointer. Releasing the button outside the pet
  // window (easy: the window is only the size of the cat) delivered no pointerup
  // here at all, and `dragging` stayed true forever -- after that the pet ignored
  // every click. These three listeners end the drag in each loss case.
  window.addEventListener('pointercancel', (e) => {
    if (testMode && e.isTrusted) return;
    if (pointerId !== null && e.pointerId !== pointerId) return;
    inputStats.cancel++;
    cancelPendingPress();
    if (dragging) finishDrag(false);
  });
  window.addEventListener('blur', () => {
    if (testMode) return;
    cancelPendingPress();
    if (dragging) finishDrag(false);
  });
  document.addEventListener('mouseleave', () => {
    if (testMode) return;
    // the button is no longer down: a drag that produced no events has died
    if (dragging && (performance.now() - lastDragAt > 400)) finishDrag(false);
  });

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.pet.openMenu();
  });

  // stop the page from scrolling / selecting / dragging
  window.addEventListener('dragstart', (e) => e.preventDefault());
  window.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
  window.addEventListener('resize', () => {
    void window.pet.ready().then((f) => {
      applyFrame(f);
      wakeLoop(true);
    });
  });
}

// ---------------------------------------------------------------------------
// main loop
// ---------------------------------------------------------------------------

let last = performance.now();
// Publish on the synchronous boot frame, including when boot finishes in <250ms
// and the config is initially paused; later snapshots retain the 250ms throttle.
let nextDiagAt = 0;
let diagFrames = 0;
/** dirty flag for draw(): everything draw() consumes, keyed; '' forces a draw */
let lastDrawKey = '';
const perfStats = { draws: 0, maskBuilds: 0, positionReports: 0 };

// ---------------------------------------------------------------------------
// frame scheduler
//
// A display-refresh loop running forever costs CPU even when draw() is clean,
// and on a 165Hz screen it also moves the native window far more often than the
// eye or the animation needs. Motion is capped at 60Hz, a sitting cat runs at
// its 2.2fps animation rate, and a paused cat stops completely. Input/IPC paths
// call wakeLoop() when new work arrives.
// ---------------------------------------------------------------------------

const MOTION_FRAME_MS = 1000 / 60;
let frameTimer: number | null = null;
let frameDueAt = 0;

function scheduleFrame(delayMs: number): void {
  if (frameTimer !== null) return;
  frameDueAt = performance.now() + delayMs;
  frameTimer = window.setTimeout(() => {
    frameTimer = null;
    frameDueAt = 0;
    // Timer-driven rather than rAF-driven on purpose. rAF follows the display
    // refresh (165Hz here), so moving the native window on every callback sent
    // ~170 IPC position updates per second and starved the main process. 60Hz
    // is both the authored animation rate and enough for smooth motion.
    loop(performance.now());
  }, Math.max(0, delayMs));
}

/** Bring the next update forward; force=true also runs one frame while paused. */
function wakeLoop(force = false): void {
  if (!cfg || !activityActive) return;
  if (cfg.paused && !force) return;
  if (frameTimer !== null) {
    if (frameDueAt - performance.now() < 6) return; // a frame is already imminent
    window.clearTimeout(frameTimer);
    frameTimer = null;
    frameDueAt = 0;
  }
  // Time spent stopped must not arrive as one giant animation step.
  last = performance.now();
  scheduleFrame(0);
}

function scheduleNextFrame(probeAttached: boolean): void {
  if (!cfg || cfg.paused || !activityActive) return;
  const moving =
    dragging ||
    pet.isMoving ||
    pet.chasing ||
    !pet.onGround ||
    pet.squashFactor > 0.001;
  if (moving || probeAttached) {
    scheduleFrame(powerSaving ? 1000 / 30 : MOTION_FRAME_MS);
    return;
  }
  // A blink or pat is an animation-only change: run it at its authored frame
  // rate instead of repainting the whole motion loop for a 3–8fps sequence.
  const fps = Math.max(0.5, anim.active().fps);
  scheduleFrame(Math.min(750, Math.max(32, 1000 / fps)));
}

function loop(now: number): void {
  if (!activityActive) return;
  loopCount++;
  // Physics is clamped so a stall cannot teleport the cat; animation uses the
  // real elapsed time so lowering the idle tick rate does not slow it down.
  const rawDt = Math.min(1, Math.max(0, (now - last) / 1000));
  const dt = Math.min(0.05, rawDt);
  last = now;

  // A drag whose pointer events have stopped arriving (button released outside
  // the pet window, pointer lost, window moved out from under the cursor) must
  // end here: otherwise `dragging` stays true and the pet stops taking clicks.
  if (dragging && now - lastDragAt > 1500) finishDrag(false);

  // Follow mode always uses the GLOBAL cursor, even if it has not moved for a
  // while. It must never fall back to window-local pointer events: those only
  // arrive while the cursor is over the pet window, and before the first real
  // move they hold a stale (0,0) which sent the pet sprinting to the corner.
  // A stationary cursor simply means the pet has nowhere to go.
  const track = cfg.mode === 'follow' && haveCursor ? cursor : pointer;
  const beforeX = pet.visualX;
  const beforeY = pet.visualY;
  // An exception thrown by the controller would otherwise kill the animation
  // frame and freeze the pet silently, with nothing in the log to explain it.
  try {
    pet.update(dt, {
      dragging,
      pointer: track,
      roamSpeed: cfg.roamSpeed,
      // A reaction or natural action is playing: the controller holds its next
      // step until it ends, so the cat never travels under another pose. A
      // focus session holds it for as long as the session lasts.
      animBusy: focusActive || (anim.isTransient && !anim.isHeld && anim.ch.override !== 'blink'),
    });
  } catch (err) {
    console.error('[pet] controller update failed:', err);
  }
  // A blink is a seated pose too, but far too cheap to wait for: it ends the
  // moment the cat sets off instead of sliding along with it.
  if (anim.ch.override === 'blink' && pet.isMoving) anim.cancelTransient();
  if (!cfg.paused) updateBaseAnim();
  idle.tick();
  // measured, not assumed: reports what the frame actually did, which is what
  // makes the roam-speed presets testable
  petSpeed = dt > 0 ? Math.hypot(pet.visualX - beforeX, pet.visualY - beforeY) / dt : 0;

  // follow-mode trace, for the automated probe only
  if (cfg.mode === 'follow' && (window as unknown as { __petTrace?: boolean }).__petTrace) {
    trace.push({
      t: Math.round(now),
      target: Math.round(track.x),
      pet: Math.round(pet.visualX),
      mode: pet.mode,
      // vertical state, so a pinned hover or a wandering y is visible
      y: Math.round(pet.y),
      hover: Math.round(pet.hover),
      drawY: Math.round(pet.drawY),
      targetY: Math.round(track.y),
    });
    if (trace.length > 400) trace.shift();
  }
  anim.update(rawDt, cfg.paused);       // frozen while paused, so the frame holds
  noteAnimTransition();

  const frameImage = anim.currentFrame();
  // The mask lives in SPRITE-LOCAL space, so only the frame, the coat (its
  // colours), the facing (the mirroring) and the scale can change its content.
  // Position is deliberately NOT part of the key: it changes every frame while
  // the pet walks or is dragged, and rebuilding meant a full getImageData
  // readback per frame.
  const key = `${frameImage.src}|${cfg.coat}|${pet.facing}|${pet.scale}`;
  if (key !== maskKey) {
    const alphaKey = `${frameImage.src}|${pet.facing}|${pet.scale}`;
    buildMask(coatFrames.for(frameImage, cfg.coat), pet.facing > 0, alphaKey);
    maskKey = key;
  }
  // a queued reminder animation starts as soon as the animator is free
  pumpCueQueue();

  // keep the window glued to the pet: this is what makes clicks land on the cat
  reportPosition();

  // Keep the backing store aligned if the window moved to a display with a
  // different DPI scaling factor or the user changed display scaling live.
  syncCanvasDpr();

  // Repaint only when something draw() consumes actually changed: the frame
  // (and its coat, in `key`), its placement, the facing/scale, the breath
  // phase, the squash decay, or the device pixel ratio. A sitting or PAUSED pet
  // changes none of these, so its canvas keeps its last pixels instead of being
  // cleared and redrawn 60 times a second -- that full-rate redraw was pure
  // idle cost. A coat switch changes `key`, so even a paused cat is repainted.
  const local = localAnchor();
  const drawKey =
    `${key}|${Math.round(local.x)}|${Math.round(local.y)}` +
    `|${breathing ? 1 : 0}|${Math.round(pet.squashFactor * 1000)}|${lastDpr}`;
  if (drawKey !== lastDrawKey) {
    lastDrawKey = drawKey;
    draw();
  }

  // publish continuously while a probe is attached, so a frozen snapshot means
  // the loop really stopped rather than "we only sampled once"
  const probeAttached = (window as unknown as { __petTrace?: boolean }).__petTrace === true;
  if (probeAttached || now >= nextDiagAt) {
    // Keep the snapshot reasonably fresh. It used to be published once and
    // then never again, which made any later probe read a boot-time snapshot.
    nextDiagAt = now + 250;
    diagFrames++;
    publishDiagnostics();
  }
  scheduleNextFrame(probeAttached);
}

// ---------------------------------------------------------------------------
// drawing helpers
// ---------------------------------------------------------------------------

/**
 * Rasterise the current frame once per (frame, coat, facing, scale) and
 * remember which cells hold a visible pixel, so clicks only "land" on the
 * cat's body. Cells are in sprite-local space. `flip` mirrors the artwork,
 * which is drawn facing LEFT, so it is true whenever the cat faces right.
 *
 * `source` is the frame's image, or its recoloured copy for the current coat.
 * A coat changes colours only, never alpha, so the mask is the same for every
 * coat; the coat is still part of the cache key so a switch can never draw one
 * coat's mask with another's pixels.
 */
function buildMask(img: CanvasImageSource, flip: boolean, key: string): void {
  const w = pet.spriteW;
  const h = pet.spriteH;
  // size in CSS pixels on purpose: hitTest converts the pointer into CSS-pixel
  // sprite coordinates, so the mask must be indexed in those units (sizing it in
  // device pixels would still give the right cell count at dpr=1, which is why
  // this looked fine, but it would break on a scaled display).
  // Reallocate the scratch canvas only when the scale changes; on same-size
  // frame switches a clearRect avoids repeatedly discarding the backing store.
  if (maskCanvas.width !== w || maskCanvas.height !== h) {
    maskCanvas.width = w;
    maskCanvas.height = h;
  } else {
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    maskCtx.clearRect(0, 0, w, h);
  }
  maskCtx.imageSmoothingEnabled = false;
  // the sprite is drawn bottom-centred on its own canvas; mirror it around that
  // canvas's own centre in a single pass when the cat faces right
  if (flip) {
    maskCtx.save();
    maskCtx.translate(w, 0);
    maskCtx.scale(-1, 1);
    maskCtx.drawImage(img, 0, 0, w, h);
    maskCtx.restore();
  } else {
    maskCtx.drawImage(img, 0, 0, w, h);
  }

  // Reuse the alpha mask for frames already rasterised at this facing and scale
  // so looping animations (walk/sit/idle) avoid repeated getImageData readbacks.
  const cached = maskCache.get(key);
  if (cached) {
    maskW = cached.w;
    maskH = cached.h;
    spriteMask = cached.data;
    return;
  }

  maskW = Math.ceil(w / MASK_CELL);
  maskH = Math.ceil(h / MASK_CELL);
  const data = maskCtx.getImageData(0, 0, w, h).data;
  const next = new Uint8Array(maskW * maskH);
  // A cell is part of the native shape if it contains ANY visible pixel. This
  // prevents the OS region from shaving off sparse whiskers and edge pixels.
  for (let cy = 0; cy < maskH; cy++) {
    const y0 = cy * MASK_CELL;
    const y1 = Math.min(y0 + MASK_CELL, h);
    for (let cx = 0; cx < maskW; cx++) {
      const x0 = cx * MASK_CELL;
      const x1 = Math.min(x0 + MASK_CELL, w);
      let visible = false;
      for (let y = y0; y < y1 && !visible; y++) {
        for (let x = x0; x < x1; x++) {
          if (data[(y * w + x) * 4 + 3] > 24) {
            visible = true;
            break;
          }
        }
      }
      if (visible) next[cy * maskW + cx] = 1;
    }
  }
  maskCache.set(key, { data: next, w: maskW, h: maskH });
  spriteMask = next;
  inputStats.mask = true;
  inputStats.maskCell = `${maskW}x${maskH}`;
  perfStats.maskBuilds++;
}

/**
 * The exact on-screen footprint of the current frame, in screen coordinates.
 * Draw and hitTest both consume this, so a change to breath/squash can never
 * make the clickable cat drift away from the drawn one.
 */
function renderMetrics(): { drawW: number; drawH: number; left: number; top: number } {
  const breath = breathing ? 1 : 0;
  const squash = pet.squashFactor;
  // Both effects are anchored at the feet, so they change size but not the
  // bottom-centre position. Breathing is intentionally only a few thousandths.
  const drawW = pet.spriteW * (1 - breath * 0.004) * (1 + squash * 0.18);
  const drawH = pet.spriteH * (1 - breath * 0.012) * (1 - squash * 0.32);
  return {
    drawW,
    drawH,
    left: pet.visualX - drawW / 2,
    top: pet.visualY - drawH,
  };
}

function deviceDrawRect(metrics = renderMetrics()): { left: number; top: number; width: number; height: number } {
  const dpr = window.devicePixelRatio || 1;
  const local = localAnchor();
  return {
    left: Math.round((local.x - metrics.drawW / 2) * dpr),
    top: Math.round((local.y - metrics.drawH) * dpr),
    width: Math.max(1, Math.round(metrics.drawW * dpr)),
    height: Math.max(1, Math.round(metrics.drawH * dpr)),
  };
}

function syncWindowShape(metrics: { drawW: number; drawH: number; left: number; top: number }): void {
  if (!spriteMask) return;
  // Quantise deformation to 4 CSS px. The 2px safety margin covers the interval
  // so squash/breath cannot shave visible pixels between native region updates.
  const key = `${pet.scale}|${Math.round(metrics.drawW / 4)}|${Math.round(metrics.drawH / 4)}`;
  // The same silhouette needs no new native region, however many animation
  // frames pass over it (sitting and breathing, for instance): compare the mask
  // itself, not the frame it came from, and skip the IPC and the SetWindowRgn.
  if (key === shapeKey && sameMask(shapeMask, spriteMask)) return;
  shapeKey = key;
  shapeMask = spriteMask;

  const cellW = (metrics.drawW / pet.spriteW) * MASK_CELL;
  const cellH = (metrics.drawH / pet.spriteH) * MASK_CELL;
  const left = metrics.left - windowRect.x;
  const top = metrics.top - windowRect.y;
  const margin = 2;
  const rects: Array<{ x: number; y: number; width: number; height: number }> = [];

  // Merge horizontal runs: hundreds of small regions instead of thousands of
  // individual mask cells. Windows performs the actual click-through hit test.
  for (let cy = 0; cy < maskH; cy++) {
    let run = -1;
    for (let cx = 0; cx <= maskW; cx++) {
      const filled = cx < maskW && spriteMask[cy * maskW + cx] === 1;
      if (filled && run < 0) run = cx;
      if (!filled && run >= 0) {
        const x = Math.floor(left + run * cellW) - margin;
        const y = Math.floor(top + cy * cellH) - margin;
        const right = Math.ceil(left + cx * cellW) + margin;
        const bottom = Math.ceil(top + (cy + 1) * cellH) + margin;
        rects.push({ x, y, width: right - x, height: bottom - y });
        run = -1;
      }
    }
  }
  shapeRectCount = rects.length;
  shapeRevision++;
  window.pet.setShape(rects);
}

function draw(): void {
  perfStats.draws++;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // The transform is identity and the canvas backing store is in DEVICE pixels.
  // Clear its full raw dimensions: dividing by DPR here left the right and bottom
  // uncleared at 125%/150%, so later animation frames accumulated on old pixels.
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const metrics = renderMetrics();

  ctx.imageSmoothingEnabled = false;

  // Rasterise into an integer DEVICE-pixel rectangle. The same calculation is
  // exposed to the pixel audit so a fresh reference frame uses identical geometry.
  const rect = deviceDrawRect(metrics);
  // buildMask() already mirrored this exact native frame at integer CSS scale;
  // reuse its bitmap rather than scaling and flipping the source a second time.
  ctx.drawImage(maskCanvas, rect.left, rect.top, rect.width, rect.height);
  if (testMode) {
    // Build the expected image NOW, with the same bitmap and rectangle as the
    // real draw. Recomputing it later can observe a newer sub-pixel anchor or
    // squash value and report a false one-pixel shift.
    referenceCanvas.width = canvas.width;
    referenceCanvas.height = canvas.height;
    const rctx = referenceCanvas.getContext('2d', { willReadFrequently: true })!;
    rctx.imageSmoothingEnabled = false;
    rctx.drawImage(maskCanvas, rect.left, rect.top, rect.width, rect.height);
  }
  syncWindowShape(metrics);
}

/**
 * Test-only proof that the visible canvas is exactly one current frame. A fresh
 * transparent canvas cannot inherit old pixels, so any difference from the real
 * backing store identifies residual, missing or altered pixels independently of
 * the source-PNG outline checks.
 */
function pixelAudit(): {
  stalePixels: number;
  missingPixels: number;
  changedPixels: number;
  mismatchedPixels: number;
  expectedDataUrl: string;
} {
  const ectx = referenceCanvas.getContext('2d', { willReadFrequently: true })!;
  const actualData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const expectedData = ectx.getImageData(0, 0, referenceCanvas.width, referenceCanvas.height).data;
  let stalePixels = 0, missingPixels = 0, changedPixels = 0, mismatchedPixels = 0;
  for (let i = 0; i < actualData.length; i += 4) {
    const different = actualData[i] !== expectedData[i] || actualData[i + 1] !== expectedData[i + 1] ||
      actualData[i + 2] !== expectedData[i + 2] || actualData[i + 3] !== expectedData[i + 3];
    if (!different) continue;
    mismatchedPixels++;
    if (actualData[i + 3] > 0 && expectedData[i + 3] === 0) stalePixels++;
    else if (actualData[i + 3] === 0 && expectedData[i + 3] > 0) missingPixels++;
    else changedPixels++;
  }
  return { stalePixels, missingPixels, changedPixels, mismatchedPixels, expectedDataUrl: referenceCanvas.toDataURL('image/png') };
}

/**
 * Test-only proof that what is on screen is the current frame with exactly the
 * current coat's colours and nothing else.
 *
 * The expected image is built here from the source frame with the palette
 * lookup applied directly -- independently of the frame cache the loop draws
 * from -- and then put through the same scale-and-mirror as a real frame. For
 * the calico the lookup is empty, so this also proves the default cat is the
 * untouched artwork.
 */
function coatAudit(): CoatAudit {
  // make sure the canvas holds the frame the animator is on right now
  lastDrawKey = '';
  loop(performance.now());

  const source = anim.currentFrame();
  const w = atlas.width;
  const h = atlas.height;
  const native = document.createElement('canvas');
  native.width = w;
  native.height = h;
  const nctx = native.getContext('2d', { willReadFrequently: true })!;
  nctx.imageSmoothingEnabled = false;
  nctx.drawImage(source, 0, 0);
  const origin = nctx.getImageData(0, 0, w, h).data;

  // what the coat should turn the source frame into
  const expectedData = new Uint8ClampedArray(origin);
  const lut = buildColorLut(cfg.coat);
  const recolouredPixels = remapRgba(expectedData, lut);
  const outline = packRgb(CALICO_PALETTE.L[0], CALICO_PALETTE.L[1], CALICO_PALETTE.L[2]);
  const structural = new Set<number>();
  const known = new Set<number>();
  for (const key of Object.keys(CALICO_PALETTE) as PaletteKey[]) {
    const [r, g, b] = CALICO_PALETTE[key];
    known.add(packRgb(r, g, b));
    if (STRUCTURAL_KEYS.includes(key)) structural.add(packRgb(r, g, b));
  }
  const palette = new Set<number>();
  for (const key of Object.keys(CALICO_PALETTE) as PaletteKey[]) {
    const [r, g, b] = coatPalette(cfg.coat)[key];
    palette.add(packRgb(r, g, b));
  }

  const sourceColours = new Set<number>();
  const unmappedColours = new Set<number>();
  let outlineChanged = 0;
  let structuralChanged = 0;
  for (let i = 0; i < origin.length; i += 4) {
    if (origin[i + 3] === 0) continue;
    const before = packRgb(origin[i], origin[i + 1], origin[i + 2]);
    const after = packRgb(expectedData[i], expectedData[i + 1], expectedData[i + 2]);
    sourceColours.add(before);
    // a colour outside the 22 is unknown to every lookup and would stay as it is
    // (a palette colour a coat simply keeps is not a gap: the tuxedo keeps its white)
    if (!known.has(before)) unmappedColours.add(before);
    if (before === outline && after !== outline) outlineChanged++;
    if (structural.has(before) && after !== before) structuralChanged++;
  }

  // the same scale-and-mirror the loop applies, then the same placement
  const expectedNative = document.createElement('canvas');
  expectedNative.width = w;
  expectedNative.height = h;
  expectedNative.getContext('2d')!.putImageData(new ImageData(expectedData, w, h), 0, 0);
  const scaled = document.createElement('canvas');
  scaled.width = pet.spriteW;
  scaled.height = pet.spriteH;
  const sctx = scaled.getContext('2d', { willReadFrequently: true })!;
  sctx.imageSmoothingEnabled = false;
  if (pet.facing > 0) {
    sctx.save();
    sctx.translate(scaled.width, 0);
    sctx.scale(-1, 1);
    sctx.drawImage(expectedNative, 0, 0, scaled.width, scaled.height);
    sctx.restore();
  } else {
    sctx.drawImage(expectedNative, 0, 0, scaled.width, scaled.height);
  }
  const rect = deviceDrawRect();
  const board = document.createElement('canvas');
  board.width = canvas.width;
  board.height = canvas.height;
  const bctx = board.getContext('2d', { willReadFrequently: true })!;
  bctx.imageSmoothingEnabled = false;
  bctx.drawImage(scaled, rect.left, rect.top, rect.width, rect.height);

  const expected = bctx.getImageData(0, 0, board.width, board.height).data;
  const actual = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let stalePixels = 0, missingPixels = 0, changedPixels = 0, mismatchedPixels = 0;
  const alphaValues = new Set<number>();
  const unexpectedColors = new Set<number>();
  for (let i = 0; i < actual.length; i += 4) {
    if (actual[i] !== expected[i] || actual[i + 1] !== expected[i + 1] ||
      actual[i + 2] !== expected[i + 2] || actual[i + 3] !== expected[i + 3]) {
      mismatchedPixels++;
      if (actual[i + 3] > 0 && expected[i + 3] === 0) stalePixels++;
      else if (actual[i + 3] === 0 && expected[i + 3] > 0) missingPixels++;
      else changedPixels++;
    }
    if (actual[i + 3] === 0) continue;
    alphaValues.add(actual[i + 3]);
    const colour = packRgb(actual[i], actual[i + 1], actual[i + 2]);
    if (!palette.has(colour)) unexpectedColors.add(colour);
  }
  return {
    coat: cfg.coat,
    frame: source.src.split('/').pop() ?? source.src,
    facing: pet.facing,
    scale: pet.scale,
    nativeWidth: source.naturalWidth,
    nativeHeight: source.naturalHeight,
    mismatchedPixels,
    stalePixels,
    missingPixels,
    changedPixels,
    recolouredPixels,
    alphaValues: [...alphaValues],
    unexpectedColors: [...unexpectedColors],
    sourceColours: [...sourceColours],
    outlineChanged,
    structuralChanged,
    // every colour of the source is one of the 22, so the lookup missed nothing
    unmappedColours: [...unmappedColours],
    passthrough: coatFrames.for(source, cfg.coat) === source,
    framesBuilt: coatFrames.built,
    ok: mismatchedPixels === 0 && unexpectedColors.size === 0 && outlineChanged === 0 &&
      structuralChanged === 0 && unmappedColours.size === 0 &&
      alphaValues.size > 0 && [...alphaValues].every((a) => a === 255) &&
      passthroughMatchesCoat(cfg.coat, coatFrames.for(source, cfg.coat) === source),
  };
}

function passthroughMatchesCoat(coat: PetConfig['coat'], passthrough: boolean): boolean {
  return coat === 'calico' ? passthrough : !passthrough;
}

function publishDiagnostics(): void {
  window.__petDiag = {
    ready: true,
    error: null,
    sprites: atlas.anims.size,
    anims: [...atlas.anims.keys()],
    canvas: { w: canvas.width, h: canvas.height },
    css: { w: pet.spriteW, h: pet.spriteH },
    scale: pet.scale,
    paused: cfg.paused,
    active: activityActive,
    powerSaving,
    motionHz: powerSaving ? 30 : 60,
    loopCount,
    activityResets,
    mode: pet.mode,
    speed: Math.round(petSpeed),
    /** which sequence is actually on screen, and whether it is held or transient */
    anim: { active: anim.active().label, override: anim.ch.override, persistent: anim.ch.persistent === true },
    pos: { x: Math.round(pet.visualX), y: Math.round(pet.visualY), ground: pet.onGround },
    facing: pet.facing,
    roamSpeed: pet.roamSpeed,
    hitBox: {
      x: Math.round(pet.visualX - pet.spriteW / 2),
      y: Math.round(pet.visualY - pet.spriteH),
      w: Math.round(pet.spriteW),
      h: Math.round(pet.spriteH),
    },
    windowRect: { ...windowRect },
    windowMoved: { count: windowMovedCount, last: { ...lastWindowMoved } },
    input: { ...inputStats },
    follow: {
      cursor: { x: Math.round(cursor.x), y: Math.round(cursor.y) },
      cursorAgeMs: Math.round(performance.now() - lastCursorSeen),
      pointer: { x: Math.round(pointer.x), y: Math.round(pointer.y) },
      idleMs: Math.round(performance.now() - lastPointerMove),
      target: cfg.mode === 'follow' && haveCursor ? Math.round(cursor.x) : Math.round(pointer.x),
      hover: Math.round(pet.hover),
      drawY: Math.round(pet.drawY),
      chasing: pet.chasing,
    },
    wander: pet.wanderDebug,
    dialogue: {
      ...dialogueStats,
      randomScheduled: idle.chatterScheduled,
      enabled: cfg.bubblesEnabled,
      randomEnabled: cfg.randomChatter,
    },
    natural: naturalDiag(),
    coat: { current: cfg.coat, framesBuilt: coatFrames.built },
    companion: companionDiag(),
    trace: trace.slice(-40),
    diagFrames,
    shape: { rectangles: shapeRectCount, revision: shapeRevision },
    perf: { ...perfStats },
  };
}

// ---------------------------------------------------------------------------

boot().catch((err) => {
  console.error('[pet] 启动失败:', err);
  window.pet.reportError(err instanceof Error ? err.stack ?? err.message : String(err));
  document.title = '桌宠启动失败';
});
