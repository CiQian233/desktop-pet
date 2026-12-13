import { BrowserWindow, powerMonitor, screen, type Menu, type MenuItemConstructorOptions, type Point, type Rectangle } from 'electron';
import { writeFileSync } from 'node:fs';

import type { ConfigStore, PetCoat, PetConfig, PetScale } from './config';
import { runSettingsProbe } from './settings-probe';
import type { CompanionAction, CompanionCue, CompanionSnapshot } from '../shared/ipc';
import type { ForegroundReport, PresenceReason } from './fullscreen-policy';

export interface SmokeDiag {
  ready: boolean;
  canvas: { w: number; h: number };
  css: { w: number; h: number };
  scale: number;
  paused: boolean;
  mode: string;
  pos: { x: number; y: number; ground: boolean };
  hitBox: { x: number; y: number; w: number; h: number } | null;
  input?: Record<string, unknown>;
}

export interface ProbeContext {
  getWin(): BrowserWindow | null;
  store: ConfigStore;
  activeArea(): Rectangle;
  spriteSize(scale: PetScale): { w: number; h: number };
  moveWindowToAnchor(x: number, y: number, seq?: number): void;
  currentWindowRect(): Rectangle;
  openSettingsWindow(): BrowserWindow;
  openContextMenu(): Menu | null;
  ensureBubbleWindow(): BrowserWindow;
  patch(part: Partial<PetConfig>): PetConfig;
  togglePetVisibility(): void;
  applyPowerSaving(enabled: boolean): void;
  refreshPowerSaving(): void;
  hideBubble(): void;
  autostartMatches(enabled: boolean): boolean;
  applyAutostart(enabled: boolean): void;
  handleDisplayChange(): void;
  clampAnchorToArea(x: number, y: number, area: Rectangle, scale: PetScale): Point;
  isManuallyHidden(): boolean;
  isCursorPolling(): boolean;
  setScreenLocked(value: boolean): void;
  getRendererRecoveryAttempts(): number;
  getShapeSnapshot(): {
    version: number;
    rects: Rectangle[];
    stats: { updates: number; errors: number; rectangles: number };
  };
  getMoveStats(): { requested: number; sent: number; deduped: number; last: { x: number; y: number } };
  getCursorStats(): { polls: number; sent: number; skipped: number };
  spriteNative: { w: number; h: number };
  windowPad: number;
  naturalActionKeys: string[];
  testProbe: string;
  logFile: string;
  // v1.1: the companion timers and the full-screen auto-hide
  companion: {
    snapshot(): CompanionSnapshot;
    action(action: CompanionAction): CompanionSnapshot;
    /** move the companion clocks forward at once */
    advance(ms: number): void;
    pendingCue(): CompanionCue | null;
  };
  fullscreen: {
    /** feed a sample as if the detector had reported it */
    simulate(hit: boolean): void;
    /** the acting is over: the real detector's answers decide again */
    unsimulate(): void;
    covering(): boolean;
    polling(): boolean;
    helperPid(): number | null;
    lastHelperPid(): number | null;
    helperAlive(): boolean;
    whenHelperGone(): Promise<void>;
    samples(): ForegroundReport[];
    /** detector answers so far, right or wrong */
    sampleCount(): number;
  };
  presence: {
    reason(): PresenceReason;
    activityActive(): boolean;
    refresh(): void;
    trayTooltip(): string;
  };
  /** the tray / context menu as plain items, built for right now and shown to nobody */
  menuTemplate(): MenuItemConstructorOptions[];
}

/** what the renderer's coat audit answers */
interface CoatAuditReport {
  coat: string;
  frame: string;
  facing: number;
  scale: number;
  nativeWidth: number;
  nativeHeight: number;
  mismatchedPixels: number;
  stalePixels: number;
  missingPixels: number;
  changedPixels: number;
  recolouredPixels: number;
  alphaValues: number[];
  unexpectedColors: number[];
  outlineChanged: number;
  structuralChanged: number;
  unmappedColours: number[];
  passthrough: boolean;
  framesBuilt: number;
  ok: boolean;
}

/** one menu item with its submenu already flattened away */
interface ProbeMenuItem {
  label?: string;
  type?: string;
  checked?: boolean;
  enabled?: boolean;
  submenu?: ProbeMenuItem[];
  click?: () => void;
}

/** every item of a menu template, submenus included, in reading order */
function menuItems(context: ProbeContext): ProbeMenuItem[] {
  const walk = (items: ProbeMenuItem[]): ProbeMenuItem[] =>
    items.flatMap((item) => [item, ...walk(item.submenu ?? [])]);
  return walk(context.menuTemplate() as unknown as ProbeMenuItem[]);
}

