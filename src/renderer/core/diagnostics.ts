import type { PetConfig } from '../config-types';
import {
  CALICO_PALETTE,
  STRUCTURAL_KEYS,
  buildColorLut,
  coatPalette,
  packRgb,
  remapRgba,
  type PaletteKey,
} from './coats';
import type { CoatFrames } from './coat-bitmap';
import type { DialogueKind, DialogueLine } from './dialogue';

export interface InputStats {
  down: number;
  up: number;
  move: number;
  hit: number;
  dragStarts: number;
  cancel: number;
  mask: boolean;
  maskCell: string;
}

export interface PetDiagnostics {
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
  speed: number;
  anim?: { active: string; override: string | null; persistent: boolean };
  pos: { x: number; y: number; ground: boolean };
  facing: 1 | -1;
  roamSpeed: string;
  hitBox: { x: number; y: number; w: number; h: number } | null;
  windowRect: { x: number; y: number; width: number; height: number };
  windowMoved?: { count: number; last: { x: number; y: number } };
  input: InputStats;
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
  wander?: Record<string, unknown>;
  dialogue?: {
    shown: number;
    lastKind: string;
    lastPeriod: string;
    randomScheduled: boolean;
    enabled: boolean;
    randomEnabled: boolean;
  };
  natural?: {
    played: number;
    last: string;
    randomScheduled: boolean;
    enabled: boolean;
    frequency: string;
  };
  coat: { current: string; framesBuilt: number };
  companion: { focus: boolean; played: Record<string, number>; last: string; queued: string[] };
}

export interface CoatAudit {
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
  sourceColours: number[];
  outlineChanged: number;
  structuralChanged: number;
  unmappedColours: number[];
  passthrough: boolean;
  framesBuilt: number;
  ok: boolean;
}

export interface PixelAuditResult {
  stalePixels: number;
  missingPixels: number;
  changedPixels: number;
  mismatchedPixels: number;
  expectedDataUrl: string;
}

export interface PetTestHook {
  beginDrag(x: number, y: number): boolean;
  updateDrag(x: number, y: number): void;
  finishDrag(): void;
  trayPat(): void;
  hitTest(x: number, y: number): boolean;
  info(): unknown;
  currentFrame(): HTMLImageElement;
  pixelAudit(): PixelAuditResult;
  patch(part: Record<string, unknown>): Promise<unknown>;
  coatAudit(): CoatAudit;
  companionState(): { focus: boolean; played: Record<string, number>; last: string; queued: string[] };
  home(): { x: number; y: number };
  animState(): unknown;
  say(kind: DialogueKind, hour?: number): DialogueLine | null;
  dialogueSample(kind: DialogueKind, hour: number): DialogueLine;
  playNatural(key: string): boolean;
  naturalState(): { played: number; last: string; randomScheduled: boolean; enabled: boolean; frequency: string };
  ageIdle(ms: number): void;
}

export function runPixelAudit(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  referenceCanvas: HTMLCanvasElement,
): PixelAuditResult {
  const ectx = referenceCanvas.getContext('2d', { willReadFrequently: true })!;
  const actualData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const expectedData = ectx.getImageData(0, 0, referenceCanvas.width, referenceCanvas.height).data;
  let stalePixels = 0;
  let missingPixels = 0;
  let changedPixels = 0;
  let mismatchedPixels = 0;
  for (let i = 0; i < actualData.length; i += 4) {
    const different =
      actualData[i] !== expectedData[i] ||
      actualData[i + 1] !== expectedData[i + 1] ||
      actualData[i + 2] !== expectedData[i + 2] ||
      actualData[i + 3] !== expectedData[i + 3];
    if (!different) continue;
    mismatchedPixels++;
    if (actualData[i + 3] > 0 && expectedData[i + 3] === 0) stalePixels++;
    else if (actualData[i + 3] === 0 && expectedData[i + 3] > 0) missingPixels++;
    else changedPixels++;
  }
  return {
    stalePixels,
    missingPixels,
    changedPixels,
    mismatchedPixels,
    expectedDataUrl: referenceCanvas.toDataURL('image/png'),
  };
}

