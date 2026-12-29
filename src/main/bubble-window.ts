import { BrowserWindow, type Rectangle } from 'electron';
import { bubbleDurationMs } from './bubble-timing';
import type { BubblePayload, BubblePlacement } from '../shared/ipc';
import type { PetConfig } from './config';

export const BUBBLE_SIZE = { width: 340, height: 104 };

export interface BubbleControllerOptions {
  getArea: () => Rectangle;
  getPetRect: () => Rectangle;
  getConfig: () => PetConfig;
  isActivityActive: () => boolean;
  bubbleHtmlPath: string;
  preloadPath: string;
}

/**
 * Separate click-through speech bubble window that never expands the pet's
 * native hit shape. Positions itself BEFORE showing to avoid single-frame jumps.
 */
export class BubbleController {
  private win: BrowserWindow | null = null;
  private loaded = false;
  private hideTimer: NodeJS.Timeout | null = null;
  private pending: BubblePayload | null = null;
  private lastPlacement: BubblePlacement | null = null;
  private lastBounds: { x: number; y: number } | null = null;

  constructor(private readonly options: BubbleControllerOptions) {}

  position(force = false): void {
    const target = this.win;
    if (!target || target.isDestroyed()) return;
    if (!force && !target.isVisible()) return;
    const area = this.options.getArea();
    const rect = this.options.getPetRect();
    const x = Math.max(area.x, Math.min(
      Math.round(rect.x + rect.width / 2 - BUBBLE_SIZE.width / 2),
      area.x + area.width - BUBBLE_SIZE.width,
    ));
    const above = rect.y - BUBBLE_SIZE.height - 7;
    const below = rect.y + rect.height + 7;
    const placement: 'above' | 'below' = above >= area.y ? 'above' : 'below';
    const rawY = placement === 'above' ? above : Math.min(below, area.y + area.height - BUBBLE_SIZE.height);
    const y = Math.max(area.y, rawY);

    if (
      force ||
      !this.lastBounds ||
      Math.abs(x - this.lastBounds.x) >= 2 ||
      Math.abs(y - this.lastBounds.y) >= 2
    ) {
      target.setContentBounds({ x, y, ...BUBBLE_SIZE });
      this.lastBounds = { x, y };
    }

    const tailX = Math.max(24, Math.min(BUBBLE_SIZE.width - 24,
      Math.round(rect.x + rect.width / 2 - x)));
    if (
      this.loaded &&
      (!this.lastPlacement ||
        this.lastPlacement.placement !== placement ||
        this.lastPlacement.tailX !== tailX)
    ) {
      this.lastPlacement = { placement, tailX };
      target.webContents.send('bubble:placement', this.lastPlacement);
    }
  }

  ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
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
      alwaysOnTop: this.options.getConfig().alwaysOnTop,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.win = created;
    this.loaded = false;
    this.lastPlacement = null;
    this.lastBounds = null;
    created.setIgnoreMouseEvents(true);
    created.setAlwaysOnTop(this.options.getConfig().alwaysOnTop, 'screen-saver');
    created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    created.on('closed', () => {
      if (this.win === created) this.win = null;
      this.loaded = false;
      this.pending = null;
      this.lastPlacement = null;
      this.lastBounds = null;
    });
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    created.webContents.on('will-navigate', (event, url) => {
      if (url !== created.webContents.getURL()) event.preventDefault();
    });
    created.webContents.on('did-finish-load', () => {
      this.loaded = true;
      this.lastPlacement = null;
      this.lastBounds = null;
      if (this.pending) {
        created.webContents.send('bubble:show', this.pending);
        this.position(true);
        if (!created.isVisible()) created.showInactive();
      }
    });
    void created.loadFile(this.options.bubbleHtmlPath).catch((err) => {
      console.error('[bubble] failed to load:', err);
    });
    return created;
  }

  show(payload: { name?: unknown; text?: unknown; kind?: unknown; period?: unknown }): void {
    const cfg = this.options.getConfig();
    if (!cfg.bubblesEnabled || !this.options.isActivityActive()) return;
    const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 80) : '';
    if (!text) return;
    const clean: BubblePayload = {
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 12) : cfg.petName,
      text,
      kind: typeof payload.kind === 'string' ? payload.kind.slice(0, 16) : 'random',
      period: typeof payload.period === 'string' ? payload.period.slice(0, 16) : '',
    };
    const created = this.ensureWindow();
    this.pending = clean;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.hide(), bubbleDurationMs(clean.text, clean.kind));
    if (this.loaded) {
      created.webContents.send('bubble:show', clean);
      this.position(true);
      if (!created.isVisible()) created.showInactive();
    }
  }

  hide(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.pending = null;
    this.lastBounds = null;
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  setAlwaysOnTop(on: boolean): void {
    if (this.win && !this.win.isDestroyed()) this.win.setAlwaysOnTop(on, 'screen-saver');
  }

  dispose(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.pending = null;
    this.lastBounds = null;
  }
}