export async function runProbe(diag: SmokeDiag, ctx: ProbeContext): Promise<Record<string, unknown>> {
  const {
    store,
    activeArea,
    spriteSize,
    moveWindowToAnchor,
    currentWindowRect,
    openSettingsWindow,
    ensureBubbleWindow,
    patch,
    togglePetVisibility,
    applyPowerSaving,
    refreshPowerSaving,
    hideBubble,
    autostartMatches,
    applyAutostart,
    spriteNative: SPRITE_NATIVE,
    windowPad: WINDOW_PAD,
    naturalActionKeys: NATURAL_ACTION_KEYS,
    testProbe: TEST_PROBE,
    logFile: LOG_FILE,
  } = ctx;
  const win = ctx.getWin();
  /**
   * Evaluate a snippet in the renderer.
   *
   * Two shapes are accepted:
   *   * a plain expression or statement list -- `js('window.__petDiag ?? null')`,
   *     `js('window.__petTrace = true;')`
   *   * a FUNCTION expression, which is called with `arg` -- `js('(P) => { ... }', { ... })`
   *
   * All probe snippets are written in the function form, so they can take
   * parameters. Guessing the shape from punctuation was tried and got it wrong
   * for `(() => { ... })()` snippets, so the rule is now positional and simple.
   */
  const js = (expr: string, arg?: unknown) => {
    const trimmed = expr.trimStart();
    const isFunction =
      trimmed.startsWith('async ') || trimmed.startsWith('(') || trimmed.startsWith('function');
    let source: string;
    if (isFunction) {
      source = `(${expr})(${JSON.stringify(arg ?? null)})`;
    } else if (expr.includes(';')) {
      source = `(() => { ${expr} })()`;            // statement list
    } else {
      source = `(${expr})`;                        // plain expression
    }
    return win!.webContents.executeJavaScript(source, true).catch((err: unknown) => {
      throw new Error(`js() failed for ${expr.trim().slice(0, 70)}: ${String(err)}`);
    });
  };

  // "drag": exercise the renderer's real drag path through its test hook.
  // Synthesised DOM events are unreliable (the sandboxed renderer runs
  // executeJavaScript in a world whose events never reach the page listeners).
  if (TEST_PROBE === 'drag') {
    // the renderer's drag API takes SCREEN coordinates, and the pet's world
    // position is what the diagnostic reports
    const spriteH = SPRITE_NATIVE.h * store.all().scale;
    const from = { x: diag.pos.x, y: diag.pos.y - Math.round(spriteH / 2) };
    const to = { x: diag.pos.x - 120, y: diag.pos.y - 150 };
    const sent = (await js(`(() => {
      const t = window.__petTest;
      if (!t) return { hook: false };
      const before = t.info().pet;
      const hitAtFrom = t.hitTest(${from.x}, ${from.y});
      const started = t.beginDrag(${from.x}, ${from.y});
      t.updateDrag(${to.x}, ${to.y});
      t.updateDrag(${to.x + 8}, ${to.y + 8});
      const during = t.info().pet;
      t.finishDrag();
      return { hook: true, hitAtFrom, started, before, during, expectedX: ${to.x + 8} };
    })`)) as {
      hook?: boolean; hitAtFrom?: boolean; started?: boolean;
      before?: { x: number; y: number }; during?: { x: number; y: number };
      expectedX?: number;
    };
    console.log('[probe] drag call:', JSON.stringify(sent));
    const dx = Math.round((sent.during?.x ?? 0) - (sent.before?.x ?? 0));
    const dy = Math.round((sent.during?.y ?? 0) - (sent.before?.y ?? 0));
    return {
      drag: {
        hook: sent.hook === true,
        hitAtFrom: sent.hitAtFrom === true,
        started: sent.started === true,
        moved: Math.abs(dx) > 10 || Math.abs(dy) > 10,
        // the pet must land where it was dropped, in SCREEN space
        landedAt: sent.during ? Math.abs(sent.during.x - (sent.expectedX ?? 0)) < 20 : false,
        dx,
        dy,
      },
    };
  }

  // "window": the window must track the pet and just contain it. This is what
  // makes clicks land on the cat without any click-through machinery.
  if (TEST_PROBE === 'window') {
    const bounds = win!.getContentBounds();
    const s = spriteSize(store.all().scale);
    return {
      windowCheck: {
        bounds,
        sprite: s,
        pads: {
          left: Math.round(bounds.width - s.w),
          top: Math.round(bounds.height - s.h),
        },
        // window should be sprite + 2*PAD with a small tolerance
        sizedRight:
          Math.abs(bounds.width - (s.w + WINDOW_PAD * 2)) <= 1 &&
          Math.abs(bounds.height - (s.h + WINDOW_PAD * 2)) <= 1,
      },
    };
  }

  // "smooth": record the window's position over a couple of seconds of motion.
  // A healthy walk/drag produces a monotonic-ish path; twitching shows up as
  // the direction reversing many times.
  if (TEST_PROBE === 'smooth') {
    const samples: number[] = [];
    const ySamples: number[] = [];
    const timer = setInterval(() => {
      const b = win?.getContentBounds();
      if (b) {
        samples.push(b.x);
        ySamples.push(b.y);
      }
    }, 16);
    // Sample long enough to include at least one roam leg even when the pet
    // starts a rest period; 2.6s could contain no movement at all.
    await js('window.__petTest && window.__petTest.info()');
    await new Promise((r) => setTimeout(r, 3800));
    clearInterval(timer);

    let flipsX = 0;
    let flipsY = 0;
    let maxStepX = 0;
    let maxStepY = 0;
    let pathX = 0;          // total horizontal distance travelled
    let pathY = 0;          // total vertical distance travelled
    const movingStepsX: number[] = [];
    const movingStepsY: number[] = [];
    for (let i = 2; i < samples.length; i++) {
      const d1 = samples[i - 1] - samples[i - 2];
      const d2 = samples[i] - samples[i - 1];
      if (d1 !== 0 || d2 !== 0) {
        if (Math.sign(d1) !== 0 && Math.sign(d2) !== 0 && Math.sign(d1) !== Math.sign(d2)) flipsX++;
      }
      maxStepX = Math.max(maxStepX, Math.abs(d2));
      pathX += Math.abs(d2);
      if (d2 !== 0) movingStepsX.push(Math.abs(d2));
    }
    for (let i = 2; i < ySamples.length; i++) {
      const d1 = ySamples[i - 1] - ySamples[i - 2];
      const d2 = ySamples[i] - ySamples[i - 1];
      if (Math.sign(d1) !== 0 && Math.sign(d2) !== 0 && Math.sign(d1) !== Math.sign(d2)) flipsY++;
      maxStepY = Math.max(maxStepY, Math.abs(d2));
      pathY += Math.abs(d2);
      if (d2 !== 0) movingStepsY.push(Math.abs(d2));
    }
    // a little back-and-forth is normal (the pet can turn around); dozens of
    // direction changes per second would be a feedback loop. The step limit
    // allows the dead-zone re-centre, which is a deliberate single jump.
    //
    // roam is allowed a much bigger VERTICAL step on purpose: hopping up to a
    // higher spot moves the cat (and its window) fast for a moment. The signal
    // that matters is direction reversals, not the size of a deliberate hop.
    const roamMode = store.all().mode === 'roam';
    const stepLimitY = roamMode ? 320 : 70;
    const median = (xs: number[]) => {
      if (!xs.length) return 0;
      const sorted = xs.slice().sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    return {
      smooth: {
        samples: samples.length,
        firstX: samples[0],
        lastX: samples[samples.length - 1],
        spanX: Math.max(...samples) - Math.min(...samples),
        spanY: Math.max(...ySamples) - Math.min(...ySamples),
        // total distance travelled, not just the displacement: roam legitimately
        // stands still for 0.5-1.6s between destinations, and a rest that lands
        // inside the sample window made spanX read 2px and look like "not moving"
        pathX,
        pathY,
        flipsX,
        flipsY,
        maxStepX,
        maxStepY,
        // Steps over zero only: a resting pet contributes 0px samples and
        // would otherwise make any batch size look like a small median.
        medianStepX: median(movingStepsX),
        medianStepY: median(movingStepsY),
        stepLimitY,
        ok: flipsX <= 8 && flipsY <= 8 && maxStepX <= 70 && maxStepY <= stepLimitY,
      },
    };
  }
  // "dragpath": simulate a continuous drag and record where the pet and the
  // window end up after each step. A feedback loop shows up as the pet moving
  // by much more (or in the opposite direction) than the pointer did.
  if (TEST_PROBE === 'dragpath') {
    const spriteH = SPRITE_NATIVE.h * store.all().scale;
    // Hosted Windows runners can have a 1024x720 (or smaller) work area. The
    // old hard-coded 1280,900 setup clamped the cat to the right edge, so the
    // measured rightward drag correctly stayed clamped and the probe failed.
    const area = activeArea();
    const targetX = area.x + Math.round(area.width / 2);
    const targetY = area.y + Math.round(area.height / 2);
    const res = (await js(`(() => {
      const t = window.__petTest;
      if (!t) return null;
      const halfH = Math.round(${spriteH} / 2);
      // Place the pet in the MIDDLE of the work area first. Two reasons:
      // starting near the right edge made it hit the edge clamp after ~50px, so
      // the "1:1 tracking" assertion failed for the wrong reason; and moving it
      // requires a real drag, because updateDrag() is a no-op unless a drag is
      // in progress.
      t.beginDrag(t.info().pet.x, t.info().pet.y - halfH);
      const placed = t.hitTest(${targetX}, ${targetY} - halfH);
      t.updateDrag(${targetX}, ${targetY});
      t.finishDrag();
      const info0 = t.info();
      const startX = info0.pet.x;
      const startY = info0.pet.y - halfH;
      const started = t.beginDrag(startX, startY);
      const path = [];
      let px = startX;
      let py = startY;
      // 12 steps of 8px to the right, like a slow mouse drag
      for (let i = 0; i < 12; i++) {
        px += 8;
        t.updateDrag(px, py);
        const now = t.info();
        path.push({
          pointer: px,
          petX: Math.round(now.pet.x * 100) / 100,
          localX: Math.round(now.local.x * 100) / 100,
          winX: now.windowRect.x,
        });
      }
      const during = t.info().pet;
      t.finishDrag();
      return { placed, started, startX, path, during, dpr: window.devicePixelRatio };
    })`)) as null | {
      placed: boolean;
      started: boolean;
      startX: number;
      path: Array<{ pointer: number; petX: number; localX: number; winX: number }>;
      during: { x: number; y: number };
      dpr: number;
    };
    if (!res) return { dragPath: { ok: false, reason: 'no test hook' } };

    // the pet should track the pointer 1:1: total pet movement == total pointer movement
    const pointerDelta = res.path[res.path.length - 1].pointer - res.startX;
    const petDelta = res.path[res.path.length - 1].petX - res.startX;
    const winDelta = res.path[res.path.length - 1].winX - res.path[0].winX;
    // and every step should move forward, never backwards
    let backSteps = 0;
    for (let i = 1; i < res.path.length; i++) {
      if (res.path[i].petX < res.path[i - 1].petX - 0.01) backSteps++;
    }
    return {
      dragPath: {
        placed: res.placed,
        started: res.started,
        dpr: res.dpr,
        startX: Math.round(res.startX),
        pointerDelta,
        petDelta,
        winDelta,
        backSteps,
        ok:
          res.started &&
          Math.abs(petDelta - pointerDelta) <= 2 &&
          backSteps === 0,
        path: res.path,
      },
    };
  }

  // "inputreport": snapshot the renderer's input counters. Run it manually while
  // a human (or another process) drives the real cursor; that is the only
  // end-to-end check of Windows' event delivery.
  if (TEST_PROBE === 'inputreport') {
    const read = async () =>
      ((await js('window.__petDiag ?? null')) as (SmokeDiag & { input?: Record<string, number> }) | null)
        ?.input ?? {};
    const before = await read();
    await new Promise((r) => setTimeout(r, 9000));
    const after = await read();
    const petAfter = (await js('(window.__petDiag && window.__petDiag.pos) || null')) as
      | { x: number; y: number }
      | null;
    const petMoved = petAfter ? Math.round(petAfter.x - diag.pos.x) : 0;
    const report = {
      gotDown: (after.down ?? 0) > (before.down ?? 0),
      gotUp: (after.up ?? 0) > (before.up ?? 0),
      gotMove: (after.move ?? 0) > (before.move ?? 0),
      dragStarted: (after.dragStarts ?? 0) > (before.dragStarts ?? 0),
      pats: (after.hit ?? 0) > (before.hit ?? 0),
      petMoved,
      backSteps: 0,
      before,
      after,
    };
    return { inputReport: report };
  }

  // "follow": the pet must chase the cursor anywhere on the desktop, in TWO
  // dimensions. Restricting it to the region its own window covers was one bug
  // (horizontal only); pinning `y` to the ground line was another, so the cat
  // could not be brought down to the bottom of the screen.
  if (TEST_PROBE === 'follow') {
    const area = activeArea();
    const realGet = screen.getCursorScreenPoint.bind(screen);
    const targets = [
      { x: area.x + 220, y: area.y + Math.round(area.height * 0.25), label: 'top left' },
      { x: area.x + area.width - 220, y: area.y + Math.round(area.height * 0.7), label: 'lower right' },
      { x: area.x + Math.round(area.width / 2), y: area.y + Math.round(area.height * 0.2), label: 'top centre' },
    ];
    const legs: Array<Record<string, unknown>> = [];
    // follow aims the sprite's CENTRE at the cursor; info().pet reports the
    // sprite's BOTTOM edge, so compare against the centre
    const halfH = (SPRITE_NATIVE.h * store.all().scale) / 2;

    for (const target of targets) {
      const fake = () => ({ x: target.x, y: target.y });
      (screen as unknown as { getCursorScreenPoint: () => { x: number; y: number } })
        .getCursorScreenPoint = fake;
      // poll until it arrives (or give up). This is generous on purpose: the
      // worst leg is a full diagonal (~2300px at 230px/s) and the harness window
      // is shared with whatever else is running.
      const deadline = Date.now() + 40000;
      let info = { pet: { x: 0, y: 0 } } as { pet: { x: number; y: number } };
      let reached = false;
      let centre = 0;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
        info = (await js('window.__petTest.info()')) as { pet: { x: number; y: number } };
        centre = info.pet.y - halfH;
        if (Math.hypot(info.pet.x - target.x, centre - target.y) < 40) {
          reached = true;
          break;
        }
      }
      legs.push({
        label: target.label,
        targetX: target.x,
        targetY: target.y,
        petX: Math.round(info.pet.x),
        petBottomY: Math.round(info.pet.y),
        petCentreY: Math.round(centre),
        error: Math.round(Math.hypot(info.pet.x - target.x, centre - target.y)),
        reached,
      });
    }

    (screen as unknown as { getCursorScreenPoint: () => { x: number; y: number } })
      .getCursorScreenPoint = realGet;

    return {
      followCheck: {
        legs,
        ok: legs.every((l) => l.reached === true),
        windowBounds: win!.getContentBounds(),
      },
    };
  }

  // "followtrace": pin the fake cursor to ONE place and record what the renderer
  // actually chases. Reading the target back tells us whether the global cursor
  // feed reaches the renderer at all.
  if (TEST_PROBE === 'followtrace') {
    const area = activeArea();
    const realGet = screen.getCursorScreenPoint.bind(screen);
    // PET_TRACE_TARGET='x,y' pins the simulated cursor somewhere specific
    const raw = process.env.PET_TRACE_TARGET ?? '';
    const parts = raw.split(',').map((v) => Number(v.trim()));
    const target =
      parts.length === 2 && parts.every((v) => Number.isFinite(v))
        ? { x: parts[0], y: parts[1] }
        : { x: area.x + 400, y: area.y + area.height - 60 };
    (screen as unknown as { getCursorScreenPoint: () => { x: number; y: number } })
      .getCursorScreenPoint = () => target;
    await js('window.__petTrace = true');
    const samples: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 400));
      const d = (await js('window.__petDiag ?? null')) as
        | { follow?: unknown; trace?: unknown[]; pos?: unknown }
        | null;
      samples.push({ pos: d?.pos, follow: d?.follow });
    }
    (screen as unknown as { getCursorScreenPoint: () => { x: number; y: number } })
      .getCursorScreenPoint = realGet;
    const last = (await js('window.__petDiag.trace ?? []')) as unknown[];
    return { followTrace: { target, cursorStats: ctx.getCursorStats(), samples, trace: last } };
  }

  // "chase": call the controller's follow step directly and report the delta, so
  // a pinned hover can be told apart from "the loop never calls chase".
  if (TEST_PROBE === 'chase') {
    const res = (await js(`(() => {
      const t = window.__petTest;
      if (!t || !t.stepChase) return null;
      const a = t.stepChase(900, 300, 0.05);
      const b = t.stepChase(900, 300, 0.05);
      return { first: a, second: b, info: t.info() };
    })`)) as unknown;
    return { chaseProbe: res };
  }

  // "domtarget": the canvas must actually be hit-testable. With
  // `pointer-events: none` on it, pointer events never target it and dragging
  // silently stops working -- a CSS regression that logic-level probes miss.
  if (TEST_PROBE === 'domtarget') {
    const res = (await js(`(() => {
      const c = document.getElementById('pet');
      const r = c.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const cs = getComputedStyle(c);
      return {
        canvasRect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        pointerEvents: cs.pointerEvents,
        hitTag: hit ? hit.tagName.toLowerCase() : null,
        hitIsCanvas: hit === c,
        // a dispatched pointerdown on the canvas must bubble to the window
        // listener that starts a drag
        bubbled: (() => {
          let seen = false;
          const probe = () => { seen = true; };
          window.addEventListener('pointerdown', probe);
          c.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
            screenX: r.left + r.width / 2,
            screenY: r.top + r.height / 2,
            button: 0,
          }));
          window.removeEventListener('pointerdown', probe);
          return seen;
        })(),
      };
    })`)) as {
      canvasRect: { x: number; y: number; w: number; h: number };
      pointerEvents: string;
      hitTag: string | null;
      hitIsCanvas: boolean;
      bubbled: boolean;
    };
    return {
      domTarget: {
        ...res,
        ok: res.hitIsCanvas && res.bubbled && res.pointerEvents !== 'none',
      },
    };
  }

  // "dragprobe": drive the REAL pointer path (pointerdown/move/up on the DOM),
  // not the renderer's test hook. The hook only proves the drag maths; it says
  // nothing about whether events reach the page, whether the grab offset is
  // right, or whether the drag survives the pointer leaving the small window --
  // which is exactly how "long-press and move the cat" broke.
  if (TEST_PROBE === 'dragprobe') {
    const halfH = Math.round((SPRITE_NATIVE.h * store.all().scale) / 2);
    const res = (await js(`(async (P) => {
      const t = window.__petTest;
      if (!t) return { hook: false };
      const r0 = t.info().windowRect;
      // Screen coordinates are authoritative. Deliberately give pointermove a
      // wrong clientX, simulating the synthetic mouse events Windows emits when
      // the window moves underneath a stationary cursor. A client-coordinate
      // implementation would drift by this offset; screenX must ignore it.
      const ev = (type, sx, sy, buttons, button) => {
        const r = t.info().windowRect;
        window.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
          isPrimary: true, button: button, buttons: buttons,
          clientX: sx - r.x + (type === 'pointermove' ? 240 : 0),
          clientY: sy - r.y,
          screenX: sx, screenY: sy,
        }));
      };
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

      // Park the cat inside the legal band with a real drag, grabbing it by the
      // head (the mask rejects points that are not solidly on the cat -- the
      // bottom-centre of a sitting cat is tail/background, so that grab failed).
      const parkY = P.area.y + Math.round((P.area.height - P.spriteH) / 2);
      const x0 = t.info().pet;
      // drag 1: pull it left, well clear of the right-hand clamp (a +150px leg
      // would otherwise hit the wall at 2446 and be clamped)
      t.beginDrag(x0.x, x0.y - P.halfH);
      t.updateDrag(P.area.x + Math.round(P.area.width / 2), x0.y);
      t.finishDrag();
      await frame();
      // drag 2: grab it again and raise it to the middle of the legal band
      const x1 = t.info().pet;
      const grabA = { x: x1.x, y: x1.y - P.halfH };
      const startedA = t.beginDrag(grabA.x, grabA.y);
      t.updateDrag(x1.x, parkY);
      t.finishDrag();
      await frame();
      await frame();
      // Let the native window finish catching up with the setup drags before
      // the measured legs begin; otherwise a slow IPC echo from setup is
      // misreported as pointer-follow latency.
      await new Promise((resolve) => setTimeout(resolve, 250));
      let setupLag = -1;
      for (let i = 0; i < 20; i++) {
        const real = window.pet.realBounds();
        const rendered = t.info().windowRect;
        setupLag = real ? Math.round(Math.hypot(real.x - rendered.x, real.y - rendered.y)) : -1;
        if (setupLag >= 0 && setupLag <= 2) break;
        await frame();
      }
      const mid = t.info().pet;
      const down = { x: mid.x, y: mid.y - P.halfH };
      const hitAtStart = t.hitTest(down.x, down.y);
      const startedB = t.beginDrag(down.x, down.y);
      const info0 = t.info();
      const parked = { x: info0.pet.x, y: info0.pet.y };

      // leg 1 doubles as the "grab point preserved" check: the offset taken at
      // pointerdown must put the cat exactly where the pointer went
      const p1 = { x: down.x - 300, y: down.y + 60 };
      const expect1 = { x: parked.x - 300, y: parked.y + 60 };
      const p2 = { x: down.x - 160, y: down.y - 90 };
      const p3 = { x: down.x + 150, y: down.y + 30 };
      const expect3 = { x: parked.x + 150, y: parked.y + 30 };
      ev('pointerdown', down.x, down.y, 1, 0);
      const afterDown = t.info();

      // Each leg reports the renderer's window rect AND asks the main process for
      // the real window bounds in the same turn, so "how far behind is the window"
      // is measured at one instant. Comparing samples taken at different moments
      // just measures how far the pet travelled, not the lag.
      const leg = async (x, y) => {
        ev('pointermove', x, y, 1, -1);
        // Compare the ACTUAL native origin with the origin the pet's current
        // position requires. The renderer's windowRect cache deliberately waits
        // for the real echo (drawing must not lead the native window), so
        // comparing against that cache would measure IPC latency, not whether
        // the visible pet is following the pointer.
        const started = performance.now();
        let r = null;
        let info = t.info();
        let expectedX = 0;
        let expectedY = 0;
        let lag = -1;
        // The app updates the window at 60Hz, while rAF can run at 165Hz. A
        // measurement after "two rAFs" can therefore legitimately precede the
        // next app tick. Poll until the window has settled, and assert that it
        // settles within a few 60Hz frames rather than immediately.
        for (let i = 0; i < 20; i++) {
          r = window.pet.realBounds();
          info = t.info();
          expectedX = Math.round(info.pet.x - P.pad - (P.nativeW * info.pet.scale) / 2);
          expectedY = Math.round(info.pet.y - P.pad - P.nativeH * info.pet.scale);
          lag = r ? Math.round(Math.hypot(r.x - expectedX, r.y - expectedY)) : -1;
          if (lag >= 0 && lag <= 2) break;
          if (performance.now() - started > 120) break;
          await frame();
        }
        return {
          lag,
          settleMs: Math.round(performance.now() - started),
          info,
          actual: r ? { x: r.x, y: r.y } : null,
          expected: { x: expectedX, y: expectedY },
          rendered: { x: info.windowRect.x, y: info.windowRect.y },
        };
      };
      const farLeg = await leg(p1.x, p1.y);
      const afterFar = farLeg.info;
      const midLeg = await leg(p2.x, p2.y);
      const afterMid = midLeg.info;
      const thirdLeg = await leg(p3.x, p3.y);
      const afterThird = thirdLeg.info;
      const lagSamples = [farLeg.lag, midLeg.lag, thirdLeg.lag];
      const settleSamples = [farLeg.settleMs, midLeg.settleMs, thirdLeg.settleMs];
      const lagDetail = [farLeg, midLeg, thirdLeg].map((x) => ({
        lag: x.lag,
        settleMs: x.settleMs,
        actual: x.actual,
        expected: x.expected,
        rendered: x.rendered,
      }));

      // release with NO pointerup delivered: the render-loop watchdog must end
      // the drag, otherwise the pet goes deaf until it restarts
      const stuckAfterRelease = await new Promise((r) => setTimeout(() => r(t.info().dragging), 1900));
      const afterWatchdog = t.info();
      ev('pointerup', p2.x, p2.y, 0, 0);
      await frame();
      const afterUp = t.info();

      // a small press must still count as a pat, not a drag
      const click = { x: afterUp.pet.x, y: afterUp.pet.y - P.halfH };
      ev('pointerdown', click.x, click.y, 1, 0);
      ev('pointerup', click.x + 2, click.y + 2, 0, 0);
      const afterClick = t.info();

      return {
        hook: true, hitAtStart, down, p1, p2, p3, park: parked, expect3, win0: r0,
        lagSamples, settleSamples, lagDetail, setupLag,
        parkSteps: { startedA, grabA, startedB, mid },
        afterDown: { dragging: afterDown.dragging, offset: afterDown.offset },
        afterFar: { dragging: afterFar.dragging, pet: afterFar.pet, facing: afterFar.facing },
        afterMid: { dragging: afterMid.dragging, pet: afterMid.pet, facing: afterMid.facing },
        afterThird: { dragging: afterThird.dragging, pet: afterThird.pet, facing: afterThird.facing },
        stuckAfterRelease,
        afterWatchdog: { dragging: afterWatchdog.dragging, pet: afterWatchdog.pet },
        afterUp: { dragging: afterUp.dragging, pet: afterUp.pet },
        afterClick: { stats: afterClick.stats },
      };
    })`, {
      halfH,
      park: { x: 2400, y: 900 },
      area: activeArea(),
      spriteH: SPRITE_NATIVE.h * store.all().scale,
      nativeW: SPRITE_NATIVE.w,
      nativeH: SPRITE_NATIVE.h,
      pad: WINDOW_PAD,
    })) as null | Record<string, unknown>;

    if (!res) return { dragProbe: { ok: false, reason: 'no test hook' } };
    const far = (res.afterFar ?? {}) as { pet?: { x: number; y: number } };
    const mid = (res.afterMid ?? {}) as { pet?: { x: number; y: number } };
    const third = (res.afterThird ?? {}) as { pet?: { x: number; y: number } };
    const up = (res.afterUp ?? {}) as { pet?: { x: number; y: number } };
    const p1 = res.p1 as { x: number; y: number };
    const p2 = res.p2 as { x: number; y: number };
    const down = res.down as { x: number; y: number };
    const park = res.park as { x: number; y: number };
    /**
     * The grab offset is taken once, at mouse-down, so after the pointer has
     * moved by (to - down) the cat must sit exactly there.
     *
     * Comparing the pet's world position with the pointer's SCREEN position
     * instead is what made an earlier version of this probe report a phantom
     * 102px error: the window moves to follow the cat, so the same screen point
     * is a different world point once the window has moved.
     */
    const errAt = (got: { x: number; y: number } | undefined, to: { x: number; y: number }) => {
      if (!got) return -1;
      const wantX = park.x + (to.x - down.x);
      const wantY = park.y + (to.y - down.y);
      return Math.round(Math.hypot(got.x - wantX, got.y - wantY));
    };
    const near = (d: number) => d >= 0 && d < 8;
    const errFirst = errAt(far.pet, p1);
    const errSecond = errAt(mid.pet, p2);
    // the third leg is asserted in ABSOLUTE terms, so a wrong grab offset cannot
    // be cancelled out by a matching baseline
    const expect3 = res.expect3 as { x: number; y: number };
    const errThird = third.pet
      ? Math.round(Math.hypot(third.pet.x - expect3.x, third.pet.y - expect3.y))
      : -1;
    const stuck = res.stuckAfterRelease as boolean;
    const lagSamples = (res.lagSamples as number[] | undefined) ?? [];
    const settleSamples = (res.settleSamples as number[] | undefined) ?? [];
    const dragWindowDrift = lagSamples.length ? Math.max(...lagSamples) : -1;
    const dragWindowSettleMs = settleSamples.length ? Math.max(...settleSamples) : -1;
    const droppedAtY = (res.afterWatchdog as { pet?: { y: number } })?.pet?.y ?? 0;
    const finalY = up.pet ? up.pet.y : 0;
    return {
      dragProbe: {
        ...res,
        errFirstMove: errFirst,
        errSecondMove: errSecond,
        errThirdMove: errThird,
        dropToGroundBy: Math.round(finalY - droppedAtY),
        gotToFirstMove: near(errFirst),
        gotToSecondMove: near(errSecond),
        gotToThirdMove: near(errThird),
        releasedCleanly: (res.afterWatchdog as { dragging?: boolean })?.dragging === false,
        pettedAfter: ((res.afterClick as { stats?: { hit?: number } })?.stats?.hit ?? 0) > 0,
        // The cat must LOOK the way it is being pulled: leg 1 drags left, leg 2
        // right, leg 3 right again. `facing` is the value the renderer uses to
        // mirror the artwork, and the artwork faces left, so -1 must mean left.
        // (The mirroring itself is verified against the art in
        // tools/check_facing_metric.py: mirroring moves the row profile by 34.)
        facingFar: (far as { facing?: number })?.facing ?? null,
        facingMid: (mid as { facing?: number })?.facing ?? null,
        facingThird: (third as { facing?: number })?.facing ?? null,
        // The window must catch the cat within a few 60Hz frames while dragging.
        dragWindowDrift,
        dragWindowSettleMs,
        facingFollowsDrag:
          (far as { facing?: number })?.facing === -1 &&
          (mid as { facing?: number })?.facing === 1 &&
          (third as { facing?: number })?.facing === 1,
        // 1:1 tracking past the window edge in all three directions, no stuck
        // drag, the watchdog let go on its own, and the cat faces where it goes
        ok:
          res.hitAtStart === true &&
          near(errFirst) &&
          near(errSecond) &&
          near(errThird) &&
          stuck === false &&
          (res.afterWatchdog as { dragging?: boolean })?.dragging === false &&
          (far as { facing?: number })?.facing === -1 &&
          (mid as { facing?: number })?.facing === 1 &&
          dragWindowDrift <= 20 &&
          dragWindowSettleMs <= 50,
      },
    };
  }

  // "roam": free movement must use the WHOLE work area, not just the bottom
  // strip. Buckets the pet's height over time and reports how many vertical
  // slices of the screen it visited -- the old bottom-only wander scored 1.
  if (TEST_PROBE === 'roam') {
    await js('window.__petTrace = true');
    // 50ms samples plus the renderer's own per-frame trace: a 250ms poll can
    // easily miss every apex of a hop, which makes a climbing pet look static
    const samples: Array<{ y: number; x: number; g: boolean }> = [];
    const deadline = Date.now() + 34000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      const d = (await js('window.__petDiag ?? null')) as
        | { pos?: { x: number; y: number; ground: boolean } }
        | null;
      if (d?.pos) samples.push({ y: d.pos.y, x: d.pos.x, g: d.pos.ground });
    }
    const ys = samples.map((s) => s.y);
    const area = activeArea();
    const spriteH = SPRITE_NATIVE.h * store.all().scale;
    const top = area.y + spriteH;      // highest legal bottom edge
    const ground = area.y + area.height;
    const mid = (top + ground) / 2;
    const bucket = 150;                // px per slice, roughly one hop
    const slices = new Set<number>(ys.map((y) => Math.floor((y - top) / bucket)));
    const usedTop = Math.min(...ys);
    const usedBottom = Math.max(...ys);
    const upperHalf = ys.some((y) => y < mid);
    // how long the cat actually spent off the floor, not just a single sample
    const offFloor = ys.filter((y) => y < ground - 150).length;
    // biggest single-sample vertical move: roam is a straight-line walk now, so a
    // spike here would mean something is still launching the cat
    let maxStepY = 0;
    for (let i = 1; i < ys.length; i++) maxStepY = Math.max(maxStepY, Math.abs(ys[i] - ys[i - 1]));
    return {
      roamCheck: {
        samples: ys.length,
        legalTop: Math.round(top),
        legalBottom: Math.round(ground),
        usedTop: Math.round(usedTop),
        usedBottom: Math.round(usedBottom),
        slicesVisited: slices.size,
        slicesAvailable: Math.ceil((ground - top) / bucket),
        upperHalfVisited: upperHalf,
        offFloorSamples: offFloor,
        maxStepY,
        coverage: Math.round(((usedBottom - usedTop) / (ground - top)) * 100) / 100,
        leftGroundBy: Math.round(ground - usedTop),
        // A bottom-strip wander scores 1-2 slices and never spends time up high.
        // Real 2D roaming scores 4+ slices, spends real time off the floor, and
        // covers most of the height.
        ok: slices.size >= 4 && offFloor > 20 && ground - usedTop > 400,
      },
    };
  }

  // "speed": the roam-speed preset must actually change how fast the cat moves.
  // Reads the renderer's measured per-frame speed (max over the run, so a rest
  // pause does not drag the number down) rather than timing a wall-clock walk,
  // which keeps it short and deterministic.
  if (TEST_PROBE === 'speed') {
    const samples: number[] = [];
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const d = (await js('window.__petDiag ?? null')) as { speed?: number } | null;
      if (typeof d?.speed === 'number') samples.push(d.speed);
    }
    const peak = samples.length ? Math.max(...samples) : 0;
    return { speedCheck: { samples: samples.length, peakSpeed: peak, preset: store.all().roamSpeed } };
  }

  // "watchinput": report the renderer's pointer counters + pet position while a
  // HUMAN drives the mouse. Synthetic DOM events proved the drag math, but they
  // cannot prove that a real button press reaches the page, which is the one
  // thing left that only real input can show.
  if (TEST_PROBE === 'watchinput') {
    const seconds = Number(process.env.PET_WATCH_SECONDS ?? 25) || 25;
    console.log('[watch] please press and drag the cat now; logging every 500ms for', seconds, 's');
    const deadline = Date.now() + seconds * 1000;
    let last = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const d = (await js('window.__petDiag ?? null')) as
        | {
            pos?: { x: number; y: number };
            input?: Record<string, number | boolean | string>;
            windowRect?: { x: number; y: number };
            follow?: { cursor?: { x: number; y: number } };
          }
        | null;
      if (!d?.input) continue;
      const line = JSON.stringify({
        down: d.input.down,
        move: d.input.move,
        up: d.input.up,
        hit: d.input.hit,
        dragStarts: d.input.dragStarts,
        cancel: d.input.cancel,
        pos: d.pos,
        win: d.windowRect,
        cursor: d.follow?.cursor,
      });
      if (line !== last) {
        console.log('[watch]', line);
        last = line;
      }
    }
    console.log('[watch] done');
    return { watchInput: 'see log' };
  }

  // "stale": compare the window rectangle the RENDERER believes in against the
  // window's real bounds. Input handling converts pointer client coordinates to
  // screen coordinates with that cached rectangle, so if it lags behind a moving
  // window every hit test is off by the lag -- which would make the cat
  // "undraggable" exactly while it is walking around.
  if (TEST_PROBE === 'stale') {
    // Attach the renderer's per-frame tracing so diagnostics are published every
    // frame: without it they are snapshots up to 250ms old, which made an earlier
    // version of this probe report a drift that no longer existed.
    await js('window.__petTrace = true');
    const rows: Array<Record<string, unknown>> = [];
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const d = (await js('window.__petDiag ?? null')) as
        | {
            windowRect?: { x: number; y: number };
            pos?: { x: number; y: number };
            windowMoved?: { count: number; last: { x: number; y: number } };
          }
        | null;
      const real = win?.getContentBounds();
      if (!d?.windowRect || !real) continue;
      rows.push({
        renderer: { x: d.windowRect.x, y: d.windowRect.y },
        real: { x: real.x, y: real.y },
        dx: d.windowRect.x - real.x,
        dy: d.windowRect.y - real.y,
        moved: d.windowMoved,
        moveStats: ctx.getMoveStats(),
        pet: d.pos,
      });
    }
    const maxDx = Math.max(...rows.map((r) => Math.abs(Number(r.dx))));
    const maxDy = Math.max(...rows.map((r) => Math.abs(Number(r.dy))));
    // A drift of a frame or two is unavoidable (the window and the notification
    // are not atomic). Hundreds of pixels means the renderer is not being told
    // about moves at all, which is what made the cat ungrabbable.
    const ok = maxDx <= 60 && maxDy <= 60;
    return {
      staleCheck: {
        samples: rows.length,
        maxDriftX: maxDx,
        maxDriftY: maxDy,
        limit: 60,
        ok,
        worst: rows.slice().sort((a, b) => Math.abs(Number(b.dy)) - Math.abs(Number(a.dy)))[0],
        sample: rows.slice(0, 6),
      },
    };
  }

  // "carry": dragging must hold the carried pose for the WHOLE drag, then let it
  // go. As a transient the pose expired after ~0.3s and the cat sat down while
  // still being carried.
  if (TEST_PROBE === 'carry') {
    // Read the animator LIVE. window.__petDiag is only published every 250ms and
    // only while a probe is attached, so a snapshot taken during a drag describes
    // a moment that may already be gone -- which made this probe report "no pose"
    // while the transition history showed the pose was held the whole time.
    const diag = async () =>
      (await js(`(() => {
        const s = window.__petTest.animState();
        return { active: s.channel, override: s.override, persistent: s.persistent, dragging: s.dragging };
      })`)) as { active: string; override: string | null; persistent: boolean; dragging: boolean } | null;
    const idle = await diag();
    // Keep feeding move events while the drag is held: without them the 1.5s
    // watchdog (correctly) ends the drag and releases the pose.
    await js(`(async (P) => {
      const t = window.__petTest;
      const info = t.info();
      const grab = { x: info.pet.x, y: info.pet.y - P.halfH };
      window.__carryStarted = t.beginDrag(grab.x, grab.y);
      let i = 0;
      window.__carryTimer = setInterval(() => {
        i += 1;
        t.updateDrag(grab.x + 12 * i, grab.y - 6 * i);
      }, 300);
      t.updateDrag(grab.x + 60, grab.y - 120);
      return window.__carryStarted;
    })`, { halfH: Math.round((SPRITE_NATIVE.h * store.all().scale) / 2) });
    // well past the length of the animation itself (6 frames @ 3.4fps ≈ 1.8s)
    await new Promise((r) => setTimeout(r, 2600));
    const held = await diag();
    await js('clearInterval(window.__carryTimer); window.__petTest.finishDrag();');
    // diagnostics are published every 250ms, so leave room for a fresh snapshot
    await new Promise((r) => setTimeout(r, 600));
    const released = await diag();
    const started = (await js('window.__carryStarted === true')) as boolean;
    const animState = (await js('window.__petTest.animState()')) as unknown;
    return {
      carryCheck: {
        started,
        idle,
        held,
        released,
        animState,
        // the pose must still be up 2.6s into the drag, and gone after release
        ok:
          started === true &&
          held?.override === 'carry' &&
          held.persistent === true &&
          released?.override !== 'carry',
      },
    };
  }

  // "gait": the walk animation must follow real locomotion, not merely the
  // selected mode. Regression guard for the cat walking in place during a roam
  // rest (and after follow has already arrived).
  if (TEST_PROBE === 'gait') {
    const res = (await js(`(async () => {
      const t = window.__petTest;
      if (!t) return null;
      const base = () => t.animState().base;
      const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await t.patch({ mode: 'rest', paused: false });
      await settle(250);
      const resting = base();
      await t.patch({ mode: 'roam', roamSpeed: 'slow' });
      await settle(350);
      const moving = base();
      await t.patch({ mode: 'rest' });
      await settle(550);
      const stopped = base();
      return { resting, moving, stopped };
    })`)) as null | { resting: string; moving: string; stopped: string };
    return {
      gaitCheck: {
        ...res,
        ok: !!res && res.moving === 'walk' && res.resting !== 'walk' && res.stopped !== 'walk',
      },
    };
  }

  // "menu": the context menu is the only time the pet window may be
  // activatable (see popupMenu in main.ts). Opening it makes the window
  // activatable; closing it must not push the foreground onto whatever window
  // comes next in Z order, so a window that still has the foreground keeps its
  // activatability until it loses the foreground, and is non-activatable from
  // then on. Whether the window does get the foreground depends on the
  // desktop, so both outcomes are followed rather than assumed.
  if (TEST_PROBE === 'menu') {
    const pet = ctx.getWin();
    if (!pet) throw new Error('no pet window');
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const state = () => ({ focusable: pet.isFocusable(), focused: pet.isFocused() });
    const before = state();
    const menu = ctx.openContextMenu();
    await wait(500);
    const open = state();
    menu?.closePopup(pet);
    await wait(500);
    const closed = state();
    // the user goes back to work in another window
    const other = new BrowserWindow({ width: 160, height: 100, show: true, title: 'menu probe' });
    other.loadURL('about:blank');
    other.focus();
    await wait(500);
    const afterBlur = state();
    const otherFocused = other.isFocused();
    other.destroy();
    const keptForeground = !open.focused || (closed.focused && closed.focusable);
    const released = open.focused || !closed.focusable;
    const ok = before.focusable === false && open.focusable === true && keptForeground && released &&
      afterBlur.focusable === false && afterBlur.focused === false;
    return { menuCheck: { before, open, closed, afterBlur, otherFocused, keptForeground, released, ok } };
  }

  // "travel": the animation state and the locomotion state must agree.
  //   * a blink is a seated pose and must not ride along with a walking cat
  //   * a reaction (pat) holds the cat's next step until it has played
  //   * a roaming cat never dozes at a stop, however idle the user is
  //   * the same doze clock still lets a resting cat fall asleep
  // The unit tests cover the rules; this covers the frame loop that wires them.
  if (TEST_PROBE === 'travel') {
    const res = (await js(`(async () => {
      const t = window.__petTest;
      if (!t) return null;
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const patch = (part) => t.patch(part);
      const pos = () => ({ x: t.info().pet.x, y: t.info().pet.y });
      const moving = () => t.info().moving === true;
      const still = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 0.01;
      const waitMoving = async (limitMs) => {
        for (let i = 0; i < limitMs / 50 && !moving(); i++) await wait(50);
        return moving();
      };

      await patch({ mode: 'roam', roamSpeed: 'slow', paused: false });

      // 1. a blink forced mid-walk is gone by the next frames
      let blinkRides = null;
      for (let attempt = 0; attempt < 6 && blinkRides === null; attempt++) {
        if (!(await waitMoving(6000))) break;
        t.playNatural('blink');
        await wait(150);
        if (!moving()) continue;
        blinkRides = t.animState().override === 'blink';
      }

      // 2. a reaction freezes the position while it plays, then travel resumes
      let reactionHolds = null;
      let reactionResumes = null;
      for (let attempt = 0; attempt < 6 && reactionHolds === null; attempt++) {
        if (!(await waitMoving(6000))) break;
        t.playNatural('pat');
        await wait(150);
        if (!moving() || t.animState().override !== 'pat') continue;
        const from = pos();
        await wait(500);
        if (!moving() || t.animState().override !== 'pat') continue;
        reactionHolds = still(from, pos());
        for (let i = 0; i < 40 && t.animState().override !== null; i++) await wait(100);
        await wait(350);
        reactionResumes = !still(from, pos());
      }

      // 3. a roaming cat never dozes at a stop: age the clock by two minutes
      //    and watch the stops between legs. A stop lasts 0.5-1.6 s, so 400 ms
      //    of stillness is always observable; sampling continues for at least
      //    6 s so that an incorrect doze has every chance to show up.
      let dozesAtStop = null;
      await patch({ roamSpeed: 'fast' });
      if (await waitMoving(6000)) {
        t.ageIdle(120000);
        let stillSamples = 0;
        let longestStop = 0;
        dozesAtStop = false;
        for (let i = 0; i < 150 && (i < 60 || longestStop < 4); i++) {
          await wait(100);
          stillSamples = moving() ? 0 : stillSamples + 1;
          longestStop = Math.max(longestStop, stillSamples);
          if (!moving() && t.animState().base === 'sleep') dozesAtStop = true;
        }
        if (longestStop < 4) dozesAtStop = null;
      }

      // 4. ... while a resting cat still falls asleep on the same clock
      await patch({ mode: 'rest' });
      t.ageIdle(27000);
      let restDozes = false;
      for (let i = 0; i < 20 && !restDozes; i++) {
        await wait(100);
        restDozes = t.animState().base === 'sleep';
      }
      return { blinkRides, reactionHolds, reactionResumes, dozesAtStop, restDozes };
    })`)) as null | {
      blinkRides: boolean | null;
      reactionHolds: boolean | null;
      reactionResumes: boolean | null;
      dozesAtStop: boolean | null;
      restDozes: boolean;
    };
    const ok = !!res && res.blinkRides === false && res.reactionHolds === true && res.reactionResumes === true &&
      res.dozesAtStop === false && res.restDozes === true;
    return { travelCheck: { ...res, ok } };
  }

  // "hitgrid": sweep the hit test across the whole window and report the screen
  // rectangle where it says "yes". Direct way to catch an offset between the
  // drawn cat and the clickable area.
  if (TEST_PROBE === 'hitgrid') {
    const bounds = win!.getContentBounds();
    const res = (await js(`(() => {
      const t = window.__petTest;
      if (!t) return null;
      const info = t.info();
      const w = info.windowRect.width;
      const h = info.windowRect.height;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, hits = 0, total = 0;
      for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
          total++;
          // hitTest takes SCREEN coordinates
          if (t.hitTest(x + info.windowRect.x, y + info.windowRect.y)) {
            hits++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      return {
        windowRect: info.windowRect,
        pet: info.pet,
        local: info.local,
        pad: ${WINDOW_PAD},
        sprite: { w: ${SPRITE_NATIVE.w} * info.pet.scale, h: ${SPRITE_NATIVE.h} * info.pet.scale },
        sampled: total,
        hits,
        hitRectLocal: hits ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null,
      };
    })`)) as null | {
      windowRect: Rectangle;
      pet: { x: number; y: number; scale: number };
      local: { x: number; y: number };
      pad: number;
      sprite: { w: number; h: number };
      sampled: number;
      hits: number;
      hitRectLocal: { x: number; y: number; w: number; h: number } | null;
    };
    if (!res) return { hitGrid: { ok: false, reason: 'no test hook' } };

    // Where the cat is actually drawn, in screen coordinates. `local` is the
    // bottom-centre inside the window, so no extra pad belongs in this formula:
    // the canvas covers the whole window and draw() applies the pad itself.
    const drawnScreen = {
      x: Math.round(bounds.x + res.local.x - res.sprite.w / 2),
      y: Math.round(bounds.y + res.local.y - res.sprite.h),
      w: res.sprite.w,
      h: res.sprite.h,
    };
    const hitScreen = res.hitRectLocal
      ? {
          x: bounds.x + res.hitRectLocal.x,
          y: bounds.y + res.hitRectLocal.y,
          w: res.hitRectLocal.w,
          h: res.hitRectLocal.h,
        }
      : null;

    // The hit mask follows the cat's alpha silhouette, which is naturally
    // smaller than the sprite's bounding box (and not centred inside it because
    // of the tail). Compare containment with a 1px tolerance instead of
    // demanding equal bounds -- the old width/height check could never pass for
    // a real silhouette.
    const ok =
      !!hitScreen &&
      res.hits > 0 &&
      hitScreen.x >= drawnScreen.x - 1 &&
      hitScreen.y >= drawnScreen.y - 1 &&
      hitScreen.x + hitScreen.w <= drawnScreen.x + drawnScreen.w + 1 &&
      hitScreen.y + hitScreen.h <= drawnScreen.y + drawnScreen.h + 1;

    return {
      hitGrid: {
        ok,
        windowBounds: bounds,
        drawnScreen,
        hitScreen,
        delta: hitScreen
          ? { x: hitScreen.x - drawnScreen.x, y: hitScreen.y - drawnScreen.y }
          : null,
        hits: res.hits,
        sampled: res.sampled,
      },
    };
  }
  // "hittest": the pixel hit test must accept the cat's centre and reject the
  // transparent padding.
  if (TEST_PROBE === 'hittest') {
    const halfH = Math.round((SPRITE_NATIVE.h * store.all().scale) / 2);
    const res = (await js(`(() => {
      const t = window.__petTest;
      if (!t) return null;
      const pad = ${WINDOW_PAD};
      const info = t.info();
      // screen coordinates of the sprite's centre
      const centre = { x: Math.round(info.pet.x), y: Math.round(info.pet.y - ${halfH}) };
      const probe = (x, y) => ({ x, y, hit: t.hitTest(x, y) });
      return {
        pad, centre,
        centreProbe: probe(centre.x, centre.y),
        paddingProbe: probe(info.windowRect.x + 1, info.windowRect.y + 1),
      };
    })`)) as null | {
      pad: number;
      centre: { x: number; y: number };
      centreProbe: { hit: boolean };
      paddingProbe: { hit: boolean };
    };
    return {
      hitCheck: {
        ...res,
        ok: !!res && res.centreProbe.hit === true && res.paddingProbe.hit === false,
      },
    };
  }

  if (TEST_PROBE === 'gesture') {
    const result = await js(`async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const t = window.__petTest;
      const canvas = document.getElementById('pet');
      const fire = (type, x, y) => {
        const info = t.info();
        canvas.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 7, isPrimary: true,
          button: 0, buttons: type === 'pointerup' ? 0 : 1,
          clientX: x - info.windowRect.x, clientY: y - info.windowRect.y,
          screenX: x, screenY: y,
        }));
      };
      const point = () => {
        const info = t.info();
        return { x: Math.round(info.pet.x), y: Math.round(info.pet.y - 60) };
      };
      const history = (mark) => t.animState().history.slice(mark).map((h) => h.override).filter(Boolean);
      await t.patch({ paused: false });
      await sleep(900);

      let p = point();
      let mark = t.animState().history.length;
      fire('pointerdown', p.x, p.y); fire('pointerup', p.x, p.y);
      await sleep(40);
      const clickHadNoImmediateCarry = t.animState().override !== 'carry' && !t.animState().dragging;
      await sleep(340);
      const single = history(mark);
      await sleep(850);

      p = point(); mark = t.animState().history.length;
      fire('pointerdown', p.x, p.y); fire('pointerup', p.x, p.y);
      await sleep(60);
      fire('pointerdown', p.x, p.y); fire('pointerup', p.x, p.y);
      await sleep(340);
      const double = history(mark);
      await sleep(900);

      p = point(); mark = t.animState().history.length;
      fire('pointerdown', p.x, p.y);
      fire('pointermove', p.x + 90, p.y - 60);
      await sleep(40);
      fire('pointerup', p.x + 90, p.y - 60);
      await sleep(80);
      const drag = history(mark);

      await t.patch({ paused: true }); await sleep(60);
      mark = t.animState().history.length;
      t.trayPat(); await sleep(340);
      const pausedTray = history(mark);

      await t.patch({ paused: false }); await sleep(60);
      p = point();
      fire('pointerdown', p.x, p.y);
      fire('pointermove', p.x + 80, p.y - 40);
      await sleep(40);
      await t.patch({ paused: true }); await sleep(80);
      const pauseEndedDrag = !t.animState().dragging;
      fire('pointerup', p.x + 80, p.y - 40);
      await t.patch({ paused: false });

      const ok = clickHadNoImmediateCarry &&
        single.length === 1 && single[0] === 'pat' &&
        double.length === 1 && double[0] === 'angry' &&
        drag.includes('carry') && !drag.includes('pat') && !drag.includes('angry') &&
        pausedTray.length === 0 && pauseEndedDrag;
      return { clickHadNoImmediateCarry, single, double, drag, pausedTray, pauseEndedDrag, ok };
    }`);
    return { gestureCheck: result };
  }

  if (TEST_PROBE === 'perf') {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const read = async () => await js(`() => {
      const i = window.__petTest.info();
      return { loops: i.activity.loopCount, perf: i.perf, shape: i.shape };
    }`) as {
      loops: number;
      perf: { draws: number; maskBuilds: number; positionReports: number };
      shape: { rectangles: number; revision: number };
    };
    await js('window.__petTrace = false;');
    applyPowerSaving(false);
    await wait(400);
    const idle0 = await read();
    await wait(1100);
    const idle1 = await read();

    await js('async () => { await window.__petTest.patch({ paused: true }); }');
    await wait(150);
    const paused0 = await read();
    await wait(300);
    const paused1 = await read();

    await js('async () => { await window.__petTest.patch({ paused: false, mode: "roam" }); window.__petTrace = true; }');
    applyPowerSaving(false);
    await wait(400);
    const motion0 = await read();
    await wait(1000);
    const motion1 = await read();

    applyPowerSaving(true);
    await wait(200);
    const saver0 = await read();
    await wait(1000);
    const saver1 = await read();
    applyPowerSaving(false);
    await js('window.__petTrace = false;');

    const idleLoops = idle1.loops - idle0.loops;
    const idleDraws = idle1.perf.draws - idle0.perf.draws;
    const normalLoops = motion1.loops - motion0.loops;
    const saverLoops = saver1.loops - saver0.loops;
    const maskBuilds = motion1.perf.maskBuilds - motion0.perf.maskBuilds;
    const shapeUpdates = motion1.shape.revision - motion0.shape.revision;
    const positionReports = motion1.perf.positionReports - motion0.perf.positionReports;
    const pausedStable = paused1.loops === paused0.loops;
    const maskEfficient = maskBuilds <= Math.max(4, Math.ceil(normalLoops / 3));
    const result = {
      idleLoops,
      idleDraws,
      pausedStable,
      normalLoops,
      saverLoops,
      maskBuilds,
      shapeUpdates,
      positionReports,
      maskEfficient,
      idleBounded: idleLoops <= 15 && idleDraws <= idleLoops + 1,
      normal60Hz: normalLoops >= 40 && normalLoops <= 75,
      saver30Hz: saverLoops >= 18 && saverLoops <= 45 && saverLoops < normalLoops * 0.8,
      shapeBounded: shapeUpdates <= normalLoops,
      reportsBounded: positionReports <= normalLoops + 3,
    };
    const ok = pausedStable && maskEfficient && result.idleBounded && result.normal60Hz &&
      result.saver30Hz && result.shapeBounded && result.reportsBounded;
    return { perfCheck: { ...result, ok } };
  }

  if (TEST_PROBE === 'recovery') {
    const wc = win!.webContents;
    const reloaded = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 12000);
      wc.once('did-finish-load', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    wc.debugger.attach('1.3');
    void wc.debugger.sendCommand('Page.crash').catch(() => {
      // The target disappears before CDP can acknowledge Page.crash.
    });
    const didReload = await reloaded;
    let ready = false;
    for (let i = 0; i < 30 && !ready; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        const next = await js('window.__petDiag ?? null') as SmokeDiag | null;
        ready = next?.ready === true;
      } catch {
        // Renderer is still being recreated.
      }
    }
    return {
      recoveryCheck: {
        didReload,
        ready,
        attempts: ctx.getRendererRecoveryAttempts(),
        ok: didReload && ready && ctx.getRendererRecoveryAttempts() === 1,
      },
    };
  }

  if (TEST_PROBE === 'shape') {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const inside = (rects: Rectangle[], x: number, y: number) => rects.some((r) =>
      x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    const snapshot = () => ({
      ...ctx.getShapeSnapshot(),
      bounds: win!.getContentBounds(),
    });
    await wait(350);
    const initial = snapshot();
    const scale3 = store.all().scale;
    const body3 = { x: WINDOW_PAD + 38 * scale3, y: WINDOW_PAD + 45 * scale3 };
    const initialBody = inside(initial.rects, body3.x, body3.y);
    const initialPaddingExcluded = !inside(initial.rects, 1, 1);
    const initialBounded = initial.rects.every((r) =>
      r.x >= 0 && r.y >= 0 && r.x + r.width <= initial.bounds.width && r.y + r.height <= initial.bounds.height);
    const petBefore = (await js('window.__petTest.info().pet')) as { x: number; y: number };

    patch({ scale: 4 });
    await wait(450);
    const scaled = snapshot();
    const petAfter = (await js('window.__petTest.info().pet')) as { x: number; y: number };
    const anchorPreserved = Math.hypot(petAfter.x - petBefore.x, petAfter.y - petBefore.y) <= 2;
    const body4 = { x: WINDOW_PAD + 38 * 4, y: WINDOW_PAD + 45 * 4 };
    const scaleUpdated = scaled.version > initial.version && scaled.bounds.width === 76 * 4 + WINDOW_PAD * 2 &&
      scaled.bounds.height === 68 * 4 + WINDOW_PAD * 2;
    const scaledBody = inside(scaled.rects, body4.x, body4.y);
    patch({ scale: 3 });
    await wait(350);
    const restored = snapshot();
    const result = {
      rectangles: initial.rects.length,
      scaledRectangles: scaled.rects.length,
      initialBody,
      initialPaddingExcluded,
      initialBounded,
      scaleUpdated,
      scaledBody,
      anchorPreserved,
      restored: restored.version > scaled.version,
      errors: ctx.getShapeSnapshot().stats.errors,
    };
    const ok = result.rectangles > 3 && result.rectangles <= 3000 && initialBody &&
      initialPaddingExcluded && initialBounded && scaleUpdated && scaledBody && anchorPreserved &&
      result.restored && ctx.getShapeSnapshot().stats.errors === 0;
    return { shapeCheck: { ...result, ok } };
  }

  if (TEST_PROBE === 'pixels') {
    // Capture the REAL backing store at the current DPI. Besides checking the
    // source dimensions, this rejects interpolated alpha/colours and leaves a
    // PNG for human inspection. It runs only in an isolated smoke instance.
    await new Promise((r) => setTimeout(r, 350));
    const capturePixels = async () => (await js(`() => {
      const t = window.__petTest;
      const frame = t && t.currentFrame();
      const canvas = document.querySelector('canvas');
      if (!frame || !canvas) return { error: 'missing frame or canvas' };
      const ctx = canvas.getContext('2d');
      const output = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const composition = t.pixelAudit();
      const source = document.createElement('canvas');
      source.width = frame.naturalWidth;
      source.height = frame.naturalHeight;
      const sctx = source.getContext('2d');
      sctx.imageSmoothingEnabled = false;
      sctx.drawImage(frame, 0, 0);
      const input = sctx.getImageData(0, 0, source.width, source.height).data;
      const sw = source.width, sh = source.height;
      const colourAt = (x, y) => {
        if (x < 0 || x >= sw || y < 0 || y >= sh) return -1;
        const i = (y * sw + x) * 4;
        if (input[i + 3] === 0) return -1;
        return (input[i] << 16) | (input[i + 1] << 8) | input[i + 2];
      };
      let exposedEarRim = 0;
      for (let y = 0; y < Math.min(28, sh); y++) {
        for (let x = 0; x < sw; x++) {
          if ((x >= 30 && x <= 42) || colourAt(x, y) !== 0x181411) continue;
          if ([[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].some(([nx, ny]) => colourAt(nx, ny) === -1)) {
            exposedEarRim++;
          }
        }
      }
      const ink = 0x1e1915, whisker = 0xd6cec2;
      const art = new Uint8Array(sw * sh);
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          const colour = colourAt(x, y);
          if (colour !== -1 && colour !== ink && colour !== whisker) art[y * sw + x] = 1;
        }
      }
      // Flood only the background connected to the canvas exterior. This lets
      // the check distinguish the requested outer ring from internal pinholes.
      const exterior = new Uint8Array(sw * sh);
      const flood = [];
      const addExterior = (x, y) => {
        if (x < 0 || x >= sw || y < 0 || y >= sh) return;
        const at = y * sw + x;
        if (!art[at] && !exterior[at]) {
          exterior[at] = 1;
          flood.push(at);
        }
      };
      for (let x = 0; x < sw; x++) { addExterior(x, 0); addExterior(x, sh - 1); }
      for (let y = 0; y < sh; y++) { addExterior(0, y); addExterior(sw - 1, y); }
      while (flood.length) {
        const at = flood.pop();
        const x = at % sw, y = Math.floor(at / sw);
        addExterior(x - 1, y); addExterior(x + 1, y);
        addExterior(x, y - 1); addExterior(x, y + 1);
      }
      let exposedNonOutline = 0, internalOutline = 0;
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          const at = y * sw + x;
          if (colourAt(x, y) === ink && !exterior[at]) internalOutline++;
          if (!art[at]) continue;
          let exposed = false;
          for (let dy = -1; dy <= 1 && !exposed; dy++) {
            for (let dx = -1; dx <= 1 && !exposed; dx++) {
              if (!dx && !dy) continue;
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || nx >= sw || ny < 0 || ny >= sh) { exposed = true; break; }
              const next = ny * sw + nx;
              if (exterior[next] && input[next * 4 + 3] === 0) exposed = true;
            }
          }
          if (exposed) exposedNonOutline++;
        }
      }
      const visited = new Uint8Array(sw * sh);
      let outerOutlineComponents = 0, shortOutlineFragments = 0;
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          const start = y * sw + x;
          if (visited[start] || colourAt(x, y) !== ink) continue;
          outerOutlineComponents++;
          let size = 0;
          const stack = [start];
          visited[start] = 1;
          while (stack.length) {
            const at = stack.pop();
            const cx = at % sw, cy = Math.floor(at / sw);
            size++;
            for (const [nx, ny] of [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]]) {
              if (nx < 0 || nx >= sw || ny < 0 || ny >= sh) continue;
              const next = ny * sw + nx;
              if (!visited[next] && colourAt(nx, ny) === ink) {
                visited[next] = 1;
                stack.push(next);
              }
            }
          }
          if (size <= 4) shortOutlineFragments++;
        }
      }
      const palette = new Set();
      for (let i = 0; i < input.length; i += 4) {
        if (input[i + 3] > 0) palette.add((input[i] << 16) | (input[i + 1] << 8) | input[i + 2]);
      }
      const alpha = new Set();
      const unexpected = new Set();
      let drawnPixels = 0;
      for (let i = 0; i < output.length; i += 4) {
        const a = output[i + 3];
        if (a === 0) continue;
        drawnPixels++;
        alpha.add(a);
        const colour = (output[i] << 16) | (output[i + 1] << 8) | output[i + 2];
        if (!palette.has(colour)) unexpected.add(colour);
      }
      return {
        nativeWidth: frame.naturalWidth,
        nativeHeight: frame.naturalHeight,
        frame: frame.src.split('/').pop(),
        drawnPixels,
        exposedEarRim,
        exposedNonOutline,
        internalOutline,
        outerOutlineComponents,
        shortOutlineFragments,
        stalePixels: composition.stalePixels,
        missingPixels: composition.missingPixels,
        changedPixels: composition.changedPixels,
        mismatchedPixels: composition.mismatchedPixels,
        expectedDataUrl: composition.expectedDataUrl,
        alphaValues: [...alpha],
        unexpectedColors: [...unexpected],
        dpr: window.devicePixelRatio,
        dataUrl: canvas.toDataURL('image/png'),
      };
    }`)) as {
      nativeWidth?: number; nativeHeight?: number; drawnPixels?: number; frame?: string;
      exposedEarRim?: number; shortOutlineFragments?: number;
      exposedNonOutline?: number; internalOutline?: number; outerOutlineComponents?: number;
      stalePixels?: number; missingPixels?: number; changedPixels?: number; mismatchedPixels?: number;
      alphaValues?: number[]; unexpectedColors?: number[]; dpr?: number;
      dataUrl?: string; expectedDataUrl?: string; error?: string;
    };
    const result = await capturePixels();

    // Exercise the other pose from the user's report through the real drag path.
    // This catches an asset that is clean on disk but stale or incorrectly drawn
    // only while the carry override is active.
    await js(`(async () => {
      const t = window.__petTest;
      await t.patch({ paused: false, mode: 'rest' });
      const info = t.info();
      const grab = { x: info.pet.x, y: info.pet.y - 34 * info.pet.scale };
      t.beginDrag(grab.x, grab.y);
      t.updateDrag(grab.x + 24, grab.y - 48);
    })`);
    await new Promise((r) => setTimeout(r, 1250));
    const carryResult = await capturePixels();
    await js(`(async () => {
      const t = window.__petTest;
      t.finishDrag();
      await t.patch({ paused: true });
    })`);

    const capture = LOG_FILE ? LOG_FILE.replace(/\.log$/i, '') + '.png' : '';
    const carryCapture = LOG_FILE ? LOG_FILE.replace(/\.log$/i, '') + '-carry.png' : '';
    const expectedCapture = LOG_FILE ? LOG_FILE.replace(/\.log$/i, '') + '-expected.png' : '';
    const carryExpectedCapture = LOG_FILE ? LOG_FILE.replace(/\.log$/i, '') + '-carry-expected.png' : '';
    if (capture && result.dataUrl) {
      writeFileSync(capture, Buffer.from(result.dataUrl.slice(result.dataUrl.indexOf(',') + 1), 'base64'));
    }
    if (carryCapture && carryResult.dataUrl) {
      writeFileSync(carryCapture, Buffer.from(carryResult.dataUrl.slice(carryResult.dataUrl.indexOf(',') + 1), 'base64'));
    }
    if (expectedCapture && result.expectedDataUrl) {
      writeFileSync(expectedCapture, Buffer.from(result.expectedDataUrl.slice(result.expectedDataUrl.indexOf(',') + 1), 'base64'));
    }
    if (carryExpectedCapture && carryResult.expectedDataUrl) {
      writeFileSync(carryExpectedCapture, Buffer.from(carryResult.expectedDataUrl.slice(carryResult.expectedDataUrl.indexOf(',') + 1), 'base64'));
    }
    const valid = (r: typeof result) => r.nativeWidth === SPRITE_NATIVE.w && r.nativeHeight === SPRITE_NATIVE.h &&
      (r.drawnPixels ?? 0) > 1000 && r.exposedEarRim === 0 && r.exposedNonOutline === 0 &&
      r.internalOutline === 0 && r.outerOutlineComponents === 1 && r.shortOutlineFragments === 0 &&
      r.stalePixels === 0 && r.missingPixels === 0 && r.changedPixels === 0 && r.mismatchedPixels === 0 &&
      (r.alphaValues ?? []).every((a) => a === 255) &&
      (r.unexpectedColors ?? []).length === 0;
    const { dataUrl: _dataUrl, expectedDataUrl: _expectedDataUrl, ...report } = result;
    const { dataUrl: _carryDataUrl, expectedDataUrl: _carryExpectedDataUrl, ...carryReport } = carryResult;
    const carryOk = valid(carryResult) && Boolean(carryResult.frame?.startsWith('carry_'));
    const ok = valid(result) && carryOk;
    return { pixelCheck: { ...report, capture, carry: { ...carryReport, capture: carryCapture, ok: carryOk }, ok } };
  }

  if (TEST_PROBE === 'natural') {
    const naturalKeys = process.env.PET_NATURAL_ONLY
      ? [process.env.PET_NATURAL_ONLY]
      : ['stretch', 'groom', 'scratch', 'lieDown', 'roll', 'greet', 'wakeUp'];
    const playedExpression = process.env.PET_NATURAL_AUTO_WAKE === '1'
      ? '(window.__petTest.ageIdle(27000), true)'
      : process.env.PET_NATURAL_STARTUP === '1' ? 'true' : 'window.__petTest.playNatural(key)';
    const results = await js(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const out = [];
      for (const key of ${JSON.stringify(naturalKeys)}) {
        try {
          const played = ${playedExpression};
          await wait(180);
          const start = window.__petTest.animState();
          let end = start;
          for (let tick = 0; tick < 30; tick++) {
            await wait(200);
            end = window.__petTest.animState();
            if (end.override === null || end.override === 'blink') break;
          }
          out.push({ key, played, startOverride: start.override, endOverride: end.override, persistent: end.persistent === true });
        } catch (err) {
          out.push({ key, played: false, error: String(err), stack: err && err.stack ? String(err.stack) : '' });
        }
      }
      return out;
    })`) as Array<{ key: string; played: boolean; startOverride: string | null; endOverride: string | null; persistent: boolean }>;
    const baseOk = results.length === naturalKeys.length && results.every((item) =>
      item.played && item.startOverride === item.key &&
      (item.endOverride === null || item.endOverride === 'blink') && !item.persistent);

    let previewCheck: Record<string, unknown> | null = null;
    if (!process.env.PET_NATURAL_ONLY && !process.env.PET_NATURAL_STARTUP && !process.env.PET_NATURAL_AUTO_WAKE) {
      const settings = openSettingsWindow();
      if (settings.webContents.isLoading()) {
        await new Promise<void>((resolve) => settings.webContents.once('did-finish-load', () => resolve()));
      }
      const setup = await settings.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        document.querySelector('[data-tab="behavior"]').click();
        const enabled = document.getElementById('setting-natural');
        enabled.checked = false;
        enabled.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(140);
        return {
          buttons: [...document.querySelectorAll('[data-natural-preview]')].map((node) => node.dataset.naturalPreview),
          frequencyDisabled: document.getElementById('setting-natural-frequency').disabled,
        };
      })()`, true) as { buttons: string[]; frequencyDisabled: boolean };
      const randomOff = await js(`() => ({
        enabled: window.__petTest.naturalState().enabled,
        frequency: window.__petTest.naturalState().frequency,
      })`) as { enabled: boolean; frequency: string };

      const previewResults: Array<{ key: string; startOverride: string | null }> = [];
      for (const key of NATURAL_ACTION_KEYS) {
        await settings.webContents.executeJavaScript(`document.querySelector('[data-natural-preview="${key}"]').click()`, true);
        await new Promise((r) => setTimeout(r, 100));
        const state = await js(`() => window.__petTest.animState()`) as { override: string | null };
        previewResults.push({ key, startOverride: state.override });
      }

      await settings.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const enabled = document.getElementById('setting-natural');
        enabled.checked = true;
        enabled.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(80);
        const frequency = document.getElementById('setting-natural-frequency');
        frequency.value = 'high';
        frequency.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(120);
      })()`, true);
      const randomHigh = await js(`() => ({
        enabled: window.__petTest.naturalState().enabled,
        frequency: window.__petTest.naturalState().frequency,
      })`) as { enabled: boolean; frequency: string };

      await settings.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const paused = document.getElementById('setting-paused');
        paused.checked = true;
        paused.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(100);
        document.querySelector('[data-natural-preview="stretch"]').click();
      })()`, true);
      await new Promise((r) => setTimeout(r, 140));
      const pauseState = await js(`() => window.__petTest.animState()`) as { override: string | null };
      const pauseRecovery = !store.all().paused && pauseState.override === 'stretch';

      await settings.webContents.executeJavaScript(`(() => {
        document.getElementById('toggle-hidden').click();
        document.querySelector('[data-natural-preview="greet"]').click();
      })()`, true);
      await new Promise((r) => setTimeout(r, 140));
      const hiddenState = await js(`() => window.__petTest.animState()`) as { override: string | null };
      const hiddenRecovery = !ctx.isManuallyHidden() && win?.isVisible() === true && hiddenState.override === 'greet';
      settings.close();

      const previewOk = setup.buttons.length === NATURAL_ACTION_KEYS.length &&
        NATURAL_ACTION_KEYS.every((key) => setup.buttons.includes(key)) && setup.frequencyDisabled &&
        !randomOff.enabled && randomOff.frequency === 'low' && randomHigh.enabled && randomHigh.frequency === 'high' &&
        previewResults.every((item) => item.startOverride === item.key) && pauseRecovery && hiddenRecovery;
      previewCheck = { setup, randomOff, previewResults, randomHigh, pauseRecovery, hiddenRecovery, ok: previewOk };
    }
    const ok = baseOk && (previewCheck?.ok !== false);
    return { naturalCheck: { results, previewCheck, ok } };
  }

  if (TEST_PROBE === 'dialogue') {
    const settings = openSettingsWindow();
    if (settings.webContents.isLoading()) {
      await new Promise<void>((resolve) => settings.webContents.once('did-finish-load', () => resolve()));
    }
    const settingsReport = await settings.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      document.querySelector('[data-tab="behavior"]').click();
      const name = document.getElementById('setting-name');
      name.value = '测试团子';
      name.dispatchEvent(new Event('change', { bubbles: true }));
      const personality = document.getElementById('setting-personality');
      personality.value = 'lively';
      personality.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(350);
      document.querySelector('[data-tab="dnd"]').click();
      const state = await window.settings.getState();
      return {
        name: state.config.petName,
        personality: state.config.personality,
        bubbles: state.config.bubblesEnabled,
        chatter: state.config.randomChatter,
        visiblePage: document.querySelector('[data-page].active')?.dataset.page ?? '',
        hasBubbleControls: !!document.getElementById('setting-bubbles') && !!document.getElementById('setting-chatter'),
      };
    })()`, true) as {
      name: string; personality: string; bubbles: boolean; chatter: boolean;
      visiblePage: string; hasBubbleControls: boolean;
    };
    settings.close();

    const samples = await js(`() => ({
      morning: window.__petTest.dialogueSample('time', 8),
      night: window.__petTest.dialogueSample('time', 23),
    })`) as { morning: { period: string }; night: { period: string } };
    const bubble = ensureBubbleWindow();
    if (bubble.webContents.isLoading()) {
      await new Promise<void>((resolve) => bubble.webContents.once('did-finish-load', () => resolve()));
    }
    const spoken = await js(`() => window.__petTest.say('startup', 8)`) as { text: string } | null;
    await new Promise((r) => setTimeout(r, 180));
    const shown = await bubble.webContents.executeJavaScript(`({
      name: document.getElementById('bubble-name').textContent,
      text: document.getElementById('bubble-text').textContent,
      shown: document.getElementById('bubble-card').classList.contains('show'),
    })`, true) as { name: string; text: string; shown: boolean };
    const visible = bubble.isVisible();
    const bounds = bubble.getContentBounds();
    const area = activeArea();
    const inside = bounds.x >= area.x && bounds.y >= area.y &&
      bounds.x + bounds.width <= area.x + area.width && bounds.y + bounds.height <= area.y + area.height;

    // Force the cat against the top-left work-area corner. The bubble must flip
    // its tail to the top and keep the horizontal pointer aimed at the cat even
    // when the 340px card has been clamped to the work area.
    moveWindowToAnchor(area.x, area.y);
    const edgeSpoken = await js(`() => window.__petTest.say('time', 8)`) as { text: string } | null;
    await new Promise((r) => setTimeout(r, 140));
    const edgeBounds = bubble.getContentBounds();
    const edgeRect = currentWindowRect();
    const edge = await bubble.webContents.executeJavaScript(`(() => {
      const tail = document.querySelector('.bubble-tail').getBoundingClientRect();
      return {
        label: document.getElementById('bubble-period').textContent,
        below: document.getElementById('bubble-card').classList.contains('below'),
        bodyBelow: document.body.classList.contains('below'),
        tailX: parseFloat(document.getElementById('bubble-card').style.getPropertyValue('--tail-x')),
        tailTop: tail.top,
        tailBottom: tail.bottom,
        viewportH: window.innerHeight,
        text: document.getElementById('bubble-text').textContent,
      };
    })()`, true) as {
      label: string; below: boolean; bodyBelow: boolean; tailX: number;
      tailTop: number; tailBottom: number; viewportH: number; text: string;
    };
    const expectedTailX = Math.max(24, Math.min(316,
      Math.round(edgeRect.x + edgeRect.width / 2 - edgeBounds.x))) - 10;
    const edgeInside = edgeBounds.x >= area.x && edgeBounds.y >= area.y &&
      edgeBounds.x + edgeBounds.width <= area.x + area.width && edgeBounds.y + edgeBounds.height <= area.y + area.height;
    const periodLabel = edge.label === '清晨';
    const belowPlacement = edge.below && edge.bodyBelow;
    const tailUncropped = edge.tailTop >= 0 && edge.tailBottom <= edge.viewportH;
    const tailFollows = Number.isFinite(edge.tailX) && Math.abs(edge.tailX - expectedTailX) <= 1;

    patch({ bubblesEnabled: false });
    await new Promise((r) => setTimeout(r, 100));
    const hiddenOnDisable = !bubble.isVisible();
    const blocked = (await js(`() => window.__petTest.say('random', 8)`)) === null;
    patch({ bubblesEnabled: true, randomChatter: false });
    await new Promise((r) => setTimeout(r, 100));
    const randomOff = store.all().randomChatter === false;
    hideBubble();

    const ok = settingsReport.name === '测试团子' && settingsReport.personality === 'lively' &&
      settingsReport.bubbles && settingsReport.chatter && settingsReport.visiblePage === 'dnd' &&
      settingsReport.hasBubbleControls && samples.morning.period === 'morning' && samples.night.period === 'night' &&
      !!spoken?.text.includes('测试团子') && shown.name === '测试团子' && shown.text === spoken.text &&
      shown.shown && visible && inside && !!edgeSpoken?.text && edge.text === edgeSpoken.text &&
      periodLabel && belowPlacement && tailUncropped && tailFollows && edgeInside && hiddenOnDisable && blocked && randomOff;
    return { dialogueCheck: { settings: settingsReport, samples, spoken, shown, visible, inside,
      periodLabel, belowPlacement, tailUncropped, tailTop: edge.tailTop, tailFollows, edgeInside, hiddenOnDisable, blocked, randomOff, ok } };
  }

  // "coat": every coat is the calico artwork with its colours remapped, and
  // nothing else. For each scale and both facings the renderer's audit compares
  // the real backing store with an independently recoloured copy of the source
  // frame, and the click mask and the native window shape are compared with the
  // calico's for the very same frozen frame -- which is what keeps the outline
  // and the click-through identical whatever the cat wears.
  if (TEST_PROBE === 'coat') {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const COAT_KEYS: PetCoat[] = ['calico', 'ginger', 'tuxedo', 'blue', 'siamese', 'black'];
    const before = store.all();
    const area = activeArea();

    /** a real drag: it turns the cat toward the pointer and leaves it on the ground */
    const dragBy = async (dx: number) => {
      await js(`() => {
        const t = window.__petTest;
        const p = t.info().pet;
        const y = p.y - Math.round((${SPRITE_NATIVE.h} * p.scale) / 2);
        t.beginDrag(p.x, y);
        t.updateDrag(p.x + (${dx}), y);
        t.finishDrag();
      }`);
      let last = '';
      for (let i = 0; i < 60; i++) {
        await wait(60);
        const now = (await js(`() => {
          const i = window.__petTest.info();
          return [Math.round(i.pet.x), Math.round(i.pet.y), i.moving ? 1 : 0, i.pet.hover > 0.5 ? 1 : 0].join(' ');
        }`)) as string;
        if (now === last && now.endsWith('0 0')) break;
        last = now;
      }
    };

    await js('async () => { await window.__petTest.patch({ mode: "rest", paused: false, bubblesEnabled: false }); }');
    await wait(450);
    // park it mid-screen, so both turning drags below have room
    const startX = (await js('Math.round(window.__petTest.info().pet.x)')) as number;
    await dragBy(area.x + Math.round(area.width / 2) - startX);

    const rows: Array<Record<string, unknown>> = [];
    let auditFailures = 0;
    let shapeFailures = 0;
    let maskMismatches = 0;
    let shapeMismatches = 0;
    let turnFailures = 0;
    let positionDrift = 0;
    let framesBuilt = 0;
    for (const scale of [2, 3, 4, 6] as PetScale[]) {
      patch({ scale });
      await wait(550);
      for (const facing of [-1, 1] as const) {
        await dragBy(facing * 70);
        if ((await js('window.__petTest.info().facing')) !== facing) turnFailures++;
        // freeze on one frame, so every coat is judged on the very same picture
        patch({ paused: true });
        await wait(250);
        let maskOf = '';
        let shapeOf = '';
        let origin: { x: number; y: number } | null = null;
        for (const coat of COAT_KEYS) {
          patch({ coat });
          await wait(260);
          const audit = (await js('window.__petTest.coatAudit()')) as CoatAuditReport;
          const probe = (await js(`() => {
            const t = window.__petTest;
            const r = t.info().windowRect;
            const p = t.info().pet;
            const bits = [];
            for (let y = 2; y < r.height; y += 3) {
              for (let x = 2; x < r.width; x += 3) bits.push(t.hitTest(r.x + x, r.y + y) ? '1' : '0');
            }
            return { bits: bits.join(''), x: p.x, y: p.y };
          }`)) as { bits: string; x: number; y: number };
          const shape = JSON.stringify(ctx.getShapeSnapshot().rects.map((rect) => [rect.x, rect.y, rect.width, rect.height]));
          if (coat === 'calico') {
            maskOf = probe.bits;
            shapeOf = shape;
            origin = { x: probe.x, y: probe.y };
          } else {
            if (probe.bits !== maskOf) maskMismatches++;
            if (shape !== shapeOf) shapeMismatches++;
            positionDrift = Math.max(positionDrift, Math.hypot(probe.x - (origin?.x ?? probe.x), probe.y - (origin?.y ?? probe.y)));
          }
          framesBuilt = audit.framesBuilt;
          // the calico is the untouched artwork itself; any other coat went through the lookup
          const expectation = audit.coat === coat && audit.facing === facing && audit.scale === scale &&
            (coat === 'calico' ? audit.passthrough && audit.recolouredPixels === 0 : !audit.passthrough && audit.recolouredPixels > 0);
          if (!audit.ok) auditFailures++;
          if (!expectation) shapeFailures++;
          rows.push({ scale, facing: audit.facing, coat, frame: audit.frame, recoloured: audit.recolouredPixels,
            mismatched: audit.mismatchedPixels, extra: audit.unexpectedColors.length, alpha: [...new Set(audit.alphaValues)],
            outline: audit.outlineChanged, structural: audit.structuralChanged, unmapped: audit.unmappedColours.length,
            ok: audit.ok && expectation });
        }
        patch({ paused: false });
        await wait(250);
      }
    }

    // A hot swap: an action in progress carries on from its frame, and the new
    // coat is on screen within a frame or two.
    await js('window.__petTrace = true;');
    await js('window.__petTest.playNatural("greet")');
    await wait(260);
    const swap = (await js(`async () => {
      const t = window.__petTest;
      const before = t.animState();
      const started = performance.now();
      await t.patch({ coat: 'siamese' });
      let ms = -1;
      for (let i = 0; i < 120 && ms < 0; i++) {
        if (window.__petDiag && window.__petDiag.coat.current === 'siamese') ms = Math.round(performance.now() - started);
        else await new Promise((resolve) => setTimeout(resolve, 8));
      }
      const after = t.animState();
      const audit = t.coatAudit();
      return {
        before: { override: before.override, index: before.index },
        after: { override: after.override, index: after.index },
        ms, audit,
      };
    }`)) as {
      before: { override: string | null; index: number };
      after: { override: string | null; index: number };
      ms: number;
      audit: CoatAuditReport;
    };
    await js('window.__petTrace = false;');

    // and back home: the default cat is drawn from its own PNGs again
    patch({ coat: 'calico' });
    await wait(320);
    const home = (await js('window.__petTest.coatAudit()')) as CoatAuditReport;
    patch({ coat: before.coat, scale: before.scale, paused: before.paused, mode: before.mode, bubblesEnabled: before.bubblesEnabled });

    const carriedOn = swap.before.override === 'greet' && swap.after.override === 'greet' &&
      swap.after.index >= swap.before.index && swap.after.index <= swap.before.index + 2;
    const roundTrip = home.ok && home.passthrough && home.recolouredPixels === 0;
    const ok = rows.length === 48 && auditFailures === 0 && shapeFailures === 0 && maskMismatches === 0 &&
      shapeMismatches === 0 && turnFailures === 0 && positionDrift <= 1 && swap.audit.ok && swap.ms >= 0 &&
      swap.ms <= 400 && carriedOn && roundTrip && framesBuilt > 0;
    return {
      coatCheck: {
        audits: rows.length, auditFailures, shapeFailures, maskMismatches, shapeMismatches, turnFailures,
        positionDrift: Math.round(positionDrift * 100) / 100, framesBuilt,
        hotSwitchMs: swap.ms, swap: { before: swap.before, after: swap.after, auditOk: swap.audit.ok }, carriedOn,
        roundTrip, ok, rows,
      },
    };
  }

  // "fullscreen": the pet steps aside for a full-screen app on its own display
  // and comes back unchanged. The rules are unit-tested in fullscreen-policy.ts;
  // this runs the real wiring -- the window, the frame loop, the tray, the
  // settings page -- plus one real detector helper, which must be let go the
  // moment it is not needed.
  if (TEST_PROBE === 'fullscreen') {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pet = win!;
    const before = store.all();
    const state = () => ({
      reason: ctx.presence.reason(),
      visible: pet.isVisible(),
      active: ctx.presence.activityActive(),
      polling: ctx.fullscreen.polling(),
      tooltip: ctx.presence.trayTooltip(),
    });
    // with the trace on, the diagnostics are published every frame: a loop that
    // still ran while hidden would show, a stopped one keeps its last count
    await js('window.__petTrace = true;');
    const loops = () => js('window.__petDiag ? window.__petDiag.loopCount : -1') as Promise<number>;
    const base = () => js('window.__petTest.animState().base') as Promise<string>;

    const initial = state();
    // just under the doze threshold: a restore that forgot the pause would doze at once
    await js('window.__petTest.ageIdle(23000)');
    await wait(300);

    // seen once is not enough; a window that is merely resizing costs one sample
    ctx.fullscreen.simulate(true);
    const oneSample = state();
    ctx.fullscreen.simulate(true);
    await wait(300);
    const covered = state();
    /** what the renderer believes: its activity flag and its frame counter */
    const rendererView = () => js(`() => {
      const activity = window.__petTest.info().activity;
      return { active: activity.active, loops: activity.loopCount, resets: activity.activityResets, published: window.__petDiag ? window.__petDiag.loopCount : -1 };
    }`) as Promise<{ active: boolean; loops: number; resets: number; published: number }>;
    const viewA = await rendererView();
    const loopA = await loops();
    await wait(700);
    const loopB = await loops();
    const viewB = await rendererView();
    // 2.5 s of full screen, then the app closes
    await wait(1700);
    ctx.fullscreen.simulate(false);
    await wait(300);
    const restored = state();
    let dozedAfterRestore = false;
    for (let i = 0; i < 8; i++) {
      await wait(130);
      if ((await base()) === 'sleep') dozedAfterRestore = true;
    }
    // control: the same clock still lets a resting cat doze
    await js('window.__petTest.ageIdle(27000)');
    let controlDozes = false;
    for (let i = 0; i < 25 && !controlDozes; i++) {
      await wait(100);
      controlDozes = (await base()) === 'sleep';
    }

    // the user's own hide wins: a full-screen app ending does not bring the cat back
    ctx.fullscreen.simulate(true);
    ctx.fullscreen.simulate(true);
    await wait(250);
    ctx.togglePetVisibility();
    const manualOverFullscreen = state();
    ctx.fullscreen.simulate(false);
    await wait(200);
    const staysHidden = state();
    ctx.togglePetVisibility();
    await wait(250);
    const shownAgain = state();

    // hidden by the user: nothing watches meanwhile, and showing the cat again
    // starts the detector afresh
    ctx.togglePetVisibility();
    await wait(200);
    const noDetectorWhileHidden = !ctx.fullscreen.polling();
    ctx.togglePetVisibility();
    await wait(250);
    const shownByUser = state();

    // the switch turned off while hidden: the pet returns at once and nothing watches
    ctx.fullscreen.simulate(true);
    ctx.fullscreen.simulate(true);
    await wait(250);
    patch({ autoHideFullscreen: false });
    await wait(300);
    const switchOff = state();
    patch({ autoHideFullscreen: true });
    await wait(300);
    const switchOn = state();

    // a locked screen outranks it, and unlocking must not flash the cat over an
    // app that is still full screen
    ctx.setScreenLocked(true);
    await wait(200);
    ctx.fullscreen.simulate(true);
    ctx.fullscreen.simulate(true);
    const lockedState = state();
    ctx.setScreenLocked(false);
    await wait(250);
    const unlockedIntoFullscreen = state();
    ctx.fullscreen.simulate(false);
    await wait(250);
    const unlockedFree = state();

    // the settings page and the menu say what is going on
    const settings = openSettingsWindow();
    if (settings.webContents.isLoading()) {
      await new Promise<void>((resolve) => settings.webContents.once('did-finish-load', () => resolve()));
    }
    const pageView = () => settings.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-tab="dnd"]').click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const s = await window.settings.getState();
      const pill = document.getElementById('fullscreen-state-pill');
      return {
        autoHidden: s.autoHidden, watching: s.fullscreenWatch,
        switchOn: document.getElementById('setting-autohide').checked,
        pillHidden: pill.hidden, pillText: pill.textContent,
        status: document.getElementById('stage-status').textContent,
      };
    })()`, true) as Promise<{ autoHidden: boolean; watching: boolean; switchOn: boolean; pillHidden: boolean; pillText: string; status: string }>;
    const pageVisible = await pageView();
    ctx.fullscreen.simulate(true);
    ctx.fullscreen.simulate(true);
    await wait(450);
    const pageHidden = await pageView();
    const menuWhileHidden = menuItems(ctx).some((item) => item.label === '全屏应用运行中 · 已自动隐藏');
    const menuWhileVisible = menuItems(ctx).some((item) => item.label === '隐藏桌宠');
    ctx.fullscreen.simulate(false);
    await wait(450);
    const pageBack = await pageView();
    settings.close();

    // the real detector: one hidden helper that answers, and is let go when the
    // screen is locked. Its answers did not decide anything above.
    ctx.fullscreen.unsimulate();
    let real: ForegroundReport | null = null;
    for (let i = 0; i < 125 && !real; i++) {
      real = ctx.fullscreen.samples().find((sample) => sample.ok) ?? null;
      if (!real) await wait(200);
    }
    const helperPid = ctx.fullscreen.helperPid();
    const count0 = ctx.fullscreen.sampleCount();
    await wait(4200);
    const count1 = ctx.fullscreen.sampleCount();
    ctx.setScreenLocked(true);
    const pollingWhileLocked = ctx.fullscreen.polling();
    await Promise.race([ctx.fullscreen.whenHelperGone(), wait(6000)]);
    const helperStopped = !ctx.fullscreen.helperAlive();
    let helperExited = false;
    if (helperPid !== null) {
      try {
        process.kill(helperPid, 0);
      } catch {
        helperExited = true;
      }
    }
    ctx.setScreenLocked(false);
    const count2 = ctx.fullscreen.sampleCount();
    let answeredAgain = false;
    for (let i = 0; i < 125 && !answeredAgain; i++) {
      await wait(200);
      const samples = ctx.fullscreen.samples();
      answeredAgain = ctx.fullscreen.sampleCount() > count2 && samples[samples.length - 1]?.ok === true;
    }
    const secondPid = ctx.fullscreen.helperPid();

    // leave everything as it was found
    await js('window.__petTrace = false;');
    ctx.fullscreen.unsimulate();
    ctx.setScreenLocked(false);
    patch({ autoHideFullscreen: before.autoHideFullscreen });
    if (ctx.isManuallyHidden()) ctx.togglePetVisibility();

    const checks = {
      startsVisible: initial.reason === 'visible' && initial.visible && initial.active && initial.polling,
      oneSampleIgnored: oneSample.visible === true && oneSample.reason === 'visible',
      hidesForFullscreen: covered.reason === 'fullscreen' && !covered.visible && !covered.active && covered.polling,
      nothingPersisted: store.all().paused === before.paused,
      loopStopped: viewA.active === false && viewB.active === false && viewA.loops === viewB.loops && loopA === loopB,
      tooltipSaysHidden: covered.tooltip.includes('全屏应用运行中'),
      restoredAtOnce: restored.reason === 'visible' && restored.visible && restored.active,
      restoreNotSleepy: dozedAfterRestore === false,
      dozeClockAlive: controlDozes,
      manualWins: manualOverFullscreen.reason === 'manual' && !manualOverFullscreen.visible && !manualOverFullscreen.polling,
      staysHidden: staysHidden.reason === 'manual' && !staysHidden.visible,
      shownAgain: shownAgain.reason === 'visible' && shownAgain.visible && shownAgain.polling,
      noDetectorWhileHidden,
      shownByUser: shownByUser.reason === 'visible' && shownByUser.visible && shownByUser.polling,
      switchOffShows: switchOff.reason === 'visible' && switchOff.visible && !switchOff.polling,
      switchOnWatches: switchOn.reason === 'visible' && switchOn.polling,
      lockOutranks: lockedState.reason === 'system' && !lockedState.active && !lockedState.polling,
      noFlashAfterUnlock: unlockedIntoFullscreen.reason === 'fullscreen' && !unlockedIntoFullscreen.visible,
      unlockedFree: unlockedFree.reason === 'visible' && unlockedFree.visible,
      // while the detector runs the card says so; it only turns prominent when
      // the pet is actually out of the way
      pageVisible: pageVisible.autoHidden === false && pageVisible.watching && pageVisible.switchOn &&
        pageVisible.pillHidden === false && pageVisible.pillText === '全屏检测运行中',
      pageHidden: pageHidden.autoHidden === true && pageHidden.pillHidden === false &&
        pageHidden.pillText.includes('已自动隐藏') && pageHidden.status.includes('全屏免打扰'),
      pageBack: pageBack.autoHidden === false && pageBack.pillText === '全屏检测运行中',
      menuSaysHidden: menuWhileHidden,
      menuVisible: menuWhileVisible,
      helperAnswered: !!real,
      helperCadence: count1 - count0 >= 2,
      helperStoppedOnLock: pollingWhileLocked === false && helperStopped && helperExited,
      helperRestarts: answeredAgain,
    };
    const realHit = real ? (await import('./fullscreen-policy')).isFullscreenOnPetDisplay(real) : null;
    return {
      fullscreenCheck: {
        ...checks,
        states: { initial, oneSample, covered, restored, manualOverFullscreen, staysHidden, shownAgain, switchOff, switchOn,
          lockedState, unlockedIntoFullscreen, unlockedFree },
        whileHidden: { viewA, loopA, loopB, viewB },
        page: { pageVisible, pageHidden, pageBack },
        real: real ? { ...real, hit: realHit } : null,
        helper: { pid: helperPid, secondPid, samplesBefore: count0, samplesAfter: count1, restarted: count2 > count1 },
        ok: Object.values(checks).every(Boolean),
      },
    };
  }

  // "companion": the pomodoro and the reminders from end to end -- settings
  // page and menu, IPC, the scheduler, the tray, the cat's performance and its
  // bubble. The scheduler's clock is moved forward by hand, so minutes pass in
  // milliseconds; what is watched is everything around the clock.
  if (TEST_PROBE === 'companion') {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const before = store.all();
    const MIN = 60_000;
    patch({
      mode: 'rest', paused: false, bubblesEnabled: true, petName: '团子', personality: 'lively',
      pomodoroFocusMinutes: 5, pomodoroBreakMinutes: 5, pomodoroAutoNext: false,
      breakReminderEnabled: false, breakReminderMinutes: 45,
    });
    ctx.companion.action('reset');
    await wait(450);

    const settings = openSettingsWindow();
    if (settings.webContents.isLoading()) {
      await new Promise<void>((resolve) => settings.webContents.once('did-finish-load', () => resolve()));
    }
    /** run a snippet on the settings page, with a `wait` helper in scope */
    const page = async <T>(body: string): Promise<T> =>
      settings.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        ${body}
      })()`, true) as Promise<T>;
    type PetView = {
      companion: { focus: boolean; played: Record<string, number>; last: string; queued: string[] };
      base: string;
      override: string | null;
      moving: boolean;
    };
    const petView = () => js(`() => {
      const t = window.__petTest;
      const a = t.animState();
      return { companion: t.companionState(), base: a.base, override: a.override, moving: t.info().moving };
    }`) as Promise<PetView>;
    /** the overrides the animator shows, in order, until `until` holds or the time is up */
    const watchAnims = async (ms: number, until?: (seen: string[]) => boolean): Promise<string[]> => {
      const seen: string[] = [];
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const view = await petView();
        if (view.override && seen[seen.length - 1] !== view.override) seen.push(view.override);
        if (until?.(seen)) break;
        await wait(90);
      }
      return seen;
    };
    /** wait for the action on screen to finish (or give up) */
    const waitQuiet = async (ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && (await petView()).override !== null) await wait(100);
    };
    const bubble = ensureBubbleWindow();
    if (bubble.webContents.isLoading()) {
      await new Promise<void>((resolve) => bubble.webContents.once('did-finish-load', () => resolve()));
    }
    const readBubble = () => bubble.webContents.executeJavaScript(`({
      name: document.getElementById('bubble-name').textContent,
      text: document.getElementById('bubble-text').textContent,
      label: document.getElementById('bubble-period').textContent,
      shown: document.getElementById('bubble-card').classList.contains('show'),
    })`, true) as Promise<{ name: string; text: string; label: string; shown: boolean }>;
    /** every line this cat's personality has for a cue */
    const linesFor = (cue: string) => js(`() => {
      const texts = new Set();
      for (let i = 0; i < 80; i++) texts.add(window.__petTest.dialogueSample(${JSON.stringify(cue)}, 8 + (i % 12)).text);
      return [...texts];
    }`) as Promise<string[]>;
    const seconds = (label: string) => {
      const [minutes, secs] = label.split(':').map(Number);
      return minutes * 60 + secs;
    };
    /** the bubble said a line of this cue's pool, for this cat */
    const said = (line: { text: string; label: string; shown: boolean; name: string }, label: string, pool: string[]) =>
      line.shown && line.name === '团子' && line.label === label && pool.includes(line.text);

    // 1. start from the settings page
    const started = await page<{ phase: string; total: number; label: string; pill: string; time: string; primary: string;
      resetEnabled: boolean; status: string; page: string; focusInput: string }>(`
      document.querySelector('[data-tab="companion"]').click();
      await wait(200);
      document.getElementById('pomodoro-primary').click();
      await wait(500);
      const s = await window.settings.getCompanion();
      return {
        phase: s.pomodoro.phase, total: s.pomodoro.totalMs, label: s.pomodoro.remainingLabel,
        pill: document.getElementById('pomodoro-phase-pill').textContent,
        time: document.getElementById('pomodoro-time').textContent,
        primary: document.getElementById('pomodoro-primary').textContent,
        resetEnabled: !document.getElementById('pomodoro-reset').disabled,
        status: document.getElementById('settings-status').textContent,
        page: document.querySelector('[data-page].active').dataset.page,
        focusInput: document.getElementById('setting-pomo-focus-input').value,
      };`);

    // 2. the cat settles down, keeps still and quiet, and says so
    await wait(350);
    const focusView = await petView();
    const startBubble = await readBubble();
    const startLines = await linesFor('focus-start');
    const tooltipFocus = ctx.presence.trayTooltip();

    // 3. the page counts down with the tray
    await wait(1300);
    const live = await page<{ time: string; label: string }>(`
      const s = await window.settings.getCompanion();
      return { time: document.getElementById('pomodoro-time').textContent, label: s.pomodoro.remainingLabel };`);

    // 4. pause from the page: the cat is released and the tray says so
    const paused = await page<{ paused: boolean; primary: string; pill: string }>(`
      document.getElementById('pomodoro-primary').click();
      await wait(350);
      const s = await window.settings.getCompanion();
      return {
        paused: s.pomodoro.paused,
        primary: document.getElementById('pomodoro-primary').textContent,
        pill: document.getElementById('pomodoro-phase-pill').textContent,
      };`);
    await wait(200);
    const pausedView = await petView();
    const tooltipPaused = ctx.presence.trayTooltip();

    // 5. carry on from the menu
    menuItems(ctx).find((item) => item.label === '继续计时')?.click?.();
    await wait(450);
    const resumed = ctx.companion.snapshot().pomodoro.paused === false;
    const primaryAfterResume = await page<string>(`return document.getElementById('pomodoro-primary').textContent;`);

    // 6. the focus session ends while the cat is dozing: woken, then a stretch
    await js('window.__petTest.ageIdle(27000)');
    let asleep = false;
    for (let i = 0; i < 30 && !asleep; i++) {
      await wait(100);
      asleep = (await petView()).base === 'sleep';
    }
    ctx.companion.advance(5 * MIN + 1000);
    await wait(300);
    const atBreak = ctx.companion.snapshot().pomodoro;
    const endBubble = await readBubble();
    const endView = await petView();
    const endLines = await linesFor('focus-end');
    const endAnims = await watchAnims(7000, (seen) => seen.includes('stretch'));
    await waitQuiet(8000);

    // 7. the break ends: back to idle with a soft word
    ctx.companion.advance(5 * MIN + 1000);
    await wait(300);
    const atIdle = ctx.companion.snapshot().pomodoro;
    const breakView = await petView();
    const breakBubble = await readBubble();
    const breakLines = await linesFor('break-end');
    const breakAnims = await watchAnims(1500, (seen) => seen.includes('greet'));
    const tooltipIdle = ctx.presence.trayTooltip();
    await waitQuiet(7000);

    // 8. auto-next: the break runs straight into the next focus session
    ctx.companion.advance(31_000);
    patch({ pomodoroAutoNext: true });
    ctx.companion.action('start');
    await wait(300);
    ctx.companion.advance(5 * MIN + 1000);
    await wait(300);
    const intoBreak = ctx.companion.snapshot().pomodoro;
    await waitQuiet(8000);
    ctx.companion.advance(5 * MIN + 1000);
    await wait(300);
    const nextRound = ctx.companion.snapshot().pomodoro;
    const nextView = await petView();
    await waitQuiet(8000);
    const reset = await page<{ phase: string; autonext: boolean }>(`
      document.getElementById('pomodoro-reset').click();
      await wait(350);
      const autonext = document.getElementById('setting-pomo-autonext');
      autonext.checked = false;
      autonext.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(250);
      return {
        phase: (await window.settings.getCompanion()).pomodoro.phase,
        autonext: (await window.settings.getState()).config.pomodoroAutoNext,
      };`);

    // 9. the sedentary and water reminders, one after the other
    patch({ breakReminderEnabled: true, breakReminderMinutes: 10 });
    await wait(250);
    const armed = ctx.companion.snapshot().reminder;
    const reminderPill = await page<string>(`return document.getElementById('break-state-pill').textContent;`);
    ctx.companion.advance(10 * MIN);
    await wait(300);
    const sitView = await petView();
    const sitBubble = await readBubble();
    const sitAnims = await watchAnims(900, (seen) => seen.includes('stretch'));
    await waitQuiet(8000);
    ctx.companion.advance(10 * MIN);
    await wait(300);
    const waterView = await petView();
    const waterBubble = await readBubble();
    const waterAnims = await watchAnims(900, (seen) => seen.includes('greet'));
    await waitQuiet(8000);

    // 10. a reminder that falls due while the pet is hidden waits for it
    ctx.companion.advance(9 * MIN + 20_000);
    togglePetVisibility();
    await wait(250);
    ctx.companion.advance(41_000);
    await wait(250);
    const deferredCue = ctx.companion.pendingCue();
    const hiddenView = await petView();
    togglePetVisibility();
    await wait(450);
    const shownView = await petView();

    // ... and one that nobody sees in time is skipped, not replayed late
    ctx.companion.advance(9 * MIN + 20_000);
    togglePetVisibility();
    await wait(200);
    ctx.companion.advance(41_000);
    ctx.companion.advance(5 * MIN + 60_000);
    const expiredCue = ctx.companion.pendingCue();
    togglePetVisibility();
    await wait(450);
    const skippedView = await petView();

    // 11. a locked screen stops the clock and keeps what is left of the session
    ctx.companion.action('start');
    ctx.companion.advance(MIN);
    const beforeLock = ctx.companion.snapshot().pomodoro.remainingLabel;
    ctx.setScreenLocked(true);
    await wait(150);
    ctx.companion.advance(10 * MIN);
    const whileLocked = ctx.companion.snapshot().pomodoro.remainingLabel;
    ctx.setScreenLocked(false);
    await wait(150);
    ctx.companion.advance(MIN);
    const afterUnlock = ctx.companion.snapshot().pomodoro.remainingLabel;
    const menuStatus = menuItems(ctx).find((item) => (item.label ?? '').startsWith('番茄钟：'))?.label ?? '';

    // leave everything as it was found
    ctx.companion.action('reset');
    patch({
      mode: before.mode, paused: before.paused, bubblesEnabled: before.bubblesEnabled, petName: before.petName,
      personality: before.personality, pomodoroFocusMinutes: before.pomodoroFocusMinutes,
      pomodoroBreakMinutes: before.pomodoroBreakMinutes, pomodoroAutoNext: before.pomodoroAutoNext,
      breakReminderEnabled: before.breakReminderEnabled, breakReminderMinutes: before.breakReminderMinutes,
    });
    settings.close();
    hideBubble();

    const played = (view: PetView, cue: string) => view.companion.played[cue] ?? 0;
    const checks = {
      startedFromPage: started.phase === 'focus' && started.total === 5 * MIN && started.page === 'companion' &&
        started.focusInput === '5' && started.pill === '专注中' && started.primary === '暂停计时' && started.resetEnabled &&
        started.time === started.label && started.status.includes('番茄钟已开始'),
      catSettlesDown: focusView.companion.focus === true && played(focusView, 'focus-start') === 1 && !focusView.moving,
      startLineSaid: said(startBubble, '专注', startLines),
      tooltipCounts: tooltipFocus.includes('番茄钟：专注中'),
      pageCountsDown: Math.abs(seconds(live.time) - seconds(live.label)) <= 1 && seconds(live.label) < 5 * MIN,
      pausedFromPage: paused.paused === true && paused.primary === '继续计时' && paused.pill.includes('已暂停') &&
        pausedView.companion.focus === false && tooltipPaused.includes('已暂停'),
      resumedFromMenu: resumed && primaryAfterResume === '暂停计时',
      wokeToStretch: asleep && atBreak.phase === 'break' && atBreak.completed === 1 && played(endView, 'focus-end') === 1 &&
        !endView.companion.focus && endAnims.indexOf('wakeUp') >= 0 &&
        endAnims.indexOf('stretch') > endAnims.indexOf('wakeUp') && said(endBubble, '番茄钟', endLines),
      breakEndsSoftly: atIdle.phase === 'idle' && played(breakView, 'break-end') === 1 && breakAnims.includes('greet') &&
        said(breakBubble, '番茄钟', breakLines) && !tooltipIdle.includes('番茄钟：'),
      autoNext: intoBreak.phase === 'break' && nextRound.phase === 'focus' && nextRound.completed === 2 &&
        played(nextView, 'next-round') === 1,
      resetFromPage: reset.phase === 'idle' && reset.autonext === false,
      reminderArmed: armed.enabled && armed.intervalMs === 10 * MIN && armed.remainingLabel === '10:00' &&
        reminderPill.includes('每 10 分钟'),
      sitReminder: played(sitView, 'sit-break') === 1 && sitAnims.includes('stretch') && sitBubble.label === '久坐提醒',
      waterReminder: played(waterView, 'water-break') === 1 && waterAnims.includes('greet') && waterBubble.label === '喝水提醒',
      reminderWaits: deferredCue === 'sit-break' && played(hiddenView, 'sit-break') === 1 && played(shownView, 'sit-break') === 2,
      reminderSkipped: expiredCue === null && played(skippedView, 'water-break') === 1,
      lockStopsClock: beforeLock === '4:00' && whileLocked === '4:00' && afterUnlock === '3:00',
      menuCounts: menuStatus.startsWith('番茄钟：专注中'),
    };
    return {
      companionCheck: {
        ...checks,
        started, live, paused, tooltipFocus, tooltipPaused, tooltipIdle,
        cues: {
          start: { focus: focusView.companion.focus, bubble: startBubble, pool: startLines },
          focusEnd: { asleep, phase: atBreak.phase, completed: atBreak.completed, anims: endAnims, bubble: endBubble, pool: endLines },
          breakEnd: { phase: atIdle.phase, anims: breakAnims, bubble: breakBubble, pool: breakLines },
          nextRound: { intoBreak: intoBreak.phase, phase: nextRound.phase, completed: nextRound.completed },
          sit: { anims: sitAnims, label: sitBubble.label },
          water: { anims: waterAnims, label: waterBubble.label },
        },
        reminder: { armed, pill: reminderPill, deferredCue, expiredCue, played: shownView.companion.played },
        clock: { beforeLock, whileLocked, afterUnlock, menuStatus },
        ok: Object.values(checks).every(Boolean),
      },
    };
  }

  if (TEST_PROBE === 'settings') {
    return runSettingsProbe({ openSettingsWindow, store, autostartMatches, applyAutostart });
  }

  if (TEST_PROBE === 'power') {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const read = async () => await js(`() => {
      const d = window.__petDiag;
      return d ? {
        active: d.active, powerSaving: d.powerSaving, motionHz: d.motionHz,
        loopCount: d.loopCount, activityResets: d.activityResets,
      } : null;
    }`) as {
      active: boolean; powerSaving: boolean; motionHz: number;
      loopCount: number; activityResets: number;
    } | null;
    await js('window.__petTrace = true;');
    await wait(120);
    const initial = await read();
    await wait(140);
    const running = await read();
    const pausedBefore = store.all().paused;

    togglePetVisibility();
    await wait(70);
    const hidden = await read();
    const hiddenLoop = hidden?.loopCount ?? -1;
    const hiddenCursorStopped = !ctx.isCursorPolling();
    const hiddenInvisible = win?.isVisible() === false;
    await wait(180);
    const hiddenLater = await read();

    togglePetVisibility();
    await wait(120);
    const restored = await read();

    ctx.setScreenLocked(true);
    await wait(70);
    const locked = await read();
    const lockedLoop = locked?.loopCount ?? -1;
    await wait(160);
    const lockedLater = await read();
    ctx.setScreenLocked(false);
    await wait(100);

    applyPowerSaving(true);
    await wait(100);
    const saver = await read();
    applyPowerSaving(false);
    await wait(100);
    const normal = await read();
    refreshPowerSaving();

    const result = {
      initialActive: initial?.active === true,
      baselineAdvanced: !!running && !!initial && running.loopCount > initial.loopCount,
      hiddenStopped: hidden?.active === false && hiddenLater?.loopCount === hiddenLoop,
      hiddenInvisible,
      hiddenCursorStopped,
      restored: restored?.active === true && restored.loopCount > hiddenLoop &&
        restored.activityResets > (initial?.activityResets ?? 0),
      lockStopped: locked?.active === false && lockedLater?.loopCount === lockedLoop,
      saver30Hz: saver?.powerSaving === true && saver.motionHz === 30,
      normal60Hz: normal?.powerSaving === false && normal.motionHz === 60,
      pausedPreserved: store.all().paused === pausedBefore,
      onBattery: powerMonitor.isOnBatteryPower(),
    };
    const { onBattery, ...checks } = result;
    return { powerCheck: { ...result, ok: Object.values(checks).every(Boolean) } };
  }

  if (TEST_PROBE === 'display') {
    const primary = screen.getPrimaryDisplay();
    patch({ displayId: primary.id, x: null, y: null });
    await new Promise((r) => setTimeout(r, 450));
    const fixedDiag = (await js('window.__petDiag ?? null')) as SmokeDiag | null;
    const fixedArea = activeArea();
    const fixedInside = !!fixedDiag &&
      fixedDiag.pos.x >= fixedArea.x && fixedDiag.pos.x <= fixedArea.x + fixedArea.width &&
      fixedDiag.pos.y >= fixedArea.y && fixedDiag.pos.y <= fixedArea.y + fixedArea.height;

    patch({ displayId: null });
    ctx.handleDisplayChange();
    await new Promise((r) => setTimeout(r, 250));
    const autoArea = activeArea();
    const autoPreserved = autoArea.x === primary.workArea.x && autoArea.y === primary.workArea.y &&
      autoArea.width === primary.workArea.width && autoArea.height === primary.workArea.height;

    // Simulate a stale off-screen position after a display is removed. Main must
    // clamp the native window even before the renderer's next animation tick.
    moveWindowToAnchor(autoArea.x - 10000, autoArea.y + 10000);
    const b = win!.getContentBounds();
    const s = spriteSize(store.all().scale);
    const actualAnchor = { x: b.x + WINDOW_PAD + s.w / 2, y: b.y + WINDOW_PAD + s.h };
    const expected = ctx.clampAnchorToArea(autoArea.x - 10000, autoArea.y + 10000, autoArea, store.all().scale);
    const clamped = Math.abs(actualAnchor.x - expected.x) <= 1 && Math.abs(actualAnchor.y - expected.y) <= 1;
    return {
      displayCheck: {
        displays: screen.getAllDisplays().map((d) => ({ id: d.id, scaleFactor: d.scaleFactor, workArea: d.workArea })),
        fixedInside,
        autoPreserved,
        clamped,
        actualAnchor,
        expected,
        ok: fixedInside && autoPreserved && clamped,
      },
    };
  }

  return { probe: TEST_PROBE };
}
