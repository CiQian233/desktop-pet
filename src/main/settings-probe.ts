import { app, type BrowserWindow } from 'electron';

import type { ConfigStore } from './config';

interface SettingsProbeContext {
  openSettingsWindow(): BrowserWindow;
  store: ConfigStore;
  autostartMatches(enabled: boolean): boolean;
  applyAutostart(enabled: boolean): void;
}

/** Settings UI, real IPC, persistence feedback and isolated autostart readback. */
export async function runSettingsProbe(context: SettingsProbeContext): Promise<Record<string, unknown>> {
  const { openSettingsWindow, store, autostartMatches, applyAutostart } = context;
  const settings = openSettingsWindow();
  if (settings.webContents.isLoading()) {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('settings page load timed out')), 8000);
      settings.webContents.once('did-finish-load', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
  const report = await settings.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const before = await window.settings.getState();
    const tabs = [...document.querySelectorAll('[data-tab]')].map((node) => node.dataset.tab);
    const pages = [...document.querySelectorAll('[data-page]')].map((node) => node.dataset.page);
    const footer = document.querySelector('footer').getBoundingClientRect();
    const pagesBox = document.querySelector('.pages');
    const naturalVisibleOrScrollable = footer.bottom <= window.innerHeight + 1 &&
      (pagesBox.scrollHeight <= pagesBox.clientHeight + 1 || pagesBox.clientHeight < window.innerHeight);
    const defaultTheme = document.documentElement.dataset.theme;
    document.querySelector('[data-tab="appearance"]').click();
    const pixelCard = document.querySelector('[data-theme-choice="pixel"]');
    pixelCard.click();
    await wait(220);
    const afterPixel = await window.settings.getState();
    const pixelApplied = document.documentElement.dataset.theme === 'pixel' && afterPixel.config.settingsTheme === 'pixel';
    document.querySelector('[data-theme-choice="warm"]').click();
    await wait(220);
    const afterWarm = await window.settings.getState();
    const warmRestored = document.documentElement.dataset.theme === 'warm' && afterWarm.config.settingsTheme === 'warm';
    const select = document.getElementById('setting-scale');
    const wanted = before.config.scale === 4 ? 3 : 4;
    select.value = String(wanted);
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(350);
    const changed = await window.settings.getState();
    const visiblePage = document.querySelector('[data-page].active')?.dataset.page ?? '';
    await window.settings.patch({ scale: before.config.scale });
    const restored = await window.settings.getState();
    return {
      tabs, pages, visiblePage, version: before.version,
      defaultTheme, pixelApplied, warmRestored, naturalVisibleOrScrollable,
      beforeScale: before.config.scale,
      changedScale: changed.config.scale,
      restoredScale: restored.config.scale,
      displayOptions: document.getElementById('setting-display').options.length,
      successStatus: document.getElementById('settings-status').textContent,
      successHasErrorClass: document.getElementById('settings-status').classList.contains('is-error'),
      naturalFieldsLabeled: Boolean(
        document.getElementById('setting-natural').closest('label.field') &&
        document.getElementById('setting-natural-frequency').closest('label.field'),
      ),
      activeTabSelected: document.querySelector('[data-tab="appearance"]').getAttribute('aria-selected') === 'true',
    };
  })()`, true) as {
    tabs: string[]; pages: string[]; visiblePage: string; version: string;
    defaultTheme: string; pixelApplied: boolean; warmRestored: boolean; naturalVisibleOrScrollable: boolean;
    beforeScale: number; changedScale: number; restoredScale: number; displayOptions: number; successStatus: string;
    successHasErrorClass: boolean; naturalFieldsLabeled: boolean; activeTabSelected: boolean;
  };

  process.env.PET_TEST_SAVE_FAILURE = '1';
  const saveFailure = await settings.webContents.executeJavaScript(`(async () => {
    const input = document.getElementById('setting-name');
    input.value = '保存失败负例';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 140));
    const status = document.getElementById('settings-status');
    const text = status.textContent;
    return { error: text.includes('设置失败') ? text : '', status: text, isError: status.classList.contains('is-error') };
  })()`, true) as { error: string; status: string; isError: boolean };
  delete process.env.PET_TEST_SAVE_FAILURE;
  const saveFailureReported = saveFailure.error.includes('保存失败') &&
    saveFailure.status.includes('保存失败') && !saveFailure.status.includes('已应用并保存') && saveFailure.isError;

  // The name is the only free text field: a blank one must be refused and the
  // page put back in sync with what is really stored, not reported as saved.
  const nameBefore = store.all().petName;
  const blankName = await settings.webContents.executeJavaScript(`(async () => {
    const input = document.getElementById('setting-name');
    input.value = '   ';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 140));
    return { status: document.getElementById('settings-status').textContent, shown: input.value };
  })()`, true) as { status: string; shown: string };
  const blankNameRefused = blankName.status.includes('名字不能为空') &&
    store.all().petName === nameBefore && blankName.shown === nameBefore;

  const targetAutostart = !store.all().autostart;
  const autostartSuccess = await settings.webContents.executeJavaScript(`(async () => {
    const input = document.getElementById('setting-autostart');
    input.checked = ${targetAutostart};
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 140));
    const status = document.getElementById('settings-status').textContent;
    return { error: status.includes('设置失败') ? status : '', status };
  })()`, true) as { error: string; status: string };
  const autostartVerified = !autostartSuccess.error && autostartMatches(targetAutostart) &&
    autostartSuccess.status.includes('已应用并保存');

  process.env.PET_TEST_AUTOSTART_FAILURE = '1';
  const autostartFailure = await settings.webContents.executeJavaScript(`(async () => {
    const input = document.getElementById('setting-autostart');
    input.checked = ${!targetAutostart};
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 140));
    const status = document.getElementById('settings-status').textContent;
    return { error: status.includes('设置失败') ? status : '', status };
  })()`, true) as { error: string; status: string };
  delete process.env.PET_TEST_AUTOSTART_FAILURE;
  applyAutostart(store.all().autostart);
  const autostartFailureReported = autostartFailure.error.includes('开机自启未生效') &&
    autostartFailure.status.includes('开机自启未生效') && !autostartFailure.status.includes('已应用并保存');

  const disconnectedDisplay = await settings.webContents.executeJavaScript(`(async () => {
    await window.settings.patch({ displayId: 999999999 });
    await new Promise((resolve) => setTimeout(resolve, 140));
    const select = document.getElementById('setting-display');
    const selectedText = select.selectedOptions[0]?.textContent ?? '';
    const value = select.value;
    await window.settings.patch({ displayId: null });
    await new Promise((resolve) => setTimeout(resolve, 140));
    return {
      value,
      selectedText,
      restored: select.value === 'auto',
      staleRemoved: ![...select.options].some((o) => o.value === '999999999'),
    };
  })()`, true) as { value: string; selectedText: string; restored: boolean; staleRemoved: boolean };
  const disconnectedDisplayHandled = disconnectedDisplay.value === '999999999' &&
    disconnectedDisplay.selectedText.includes('已断开') &&
    disconnectedDisplay.restored && disconnectedDisplay.staleRemoved;

  settings.close();
  const expectedTabs = ['behavior', 'sound', 'dnd', 'performance', 'plugins', 'appearance', 'about'];
  const ok = expectedTabs.every((key) => report.tabs.includes(key) && report.pages.includes(key)) &&
    report.visiblePage === 'appearance' && report.defaultTheme === 'warm' &&
    report.pixelApplied && report.warmRestored && report.naturalVisibleOrScrollable &&
    report.changedScale !== report.beforeScale &&
    report.restoredScale === report.beforeScale && report.displayOptions >= 2 && report.version === app.getVersion() &&
    report.successStatus.includes('已应用并保存') && !report.successHasErrorClass &&
    report.naturalFieldsLabeled && report.activeTabSelected &&
    saveFailureReported && blankNameRefused &&
    autostartVerified && autostartFailureReported && disconnectedDisplayHandled;
  return { settingsCheck: { ...report, saveFailureReported, blankName, blankNameRefused, autostartVerified,
    autostartFailureReported, disconnectedDisplay, disconnectedDisplayHandled, saveFailure, autostartSuccess, autostartFailure, ok } };
}
