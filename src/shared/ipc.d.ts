/**
 * IPC contracts shared by the main process and the pages it hosts.
 *
 * Declaration-only on purpose (like pet-config.d.ts): both TypeScript projects
 * import these types and neither emits anything for them, so a field renamed on
 * one side breaks the other side's typecheck instead of turning into a silent
 * `undefined` at runtime. Before this file each contract existed twice -- once
 * in the preload that implements it and once in the page that consumes it.
 */
import type { PetConfig } from './pet-config';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameInfo {
  config: PetConfig;
  /** the pet window's rectangle in screen (content-area DIP) coordinates */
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

/** the pet page's whole view of the main process */
export interface PetBridge {
  ready(): Promise<FrameInfo>;
  /** test-only generic config mutation; rejected by main outside automated runs */
  patch(part: Partial<PetConfig>): Promise<PetConfig>;
  /** persist only the pet position; production renderers cannot mutate other settings */
  setPosition(pos: { x: number; y: number; facing: 1 | -1 }): void;
  /** report the pet's feet position in work-area coordinates */
  setPos(pos: { x: number; y: number; seq: number; displayPoint?: { x: number; y: number } }): void;
  setShape(rects: Rect[]): void;
  requestFrame(): void;
  openMenu(): void;
  /** bring the window to the front of the Z order; it cannot do so itself (see main.ts) */
  raise(): void;
  showBubble(payload: { name: string; text: string; kind: string; period: string }): void;
  reportError(message: string): void;
  flushPosition(pos: { x: number; y: number; facing: 1 | -1 }): void;
  quit(): void;
  /** test-only: the window's real bounds, answered synchronously */
  realBounds(): { x: number; y: number } | null;
  onConfig(cb: (cfg: PetConfig) => void): void;
  onFrame(cb: (info: FrameInfo) => void): void;
  /**
   * The window was moved to this origin (screen coordinates). Input handling
   * converts pointer client coordinates to screen coordinates with this value, so
   * losing it makes every hit test land in the wrong place.
   */
  onWindowMoved(cb: (origin: { x: number; y: number; width: number; height: number; seq: number }) => void): void;
  /** global cursor position in screen coordinates (see main: syncCursorPolling) */
  onCursor(cb: (pos: { x: number; y: number }) => void): void;
  onRecenter(cb: (info: FrameInfo) => void): void;
  onPat(cb: () => void): void;
  onActivity(cb: (active: boolean) => void): void;
  onPowerSaving(cb: (enabled: boolean) => void): void;
  onNaturalPreview(cb: (key: string) => void): void;
}

export interface DisplayOption {
  id: number;
  width: number;
  height: number;
  primary: boolean;
}

export interface PluginOption {
  name: string;
  hasManifest: boolean;
}

export interface SettingsState {
  config: PetConfig;
  version: string;
  hidden: boolean;
  displays: DisplayOption[];
  plugins: PluginOption[];
}

export interface SettingsBridge {
  getState(): Promise<SettingsState>;
  patch(part: Partial<PetConfig>): Promise<PetConfig>;
  close(): void;
  toggleHidden(): void;
  openPlugins(): Promise<string>;
  openRepository(): Promise<void>;
  previewNatural(key: string): Promise<void>;
  onState(cb: (state: SettingsState) => void): void;
}

export interface BubblePayload {
  name: string;
  text: string;
  kind: string;
  period: string;
}

export interface BubblePlacement {
  placement: 'above' | 'below';
  tailX: number;
}

/** the bubble page's view of the main process (it only listens) */
export interface BubbleBridge {
  onShow(cb: (payload: BubblePayload) => void): void;
  onPlacement(cb: (placement: BubblePlacement) => void): void;
}
