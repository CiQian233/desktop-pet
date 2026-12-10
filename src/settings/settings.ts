import type { PetConfig, PetPersonality, SettingsTheme } from '../renderer/config-types';
import { chooseDialogue, type DayPeriod, type DialogueKind } from '../renderer/core/dialogue';
import type { SettingsBridge, SettingsState } from '../shared/ipc';

declare global { interface Window { settings: SettingsBridge } }

interface AnimMeta {
  fps: number;
  loop: boolean;
  frames: string[];
}
interface SpriteMeta {
  native: [number, number];
  anims: Record<string, AnimMeta>;
}

const PAGE_COPY: Record<string, [string, string]> = {
  behavior: ['行为与互动', '安排猫咪的日常活动、性格语气与动作节奏'],
  sound: ['声音', '静默陪伴与后续声音能力预留'],
  dnd: ['免打扰', '控制主动出现的气泡与桌宠可见性'],
  performance: ['性能', '在流畅动画与电池功耗之间保持平衡'],
  plugins: ['插件', '查看本地插件目录与宿主状态'],
  appearance: ['外观与风格', '切换界面风格、像素倍率、显示器与置顶层级'],
  about: ['关于', '版本信息与项目地址'],
};

const PERSONALITY_LABELS: Record<PetPersonality, string> = {
  gentle: '温柔',
  lively: '活泼',
  aloof: '高冷',
};

const THEME_LABELS: Record<SettingsTheme, string> = {
  warm: '暖系现代',
  pixel: '像素手账',
};

const PERIOD_LABELS: Record<DayPeriod, string> = {
  morning: '清晨',
  afternoon: '午后',
  evening: '傍晚',
  night: '深夜',
};

