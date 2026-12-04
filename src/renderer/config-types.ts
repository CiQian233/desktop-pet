/** Renderer-side contract; the schema itself is shared with the main process. */
import type { PetConfig } from '../shared/pet-config';

export type {
  NaturalFrequency,
  PetConfig,
  PetMode,
  PetPersonality,
  PetScale,
  RoamSpeed,
} from '../shared/pet-config';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameInfo {
  config: PetConfig;
  /** the pet window's rectangle in screen coordinates */
  windowRect: Rect;
  workArea: Rect;
  pad: number;
  version: string;
  activityActive: boolean;
  powerSaving: boolean;
  /** true only for automated runs; enables the renderer's introspection hook */
  testMode: boolean;
  /** test-only switches that exercise the real startup/idle scheduling paths */
  forceGreet?: boolean;
  fastIdle?: boolean;
}

export interface Bridge {
  ready(): Promise<FrameInfo>;
  /** test-only generic config mutation; rejected by main outside automated runs */
  patch(part: Partial<PetConfig>): Promise<PetConfig>;
  /** persist only the pet position; production renderers cannot mutate other settings */
  setPosition(pos: { x: number; y: number; facing: 1 | -1 }): void;
  setPos(pos: { x: number; y: number; seq: number; displayPoint?: { x: number; y: number } }): void;
  setShape(rects: Rect[]): void;
  requestFrame(): void;
  openMenu(): void;
  showBubble(payload: { name: string; text: string; kind: string; period: string }): void;
  reportError(message: string): void;
  flushPosition(pos: { x: number; y: number; facing: 1 | -1 }): void;
  quit(): void;
  realBounds(): { x: number; y: number } | null;
  onConfig(cb: (cfg: PetConfig) => void): void;
  onFrame(cb: (info: FrameInfo) => void): void;
  /**
   * The window was moved to this origin (screen coordinates). Input handling
   * converts pointer client coordinates to screen coordinates with this value, so
   * losing it makes every hit test land in the wrong place.
   */
  onWindowMoved(cb: (origin: { x: number; y: number; width: number; height: number; seq: number }) => void): void;
  /** global cursor position in screen coordinates; the only cursor source that
   *  works outside the pet's own window (see main: syncCursorPolling) */
  onCursor(cb: (pos: { x: number; y: number }) => void): void;
  onRecenter(cb: (info: FrameInfo) => void): void;
  onPat(cb: () => void): void;
  onActivity(cb: (active: boolean) => void): void;
  onPowerSaving(cb: (enabled: boolean) => void): void;
  onNaturalPreview(cb: (key: string) => void): void;
}

declare global {
  interface Window {
    pet: Bridge;
  }
}