function passthroughMatchesCoat(coat: PetConfig['coat'], passthrough: boolean): boolean {
  return coat === 'calico' ? passthrough : !passthrough;
}

export function runCoatAudit(opts: {
  source: HTMLImageElement;
  coat: PetConfig['coat'];
  nativeW: number;
  nativeH: number;
  spriteW: number;
  spriteH: number;
  facing: 1 | -1;
  scale: number;
  rect: { left: number; top: number; width: number; height: number };
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  coatFrames: CoatFrames;
}): CoatAudit {
  const { source, coat, nativeW: w, nativeH: h, spriteW, spriteH, facing, scale, rect, canvas, ctx, coatFrames } = opts;

  const native = document.createElement('canvas');
  native.width = w;
  native.height = h;
  const nctx = native.getContext('2d', { willReadFrequently: true })!;
  nctx.imageSmoothingEnabled = false;
  nctx.drawImage(source, 0, 0);
  const origin = nctx.getImageData(0, 0, w, h).data;

  const expectedData = new Uint8ClampedArray(origin);
  const lut = buildColorLut(coat);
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
    const [r, g, b] = coatPalette(coat)[key];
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
    if (!known.has(before)) unmappedColours.add(before);
    if (before === outline && after !== outline) outlineChanged++;
    if (structural.has(before) && after !== before) structuralChanged++;
  }

  const expectedNative = document.createElement('canvas');
  expectedNative.width = w;
  expectedNative.height = h;
  expectedNative.getContext('2d')!.putImageData(new ImageData(expectedData, w, h), 0, 0);
  const scaled = document.createElement('canvas');
  scaled.width = spriteW;
  scaled.height = spriteH;
  const sctx = scaled.getContext('2d', { willReadFrequently: true })!;
  sctx.imageSmoothingEnabled = false;
  if (facing > 0) {
    sctx.save();
    sctx.translate(scaled.width, 0);
    sctx.scale(-1, 1);
    sctx.drawImage(expectedNative, 0, 0, scaled.width, scaled.height);
    sctx.restore();
  } else {
    sctx.drawImage(expectedNative, 0, 0, scaled.width, scaled.height);
  }
  const board = document.createElement('canvas');
  board.width = canvas.width;
  board.height = canvas.height;
  const bctx = board.getContext('2d', { willReadFrequently: true })!;
  bctx.imageSmoothingEnabled = false;
  bctx.drawImage(scaled, rect.left, rect.top, rect.width, rect.height);

  const expected = bctx.getImageData(0, 0, board.width, board.height).data;
  const actual = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let stalePixels = 0;
  let missingPixels = 0;
  let changedPixels = 0;
  let mismatchedPixels = 0;
  const alphaValues = new Set<number>();
  const unexpectedColors = new Set<number>();
  for (let i = 0; i < actual.length; i += 4) {
    if (
      actual[i] !== expected[i] ||
      actual[i + 1] !== expected[i + 1] ||
      actual[i + 2] !== expected[i + 2] ||
      actual[i + 3] !== expected[i + 3]
    ) {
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
  const passthrough = coatFrames.for(source, coat) === source;
  return {
    coat,
    frame: source.src.split('/').pop() ?? source.src,
    facing,
    scale,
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
    unmappedColours: [...unmappedColours],
    passthrough,
    framesBuilt: coatFrames.built,
    ok:
      mismatchedPixels === 0 &&
      unexpectedColors.size === 0 &&
      outlineChanged === 0 &&
      structuralChanged === 0 &&
      unmappedColours.size === 0 &&
      alphaValues.size > 0 &&
      [...alphaValues].every((a) => a === 255) &&
      passthroughMatchesCoat(coat, passthrough),
  };
}
