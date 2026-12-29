import { app, type BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ConfigStore } from './config';

interface SettingsProbeContext {
  openSettingsWindow(): BrowserWindow;
  store: ConfigStore;
  autostartMatches(enabled: boolean): boolean;
  applyAutostart(enabled: boolean): void;
}

/** the sidebar's tabs, top to bottom */
const EXPECTED_TABS = ['behavior', 'sound', 'dnd', 'performance', 'companion', 'appearance', 'about'];
const EXPECTED_COATS = ['calico', 'ginger', 'tuxedo', 'blue', 'siamese', 'black'];

interface LayoutRow {
  size: string;
  theme: string;
  page: string;
  /** how much wider the page's content is than the space it has; 0 is the only good answer */
  overflowX: number;
  /** elements that stick out of the page's box */
  clipped: string[];
  /** how far the page scrolls down; scrolling down is allowed */
  scrollY: number;
  viewport: number[];
}

/**
 * Shared by the two layout passes (the default window and the narrowest one).
 * For every page, in both themes, it lists anything that sticks out of the
 * page's own box: the pages may scroll up and down, never sideways, and nothing
 * may be cut off by the window.
 */
const LAYOUT_HELPER = `
  const change = (id) => { const node = document.getElementById(id); node.dispatchEvent(new Event('change', { bubbles: true })); };
  const layoutOf = async (size) => {
    const rows = [];
    for (const theme of ['warm', 'pixel']) {
      const themeSelect = document.getElementById('setting-theme');
      themeSelect.value = theme;
      change('setting-theme');
      await wait(280);
      for (const key of ${JSON.stringify(EXPECTED_TABS)}) {
        document.querySelector('[data-tab="' + key + '"]').click();
        await wait(110);
        const page = document.querySelector('[data-page="' + key + '"]');
        const box = page.getBoundingClientRect();
        const clipped = [];
        const watched = page.querySelectorAll(
          '.card, .card-head, .field, .field-control, .seg, .pill, button, select, input, h2, img, ' +
          '.duration-control, .pomodoro-stage, .pomodoro-actions, .coat-option, .theme-option, .pose-card');
        for (const node of watched) {
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > box.right + 1 || r.left < box.left - 1) clipped.push(String(node.id || node.className || node.tagName));
        }
        rows.push({
          size, theme, page: key,
          overflowX: page.scrollWidth - page.clientWidth,
          clipped: clipped.slice(0, 6),
          scrollY: page.scrollHeight - page.clientHeight,
          viewport: [window.innerWidth, window.innerHeight],
        });
      }
    }
    return rows;
  };
`;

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
  // A page whose window is covered by another one has its timers slowed to one
  // a second, which tripled the time this probe takes (it is started by a
  // background shell, so its window is routinely opened behind whatever is in
  // front). Lift the throttling for this page while the probe runs; the window
  // itself stays where the desktop put it, and throttling is restored below.
  settings.webContents.setBackgroundThrottling(false);
  // Whether this window ever held the keyboard. An automated run is started by
  // a background shell while somebody may be typing in another program: a key
  // pressed then must not land in the page this probe is driving.
  let focusEvents = 0;
  settings.on('focus', () => { focusEvents += 1; });
  const startedAt = Date.now();
  const timing: Record<string, number> = {};
  const mark = (label: string) => {
    timing[label] = Date.now() - startedAt;
  };
  mark('opened');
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

  // v1.1 on the page: the coat cards, the full-screen switch, the companion
  // page's controls, and what every page looks like in the default window
  const v11 = await settings.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    ${LAYOUT_HELPER}
    // how freely this page's timers run: a long lag means the window is covered
    const lagStarted = performance.now();
    await wait(100);
    const timerLag = Math.round(performance.now() - lagStarted - 100);
    const visibility = document.visibilityState;
    const focusAtStart = document.hasFocus();
    const marks = {};
    const mark = (label) => { marks[label] = Math.round(performance.now()); };
    const config = async () => (await window.settings.getState()).config;
    const isData = (img) => img.src.startsWith('data:image/png');
    const pluginLeftovers = document.querySelectorAll('[data-tab="plugins"], [data-page="plugins"], #open-plugins').length;

    // --- coat cards: six of them, each drawn in its own coat
    document.querySelector('[data-tab="appearance"]').click();
    await wait(200);
    const grid = document.getElementById('coat-grid');
    const cards = [...grid.querySelectorAll('[data-coat]')];
    await wait(450);
    const cardInfo = cards.map((card) => {
      const img = card.querySelector('img');
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || 1;
      canvas.height = img.naturalHeight || 1;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const colours = new Set();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]) colours.add([data[i], data[i + 1], data[i + 2]].join(','));
      }
      // the three swatches must be colours of the picture on the same card
      const swatches = [...card.querySelectorAll('.coat-swatches i')].map((node) =>
        node.style.background.slice(4, -1).split(',').map((value) => Number(value)).join(','));
      return {
        coat: card.dataset.coat,
        name: card.querySelector('.coat-name').textContent,
        label: card.getAttribute('aria-label'),
        width: img.naturalWidth,
        height: img.naturalHeight,
        recoloured: isData(img),
        swatchesInArt: swatches.length === 3 && swatches.every((colour) => colours.has(colour)),
        role: card.getAttribute('role'),
        checked: card.getAttribute('aria-checked'),
        tabIndex: card.tabIndex,
      };
    });
    const coatOrder = cards.map((card) => card.dataset.coat);
    const gridRole = grid.getAttribute('role');
    const distinctPictures = new Set(cards.map((card) => card.querySelector('img').src)).size;

    // --- picking a coat: stored at once, and every picture on the page follows
    const stage = document.getElementById('stage-sprite');
    const switches = [];
    for (const coat of coatOrder) {
      document.querySelector('[data-coat="' + coat + '"]').click();
      await wait(360);
      const stored = (await config()).coat;
      const active = document.querySelector('[data-coat].active');
      switches.push({
        coat, stored, active: active ? active.dataset.coat : '',
        tabStops: cards.filter((card) => card.tabIndex === 0).length,
        stage: isData(stage),
        about: isData(document.getElementById('about-sprite')),
        gallery: [...document.querySelectorAll('.pose-card img')].filter(isData).length,
        status: document.getElementById('settings-status').textContent,
      });
    }
    // a radio group is walked with the arrow keys
    const calicoCard = document.querySelector('[data-coat="calico"]');
    calicoCard.focus();
    calicoCard.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await wait(320);
    const arrowNext = (await config()).coat;
    const focusedAfterArrow = document.activeElement ? document.activeElement.dataset.coat : '';
    document.querySelector('[data-coat="ginger"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await wait(320);
    const homeCoat = (await config()).coat;

    // --- the full-screen switch
    document.querySelector('[data-tab="dnd"]').click();
    await wait(150);
    const autohide = document.getElementById('setting-autohide');
    const autoBefore = autohide.checked;
    autohide.checked = !autoBefore;
    change('setting-autohide');
    await wait(250);
    const autoStored = (await config()).autoHideFullscreen;
    autohide.checked = autoBefore;
    change('setting-autohide');
    await wait(250);
    const autoRestored = autohide.checked === autoBefore && (await config()).autoHideFullscreen === autoBefore;

    // --- the companion page's controls
    document.querySelector('[data-tab="companion"]').click();
    await wait(150);
    const focusInput = document.getElementById('setting-pomo-focus-input');
    const breakInput = document.getElementById('setting-pomo-break-input');
    const type = async (input, value) => { input.value = value; change(input.id); await wait(230); };
    const lit = (id) => [...document.querySelectorAll('[data-seg-for="' + id + '"]')]
      .filter((button) => button.classList.contains('active')).map((button) => button.dataset.value);
    await type(focusInput, '30');
    const focusThirty = (await config()).pomodoroFocusMinutes;
    const focusThirtyLit = lit('setting-pomo-focus');
    await type(focusInput, '200');
    const focusHigh = (await config()).pomodoroFocusMinutes;
    await type(focusInput, '1');
    const focusLow = (await config()).pomodoroFocusMinutes;
    document.querySelector('[data-seg-for="setting-pomo-focus"][data-value="45"]').click();
    await wait(260);
    const focusPreset = [(await config()).pomodoroFocusMinutes, focusInput.value, lit('setting-pomo-focus')];
    await type(breakInput, '0');
    const breakLow = (await config()).pomodoroBreakMinutes;
    await type(breakInput, '99');
    const breakHigh = (await config()).pomodoroBreakMinutes;
    document.querySelector('[data-seg-for="setting-pomo-break"][data-value="10"]').click();
    await wait(260);
    const breakPreset = [(await config()).pomodoroBreakMinutes, breakInput.value];
    const autonext = document.getElementById('setting-pomo-autonext');
    autonext.checked = true;
    change('setting-pomo-autonext');
    await wait(230);
    const autoNextOn = (await config()).pomodoroAutoNext;
    autonext.checked = false;
    change('setting-pomo-autonext');
    await wait(230);
    const reminder = document.getElementById('setting-break-enabled');
    const reminderInput = document.getElementById('setting-break-minutes-input');
    const completedText = document.getElementById('pomodoro-completed').textContent;
    reminder.checked = true;
    change('setting-break-enabled');
    await wait(260);
    const reminderOn = {
      stored: (await config()).breakReminderEnabled,
      intervalEnabled: !document.getElementById('setting-break-minutes').disabled && !reminderInput.disabled,
      pill: document.getElementById('break-state-pill').textContent,
    };
    await type(reminderInput, '20');
    const reminderCustom = (await config()).breakReminderMinutes;
    const reminderCustomLit = lit('setting-break-minutes');
    await type(reminderInput, '5');
    const reminderLow = (await config()).breakReminderMinutes;
    await type(reminderInput, '300');
    const reminderHigh = (await config()).breakReminderMinutes;
    document.querySelector('[data-seg-for="setting-break-minutes"][data-value="60"]').click();
    await wait(260);
    const reminderSixty = (await config()).breakReminderMinutes;
    reminder.checked = false;
    change('setting-break-enabled');
    await wait(260);
    const reminderOff = {
      stored: (await config()).breakReminderEnabled,
      intervalEnabled: !document.getElementById('setting-break-minutes').disabled && !reminderInput.disabled,
      pill: document.getElementById('break-state-pill').textContent,
    };

    // --- one whole session from the page: start, pause, carry on, reset
    const snap = async () => {
      await wait(330);
      const state = await window.settings.getCompanion();
      return {
        phase: state.pomodoro.phase,
        paused: state.pomodoro.paused,
        time: document.getElementById('pomodoro-time').textContent,
        label: state.pomodoro.remainingLabel,
        pill: document.getElementById('pomodoro-phase-pill').textContent,
        primary: document.getElementById('pomodoro-primary').textContent,
        resetEnabled: !document.getElementById('pomodoro-reset').disabled,
      };
    };
    const cycle = [];
    document.getElementById('pomodoro-primary').click();
    cycle.push(await snap());
    document.getElementById('pomodoro-primary').click();
    cycle.push(await snap());
    document.getElementById('pomodoro-primary').click();
    cycle.push(await snap());
    document.getElementById('pomodoro-reset').click();
    cycle.push(await snap());

    const layoutWide = await layoutOf('default');
    mark('done');
    return {
      pageTiming: { timerLag, visibility, marks },
      focus: { atStart: focusAtStart, atEnd: document.hasFocus() },
      pluginLeftovers, coatOrder, gridRole, distinctPictures, cards: cardInfo, switches,
      arrowNext, focusedAfterArrow, homeCoat,
      autoBefore, autoStored, autoRestored,
      focusThirty, focusThirtyLit, focusHigh, focusLow, focusPreset, breakLow, breakHigh, breakPreset, autoNextOn,
      reminderOn, reminderCustom, reminderCustomLit, reminderLow, reminderHigh, reminderSixty, reminderOff, completedText, cycle, layoutWide,
    };
  })()`, true) as {
    focus: { atStart: boolean; atEnd: boolean };
    pageTiming: { timerLag: number; visibility: string; marks: Record<string, number> };
    pluginLeftovers: number; coatOrder: string[]; gridRole: string | null; distinctPictures: number;
    cards: Array<{ coat: string; name: string; label: string | null; width: number; height: number; recoloured: boolean;
      swatchesInArt: boolean; role: string | null; checked: string | null; tabIndex: number }>;
    switches: Array<{ coat: string; stored: string; active: string; tabStops: number; stage: boolean; about: boolean;
      gallery: number; status: string }>;
    arrowNext: string; focusedAfterArrow: string; homeCoat: string;
    autoBefore: boolean; autoStored: boolean; autoRestored: boolean;
    focusThirty: number; focusThirtyLit: string[]; focusHigh: number; focusLow: number;
    focusPreset: [number, string, string[]]; breakLow: number; breakHigh: number; breakPreset: [number, string];
    autoNextOn: boolean;
    reminderOn: { stored: boolean; intervalEnabled: boolean; pill: string }; reminderCustom: number;
    reminderCustomLit: string[]; reminderLow: number; reminderHigh: number; reminderSixty: number;
    reminderOff: { stored: boolean; intervalEnabled: boolean; pill: string }; completedText: string;
    cycle: Array<{ phase: string; paused: boolean; time: string; label: string; pill: string; primary: string; resetEnabled: boolean }>;
    layoutWide: LayoutRow[];
  };

  /** show a page in a theme (for the pictures) */
  const showPage = (theme: 'warm' | 'pixel', key: string) => settings.webContents.executeJavaScript(`(() => {
    const select = document.getElementById('setting-theme');
    select.value = ${JSON.stringify(theme)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('[data-tab="${key}"]').click();
  })()`, true);

  // The same pages in the narrowest window the user can make, and -- only when
  // PET_TEST_SHOTS names a folder -- a picture of every page in both themes and
  // both widths, for a human to look at.
  const shots = process.env.PET_TEST_SHOTS;
  if (shots) {
    mkdirSync(shots, { recursive: true });
    for (const theme of ['warm', 'pixel'] as const) {
      for (const key of EXPECTED_TABS) {
        await showPage(theme, key);
        await new Promise((r) => setTimeout(r, 420));
        writeFileSync(join(shots, `wide-${theme}-${key}.png`), (await settings.webContents.capturePage()).toPNG());
      }
    }
    // and two pages with a derived coat picked, to see the recoloured pictures in place
    await settings.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-coat="siamese"]').click();
      await new Promise((resolve) => setTimeout(resolve, 500));
    })()`, true);
    for (const key of ['behavior', 'about'] as const) {
      await showPage('warm', key);
      await new Promise((r) => setTimeout(r, 420));
      writeFileSync(join(shots, `wide-warm-${key}-siamese.png`), (await settings.webContents.capturePage()).toPNG());
    }
    await settings.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-coat="calico"]').click();
      await new Promise((resolve) => setTimeout(resolve, 400));
    })()`, true);
  }
  settings.setSize(680, 520);
  await new Promise((r) => setTimeout(r, 500));
  const layoutNarrow = await settings.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    ${LAYOUT_HELPER}
    const rows = await layoutOf('narrow');
    const select = document.getElementById('setting-theme');
    select.value = 'warm';
    change('setting-theme');
    await wait(260);
    return rows;
  })()`, true) as LayoutRow[];
  if (shots) {
    for (const theme of ['warm', 'pixel'] as const) {
      for (const key of EXPECTED_TABS) {
        await showPage(theme, key);
        await new Promise((r) => setTimeout(r, 420));
        writeFileSync(join(shots, `narrow-${theme}-${key}.png`), (await settings.webContents.capturePage()).toPNG());
      }
    }
  }
  settings.setSize(880, 660);
  await showPage('warm', 'behavior');
  await new Promise((r) => setTimeout(r, 350));
  mark('layouts');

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
  mark('feedback');

  const focusedAtEnd = settings.isFocused();
  settings.webContents.setBackgroundThrottling(true);
  settings.close();

  // --- v1.1 verdicts
  const focus = { events: focusEvents, focusedAtEnd, page: v11.focus };
  const features = {
    // opened for an automated run, the window is shown but never activated
    noFocusTaken: focus.events === 0 && !focus.focusedAtEnd && !focus.page.atStart && !focus.page.atEnd,
    noPluginLeftovers: v11.pluginLeftovers === 0,
    tabOrder: report.tabs.join() === EXPECTED_TABS.join() && report.pages.join() === EXPECTED_TABS.join(),
    coatCards: v11.gridRole === 'radiogroup' && v11.coatOrder.join() === EXPECTED_COATS.join() &&
      v11.distinctPictures === EXPECTED_COATS.length && v11.cards.length === EXPECTED_COATS.length &&
      v11.cards.every((card, index) => card.coat === EXPECTED_COATS[index] && card.width === 76 && card.height === 68 &&
        card.role === 'radio' && !!card.label && card.label.includes(card.name) && card.swatchesInArt &&
        card.recoloured === (card.coat !== 'calico') && card.checked === String(card.coat === 'calico')),
    coatSwitch: v11.switches.length === EXPECTED_COATS.length &&
      v11.switches.every((item) => item.stored === item.coat && item.active === item.coat && item.tabStops === 1 &&
        item.stage === (item.coat !== 'calico') && item.about === (item.coat !== 'calico') &&
        item.gallery === (item.coat === 'calico' ? 0 : 7) && !item.status.includes('失败')),
    coatKeyboard: v11.arrowNext === 'ginger' && v11.focusedAfterArrow === 'ginger' && v11.homeCoat === 'calico',
    autoHideSwitch: v11.autoStored === !v11.autoBefore && v11.autoRestored,
    durations: v11.focusThirty === 30 && v11.focusThirtyLit.length === 0 && v11.focusHigh === 90 && v11.focusLow === 5 &&
      v11.focusPreset[0] === 45 && v11.focusPreset[1] === '45' && v11.focusPreset[2].join() === '45' &&
      v11.breakLow === 1 && v11.breakHigh === 30 && v11.breakPreset[0] === 10 && v11.breakPreset[1] === '10',
    autoNextSwitch: v11.autoNextOn === true,
    reminderControls: v11.reminderOn.stored && v11.reminderOn.intervalEnabled && v11.reminderOn.pill.includes('每 45 分钟') &&
      v11.reminderCustom === 20 && v11.reminderCustomLit.length === 0 && v11.reminderLow === 10 && v11.reminderHigh === 180 &&
      v11.reminderSixty === 60 && !v11.reminderOff.stored && !v11.reminderOff.intervalEnabled &&
      v11.reminderOff.pill === '已关闭' && v11.completedText.includes('本次已完成 0 轮'),
    sessionFromPage: v11.cycle.length === 4 &&
      v11.cycle[0].phase === 'focus' && !v11.cycle[0].paused && v11.cycle[0].pill === '专注中' &&
      v11.cycle[0].primary === '暂停计时' && v11.cycle[0].resetEnabled && v11.cycle[0].time === v11.cycle[0].label &&
      v11.cycle[1].phase === 'focus' && v11.cycle[1].paused && v11.cycle[1].pill.includes('已暂停') &&
      v11.cycle[1].primary === '继续计时' &&
      v11.cycle[2].phase === 'focus' && !v11.cycle[2].paused && v11.cycle[2].primary === '暂停计时' &&
      v11.cycle[3].phase === 'idle' && v11.cycle[3].pill === '未开始' && v11.cycle[3].primary === '开始专注' &&
      !v11.cycle[3].resetEnabled && v11.cycle[3].time === '45:00',
  };
  const layout = [...v11.layoutWide, ...layoutNarrow];
  // every page, both themes, both widths
  const layoutClean = layout.length === EXPECTED_TABS.length * 4 &&
    layout.every((row) => row.overflowX <= 1 && row.clipped.length === 0);

  const ok = report.tabs.length === EXPECTED_TABS.length &&
    EXPECTED_TABS.every((key) => report.tabs.includes(key) && report.pages.includes(key)) &&
    report.visiblePage === 'appearance' && report.defaultTheme === 'warm' &&
    report.pixelApplied && report.warmRestored && report.naturalVisibleOrScrollable &&
    report.changedScale !== report.beforeScale &&
    report.restoredScale === report.beforeScale && report.displayOptions >= 2 && report.version === app.getVersion() &&
    report.successStatus.includes('已应用并保存') && !report.successHasErrorClass &&
    report.naturalFieldsLabeled && report.activeTabSelected &&
    saveFailureReported && blankNameRefused &&
    autostartVerified && autostartFailureReported && disconnectedDisplayHandled &&
    Object.values(features).every(Boolean) && layoutClean;
  const { layoutWide, pageTiming, ...page } = v11;
  return { settingsCheck: { ...report, saveFailureReported, blankName, blankNameRefused, autostartVerified,
    autostartFailureReported, disconnectedDisplay, disconnectedDisplayHandled, saveFailure, autostartSuccess,
    autostartFailure, features, layoutClean, layout: { wide: layoutWide, narrow: layoutNarrow }, page,
    focus, timing: { main: timing, page: pageTiming }, ok } };
}
