import { app, nativeImage, type MenuItemConstructorOptions } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { COAT_LABELS, PET_COATS, type PetCoat, type PetConfig } from './config';
import { formatCountdown } from './companion-core';
import type { PresenceReason } from './fullscreen-policy';
import type { CompanionAction, CompanionSnapshot } from '../shared/ipc';

export function trayImage(isPacked: boolean, appDir: string): Electron.NativeImage {
  const file = isPacked
    ? join(process.resourcesPath, 'app.asar', 'assets', 'tray.png')
    : join(appDir, 'assets', 'tray.png');
  const img = nativeImage.createFromPath(existsSync(file) ? file : join(appDir, 'assets', 'tray.png'));
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

/** "专注中 18:42" or "已暂停 · 休息中 03:05"; empty with no session */
export function pomodoroLabel(snapshot: CompanionSnapshot): string {
  const state = snapshot.pomodoro;
  if (state.phase === 'idle') return '';
  const phase = state.phase === 'focus' ? '专注中' : '休息中';
  return state.paused ? `已暂停 · ${phase} ${formatCountdown(state.remainingMs)}` : `${phase} ${formatCountdown(state.remainingMs)}`;
}

export function formatTrayTooltip(opts: {
  trayNotice: string | null;
  presenceReason: PresenceReason;
  snapshot: CompanionSnapshot;
}): string {
  const parts: string[] = [];
  if (opts.trayNotice) {
    parts.push(opts.trayNotice);
  } else {
    if (opts.presenceReason === 'fullscreen') parts.push('全屏应用运行中 · 桌宠已自动隐藏');
    const timer = pomodoroLabel(opts.snapshot);
    if (timer) parts.push(`番茄钟：${timer}`);
    parts.push('左键摸头 / 右键菜单');
  }
  return `桌宠猫咪 · ${parts.join(' · ')}`;
}

export interface TrayMenuOptions {
  config: PetConfig;
  snapshot: CompanionSnapshot;
  manuallyHidden: boolean;
  presenceReason: PresenceReason;
  onTogglePaused: () => void;
  onToggleVisibility: () => void;
  onSelectCoat: (coat: PetCoat) => void;
  onCompanionAction: (action: CompanionAction) => void;
  onOpenSettings: () => void;
  onQuit: () => void;
}

export function buildMenuTemplate(opts: TrayMenuOptions): MenuItemConstructorOptions[] {
  const { config: cfg, snapshot, manuallyHidden, presenceReason } = opts;
  const pomodoro = snapshot.pomodoro;
  const timerStatus = pomodoro.phase === 'idle'
    ? '番茄钟：未开始'
    : `番茄钟：${pomodoroLabel(snapshot)}`;
  const timerControl: MenuItemConstructorOptions = pomodoro.phase === 'idle'
    ? { label: '开始专注', click: () => opts.onCompanionAction('start') }
    : pomodoro.paused
      ? { label: '继续计时', click: () => opts.onCompanionAction('resume') }
      : { label: '暂停计时', click: () => opts.onCompanionAction('pause') };
  return [
    { label: cfg.paused ? '继续动作' : '暂停动作', click: () => opts.onTogglePaused() },
    { label: manuallyHidden ? '显示桌宠' : '隐藏桌宠', click: () => opts.onToggleVisibility() },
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
        click: () => opts.onSelectCoat(coat),
      })),
    },
    {
      label: '番茄钟',
      submenu: [
        { label: timerStatus, enabled: false },
        timerControl,
        { label: '重置', enabled: pomodoro.phase !== 'idle', click: () => opts.onCompanionAction('reset') },
      ],
    },
    { type: 'separator' },
    { label: '设置中心…', click: () => opts.onOpenSettings() },
    { type: 'separator' },
    { label: `CalicoPet v${app.getVersion()}`, enabled: false },
    { label: '退出', click: () => opts.onQuit() },
  ];
}