const DIALOGUE_KINDS: DialogueKind[] = ['time', 'startup', 'random'];

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing settings element: ${id}`);
  return node as T;
}

let displaySignature = '';
let currentState: SettingsState | null = null;
let currentTab = 'behavior';
let dialogueSampleIndex = 0;

function setStatus(text: string, isError = false): void {
  const status = el('settings-status');
  status.textContent = text;
  status.classList.toggle('is-error', isError);
  el('status-dot').classList.toggle('is-error', isError);
}

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^(?:Error:\s*)?(?:Error invoking remote method \x27[^\x27]+\x27:\s*)?(?:Error:\s*)?/, '').trim() || raw;
}

function applyTheme(theme: SettingsTheme): void {
  document.documentElement.dataset.theme = theme;
  el('sidebar-theme-label').textContent = THEME_LABELS[theme];
  for (const card of document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')) {
    const active = card.dataset.themeChoice === theme;
    card.classList.toggle('active', active);
    card.setAttribute('aria-checked', String(active));
  }
}

function syncSegmentedFor(selectId: string): void {
  const select = el<HTMLSelectElement>(selectId);
  const val = select.value;
  const disabled = select.disabled;
  for (const btn of document.querySelectorAll<HTMLButtonElement>(`[data-seg-for="${selectId}"]`)) {
    const active = btn.dataset.value === val;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
    btn.disabled = disabled;
  }
}

function refreshBubblePreview(nameOverride?: string): void {
  const cfg = currentState?.config;
  const rawName = (nameOverride ?? el<HTMLInputElement>('setting-name').value).trim();
  const petName = rawName || cfg?.petName || '三花';
  const personality = (el<HTMLSelectElement>('setting-personality').value || cfg?.personality || 'gentle') as PetPersonality;
  const kind = DIALOGUE_KINDS[dialogueSampleIndex % DIALOGUE_KINDS.length];
  const slot = Math.floor(dialogueSampleIndex / DIALOGUE_KINDS.length) % 3;
  const sample = chooseDialogue({ petName, personality }, kind, new Date(), () => slot / 3);
  el('bubble-preview-name').textContent = petName;
  el('bubble-preview-period').textContent = `实时预览 · ${PERIOD_LABELS[sample.period]}`;
  el('bubble-preview-text').textContent = sample.text;
}

// ---------------------------------------------------------------------------
// Live Pixel Cat Stage + Hover Pose Animation
// ---------------------------------------------------------------------------

let spriteMeta: SpriteMeta | null = null;
let stageAnimKey = 'sit';
let stageOverride: { key: string; frame: number; remaining: number } | null = null;
let stageFrame = 0;
let stageTimer: number | null = null;

function spriteUrl(rel: string): string {
  return `../renderer/sprites/${rel}`;
}

function baseStageAnimForContext(): string {
  if (!currentState) return 'sit';
  if (currentTab === 'dnd' || currentTab === 'sound') return 'sleep';
  if (currentTab === 'about') return 'greet';
  if (currentState.config.mode === 'roam' || currentState.config.mode === 'follow') return 'walk';
  return 'sit';
}

function stepStage(): void {
  if (stageTimer !== null) {
    window.clearTimeout(stageTimer);
    stageTimer = null;
  }
  if (!spriteMeta) return;
  const img = el<HTMLImageElement>('stage-sprite');
  if (currentState?.config.paused && !stageOverride) {
    const frozen = spriteMeta.anims[stageAnimKey] ?? spriteMeta.anims.sit;
    if (frozen?.frames.length) img.src = spriteUrl(frozen.frames[0]);
    return;
  }
  const activeKey = stageOverride ? stageOverride.key : stageAnimKey;
  const anim = spriteMeta.anims[activeKey] ?? spriteMeta.anims.sit;
  if (!anim || anim.frames.length === 0) return;

  const idx = stageOverride ? stageOverride.frame : stageFrame % anim.frames.length;
  img.src = spriteUrl(anim.frames[idx]);

  if (stageOverride) {
    stageOverride.frame += 1;
    if (stageOverride.frame >= anim.frames.length) {
      stageOverride = null;
      stageFrame = 0;
    }
  } else {
    stageFrame = (stageFrame + 1) % anim.frames.length;
  }
  const delay = Math.max(90, Math.round(1000 / Math.max(1, anim.fps)));
  stageTimer = window.setTimeout(stepStage, delay);
}

function playStageOnce(key: string): void {
  if (!spriteMeta?.anims[key]) return;
  stageOverride = { key, frame: 0, remaining: spriteMeta.anims[key].frames.length };
  stepStage();
}

function syncStageAnim(): void {
  const next = baseStageAnimForContext();
  if (next !== stageAnimKey) {
    stageAnimKey = next;
    stageFrame = 0;
  }
  if (!stageOverride) stepStage();
}

const hoverTimers = new WeakMap<HTMLButtonElement, number>();

function stopPoseHover(button: HTMLButtonElement): void {
  const timer = hoverTimers.get(button);
  if (timer !== undefined) {
    window.clearInterval(timer);
    hoverTimers.delete(button);
  }
  const peak = button.dataset.peakFrame;
  const img = button.querySelector('img');
  if (peak && img) img.src = spriteUrl(`frames/${peak}`);
}

function startPoseHover(button: HTMLButtonElement): void {
  const key = button.dataset.naturalPreview ?? '';
  const anim = spriteMeta?.anims[key];
  const img = button.querySelector('img');
  if (!anim || !img || anim.frames.length < 2) return;
  stopPoseHover(button);
  let idx = 0;
  const delay = Math.max(95, Math.round(1000 / Math.max(1, anim.fps)));
  const id = window.setInterval(() => {
    img.src = spriteUrl(anim.frames[idx]);
    idx = (idx + 1) % anim.frames.length;
  }, delay);
  hoverTimers.set(button, id);
}

void fetch('../renderer/sprites/pet.json')
  .then((res) => (res.ok ? res.json() : null))
  .then((meta: SpriteMeta | null) => {
    if (!meta?.anims) return;
    spriteMeta = meta;
    syncStageAnim();
  })
  .catch(() => {
    // Static fallback frames are already wired into the HTML attributes.
  });

// ---------------------------------------------------------------------------
// State Rendering
// ---------------------------------------------------------------------------

function updateStageMeta(state: SettingsState): void {
  el('stage-name').textContent = state.config.petName;
  el('stage-personality').textContent = PERSONALITY_LABELS[state.config.personality];
  el('pet-stage-btn').classList.toggle('is-hidden', state.hidden);

  const statusWrap = el('stage-status');
  const label = statusWrap.querySelector('em');
  let text = '待机';
  let muted = false;
  if (state.hidden) {
    text = '已隐藏';
    muted = true;
  } else if (state.config.paused) {
    text = '已暂停';
    muted = true;
  } else if (state.config.mode === 'roam') {
    text = '漫游中';
  } else if (state.config.mode === 'follow') {
    text = '跟随中';
  }
  if (label) label.textContent = text;
  statusWrap.classList.toggle('is-muted', muted);
}

function render(state: SettingsState): void {
  currentState = state;
  el('sidebar-version').textContent = `v${state.version}`;
  el('about-version').textContent = `版本 ${state.version}`;

  el<HTMLSelectElement>('setting-theme').value = state.config.settingsTheme;
  applyTheme(state.config.settingsTheme);

  el<HTMLSelectElement>('setting-mode').value = state.config.mode;
  el<HTMLSelectElement>('setting-speed').value = state.config.roamSpeed;
  el<HTMLInputElement>('setting-paused').checked = state.config.paused;
  el<HTMLInputElement>('setting-autostart').checked = state.config.autostart;
  el<HTMLInputElement>('setting-name').value = state.config.petName;
  el<HTMLSelectElement>('setting-personality').value = state.config.personality;
  el<HTMLInputElement>('setting-bubbles').checked = state.config.bubblesEnabled;
  el<HTMLInputElement>('setting-chatter').checked = state.config.randomChatter;
  el<HTMLInputElement>('setting-chatter').disabled = !state.config.bubblesEnabled;
  el('bubble-state-pill').textContent = state.config.bubblesEnabled ? '已开启' : '已静音';
  el('bubble-state-pill').classList.toggle('pill-good', state.config.bubblesEnabled);

  el<HTMLInputElement>('setting-natural').checked = state.config.naturalEnabled;
  el<HTMLSelectElement>('setting-natural-frequency').value = state.config.naturalFrequency;
  el<HTMLSelectElement>('setting-natural-frequency').disabled = !state.config.naturalEnabled;
  el<HTMLInputElement>('setting-battery').checked = state.config.batterySaver;
  el<HTMLSelectElement>('setting-scale').value = String(state.config.scale);
  el('scale-dims-pill').textContent = `${76 * state.config.scale} × ${68 * state.config.scale} px`;
  el<HTMLInputElement>('setting-top').checked = state.config.alwaysOnTop;
  el<HTMLButtonElement>('toggle-hidden').textContent = state.hidden ? '显示桌宠' : '隐藏桌宠';

  for (const id of ['setting-theme', 'setting-mode', 'setting-speed', 'setting-personality', 'setting-natural-frequency', 'setting-scale']) {
    syncSegmentedFor(id);
  }
  updateStageMeta(state);
  refreshBubblePreview(state.config.petName);
  syncStageAnim();

  const savedDisplayId = state.config.displayId;
  const hasDisconnected = savedDisplayId != null && !state.displays.some((item) => item.id === savedDisplayId);
  const nextSignature = JSON.stringify([
    state.displays.map((d) => [d.id, d.width, d.height, d.primary]),
    hasDisconnected ? savedDisplayId : null,
  ]);
  const display = el<HTMLSelectElement>('setting-display');
  if (nextSignature !== displaySignature) {
    displaySignature = nextSignature;
    display.replaceChildren();
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = '自动（当前活动屏）';
    display.append(auto);
    state.displays.forEach((item, index) => {
      const option = document.createElement('option');
      option.value = String(item.id);
      option.textContent = `显示器 ${index + 1}${item.primary ? '（主）' : ''} · ${item.width}×${item.height}`;
      display.append(option);
    });
    if (hasDisconnected) {
      const missing = document.createElement('option');
      missing.value = String(savedDisplayId);
      missing.textContent = '已断开的显示器（当前回退主屏）';
      display.append(missing);
    }
  }
  display.value = savedDisplayId == null ? 'auto' : String(savedDisplayId);

  const plugins = el('plugin-list');
  plugins.replaceChildren();
  if (state.plugins.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'plugin-empty';
    const pic = document.createElement('img');
    pic.src = '../renderer/sprites/frames/sit_0.png';
    pic.alt = '';
    const msg = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = '目录中还没有插件';
    const sub = document.createElement('small');
    sub.textContent = '放入子文件夹后点击「打开目录」即可刷新列表。';
    sub.style.display = 'block';
    sub.style.marginTop = '3px';
    msg.append(title, sub);
    empty.append(pic, msg);
    plugins.append(empty);
  }
  for (const plugin of state.plugins) {
    const row = document.createElement('div');
    row.className = 'plugin-row';
    const name = document.createElement('span');
    name.textContent = plugin.name;
    const status = document.createElement('small');
    status.textContent = plugin.hasManifest ? '发现 manifest · 未加载' : '普通文件夹 · 未加载';
    row.append(name, status);
    plugins.append(row);
  }
}

async function update(part: Partial<PetConfig>): Promise<void> {
  setStatus('正在应用…');
  try {
    await window.settings.patch(part);
    setStatus('设置已应用并保存');
  } catch (err) {
    setStatus(`设置失败：${formatError(err)}`, true);
  }
}

// ---------------------------------------------------------------------------
// Tab Navigation (click + WAI-ARIA vertical keyboard arrows)
// ---------------------------------------------------------------------------

const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-tab]')];

function activateTab(key: string): void {
  currentTab = key;
  for (const node of tabs) {
    const active = node.dataset.tab === key;
    node.classList.toggle('active', active);
    node.setAttribute('aria-selected', String(active));
  }
  for (const page of document.querySelectorAll<HTMLElement>('[data-page]')) {
    page.classList.toggle('active', page.dataset.page === key);
  }
  const copy = PAGE_COPY[key] ?? PAGE_COPY.behavior;
  el('page-title').textContent = copy[0];
  el('page-subtitle').textContent = copy[1];
  const pagesEl = document.querySelector<HTMLElement>('.pages');
  if (pagesEl) pagesEl.scrollTop = 0;
  syncStageAnim();
}

for (const tab of tabs) {
  tab.addEventListener('click', () => activateTab(tab.dataset.tab ?? 'behavior'));
  tab.addEventListener('keydown', (event) => {
    const idx = tabs.indexOf(tab);
    let next = -1;
    if (event.key === 'ArrowDown') next = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowUp') next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next >= 0) {
      event.preventDefault();
      tabs[next].focus();
      activateTab(tabs[next].dataset.tab ?? 'behavior');
    }
  });
}

// ---------------------------------------------------------------------------
// Control Wiring
// ---------------------------------------------------------------------------

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-seg-for]')) {
  btn.addEventListener('click', () => {
    const targetId = btn.dataset.segFor;
    const value = btn.dataset.value;
    if (!targetId || value === undefined) return;
    const select = el<HTMLSelectElement>(targetId);
    if (select.disabled || select.value === value) return;
    select.value = value;
    syncSegmentedFor(targetId);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

for (const card of document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')) {
  card.addEventListener('click', () => {
    const value = card.dataset.themeChoice as SettingsTheme | undefined;
    if (!value) return;
    const select = el<HTMLSelectElement>('setting-theme');
    if (select.value === value) return;
    select.value = value;
    applyTheme(value);
    syncSegmentedFor('setting-theme');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

el<HTMLSelectElement>('setting-theme').addEventListener('change', (event) => {
  const value = (event.target as HTMLSelectElement).value as SettingsTheme;
  applyTheme(value);
  syncSegmentedFor('setting-theme');
  void update({ settingsTheme: value });
});

el<HTMLSelectElement>('setting-mode').addEventListener('change', (event) => {
  syncSegmentedFor('setting-mode');
  void update({ mode: (event.target as HTMLSelectElement).value as PetConfig['mode'] });
});
el<HTMLSelectElement>('setting-speed').addEventListener('change', (event) => {
  syncSegmentedFor('setting-speed');
  void update({ roamSpeed: (event.target as HTMLSelectElement).value as PetConfig['roamSpeed'] });
});
el('setting-paused').addEventListener('change', (event) => void update({ paused: (event.target as HTMLInputElement).checked }));
el('setting-autostart').addEventListener('change', (event) => void update({ autostart: (event.target as HTMLInputElement).checked }));
el<HTMLInputElement>('setting-name').addEventListener('input', (event) => {
  refreshBubblePreview((event.target as HTMLInputElement).value);
});
el('setting-name').addEventListener('change', (event) => {
  void update({ petName: (event.target as HTMLInputElement).value });
});
el<HTMLSelectElement>('setting-personality').addEventListener('change', (event) => {
  syncSegmentedFor('setting-personality');
  refreshBubblePreview();
  void update({ personality: (event.target as HTMLSelectElement).value as PetConfig['personality'] });
});
el('refresh-dialogue').addEventListener('click', () => {
  dialogueSampleIndex += 1;
  refreshBubblePreview();
});
el('pet-stage-btn').addEventListener('click', () => {
  playStageOnce('pat');
});
el('jump-to-dnd').addEventListener('click', () => activateTab('dnd'));

el('setting-bubbles').addEventListener('change', (event) => void update({ bubblesEnabled: (event.target as HTMLInputElement).checked }));
el('setting-chatter').addEventListener('change', (event) => void update({ randomChatter: (event.target as HTMLInputElement).checked }));
el('setting-natural').addEventListener('change', (event) => void update({ naturalEnabled: (event.target as HTMLInputElement).checked }));
el<HTMLSelectElement>('setting-natural-frequency').addEventListener('change', (event) => {
  syncSegmentedFor('setting-natural-frequency');
  void update({ naturalFrequency: (event.target as HTMLSelectElement).value as PetConfig['naturalFrequency'] });
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-natural-preview]')) {
  button.addEventListener('mouseenter', () => startPoseHover(button));
  button.addEventListener('mouseleave', () => stopPoseHover(button));
  button.addEventListener('blur', () => stopPoseHover(button));
  button.addEventListener('click', () => {
    void (async () => {
      const key = button.dataset.naturalPreview ?? '';
      const label = button.querySelector('span')?.textContent ?? button.textContent ?? key;
      playStageOnce(key);
      button.disabled = true;
      setStatus(`正在请求预览${label}…`);
      try {
        await window.settings.previewNatural(key);
        setStatus(`已发送${label}预览；若桌宠已暂停，会自动恢复`);
      } catch (err) {
        setStatus(`预览失败：${formatError(err)}`, true);
      } finally {
        button.disabled = false;
      }
    })();
  });
}

el('setting-battery').addEventListener('change', (event) => void update({ batterySaver: (event.target as HTMLInputElement).checked }));
el<HTMLSelectElement>('setting-scale').addEventListener('change', (event) => {
  syncSegmentedFor('setting-scale');
  void update({ scale: Number((event.target as HTMLSelectElement).value) as PetConfig['scale'] });
});
el<HTMLSelectElement>('setting-display').addEventListener('change', (event) => {
  const value = (event.target as HTMLSelectElement).value;
  void update(value === 'auto' ? { displayId: null } : { displayId: Number(value), x: null, y: null });
});
el('setting-top').addEventListener('change', (event) => void update({ alwaysOnTop: (event.target as HTMLInputElement).checked }));
el('toggle-hidden').addEventListener('click', () => window.settings.toggleHidden());
el('open-plugins').addEventListener('click', () => {
  void window.settings.openPlugins().then((error) => {
    setStatus(error || '已打开插件目录', Boolean(error));
  });
});
el('open-repository').addEventListener('click', () => void window.settings.openRepository());

window.settings.onState(render);
void window.settings.getState().then(render).catch((err: unknown) => {
  setStatus(`无法读取设置：${formatError(err)}`, true);
});
