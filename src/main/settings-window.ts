import { BrowserWindow, type NativeImage } from 'electron';
import type { CompanionSnapshot, SettingsState } from '../shared/ipc';
import type { SettingsTheme } from './config';

export interface SettingsWindowOptions {
  htmlPath: string;
  preloadPath: string;
  getIcon: () => NativeImage;
  getTheme: () => SettingsTheme;
  getState: () => SettingsState;
  onVisibilityChange: () => void;
}

export class SettingsWindowController {
  private win: BrowserWindow | null = null;

  constructor(private readonly options: SettingsWindowOptions) {}

  isOpen(): boolean {
    return !!this.win && !this.win.isDestroyed();
  }

  getWindow(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  sendState(state: SettingsState): void {
    if (this.isOpen()) this.win?.webContents.send('settings:state', state);
  }

  sendCompanion(snapshot: CompanionSnapshot): void {
    if (this.isOpen()) this.win?.webContents.send('settings:companion', snapshot);
  }

  setThemeBackground(theme: SettingsTheme): void {
    if (this.isOpen()) this.win?.setBackgroundColor(theme === 'pixel' ? '#f5efe2' : '#f7f4ef');
  }

  open(automated: boolean): BrowserWindow {
    // An automated run is started from a background shell while somebody may be
    // typing in another program. Its settings window is driven through script,
    // never through the keyboard or mouse, so it is shown without being activated
    // and lets real clicks through to whatever is underneath. A window opened by
    // the user behaves as any other: it comes to the front and takes the keyboard.
    if (this.win && !this.win.isDestroyed()) {
      if (automated) this.win.showInactive();
      else {
        this.win.show();
        this.win.focus();
      }
      this.sendState(this.options.getState());
      this.options.onVisibilityChange();
      return this.win;
    }
    const themeBg = this.options.getTheme() === 'pixel' ? '#f5efe2' : '#f7f4ef';
    const created = new BrowserWindow({
      width: 880,
      height: 660,
      minWidth: 680,
      minHeight: 520,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: themeBg,
      title: 'CalicoPet 设置中心',
      icon: this.options.getIcon(),
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    this.win = created;
    created.once('ready-to-show', () => {
      if (automated) created.showInactive();
      else created.show();
    });
    if (automated) created.setIgnoreMouseEvents(true);
    created.on('closed', () => {
      if (this.win === created) this.win = null;
      this.options.onVisibilityChange();
    });
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    created.webContents.on('will-navigate', (event, url) => {
      if (url !== created.webContents.getURL()) event.preventDefault();
    });
    created.webContents.on('did-finish-load', () => this.sendState(this.options.getState()));
    this.options.onVisibilityChange();
    void created.loadFile(this.options.htmlPath).catch((err) => {
      console.error('[settings] failed to load:', err);
    });
    return created;
  }
}
