import type { CompanionAction, CompanionSnapshot, PomodoroPhase, SettingsBridge, SettingsState } from '../shared/ipc';
import type { PetCoat, PetConfig, PetPersonality, SettingsTheme } from '../renderer/config-types';
import { chooseDialogue, type DayPeriod, type DialogueKind } from '../renderer/core/dialogue';
import { COAT_INFO, COATS, type Rgb } from '../renderer/core/coats';
import { recoloredDataUrl } from '../renderer/core/coat-bitmap';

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
  dnd: ['免打扰', '气泡、全屏自动隐藏与桌宠可见性'],
  performance: ['性能', '在流畅动画与电池功耗之间保持平衡'],
  companion: ['专注与提醒', '番茄钟与久坐、喝水提醒，只靠猫咪的动作和气泡'],
  appearance: ['外观与风格', '切换花色、界面风格、像素倍率、显示器与置顶层级'],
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

const PHASE_LABELS: Record<PomodoroPhase, string> = {
  idle: '未开始',
  focus: '专注中',
  break: '休息中',
};

const COMPANION_STATUS: Record<CompanionAction, string> = {
  start: '番茄钟已开始 · 猫咪会安静陪着你',
  pause: '番茄钟已暂停',
  resume: '番茄钟继续计时',
  reset: '番茄钟已重置',
};

/** the frame the coat cards are painted from: a seated cat shows every patch family */
const COAT_PREVIEW_FRAME = 'frames/sit_0.png';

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
// Frame sources: every <img> on this page shows a frame under the current coat
//
// The calico is drawn straight from its PNG. Any other coat is the same frame
// with the 22-colour lookup of renderer/core/coats applied, turned into a PNG
// data URL once per (frame, coat) and reused by the stage, the pose gallery,
// the sound card and the About card alike.
// ---------------------------------------------------------------------------

let spriteCoat: PetCoat = 'calico';
const spriteCache = new Map<string, string>();
const spriteLoads = new Map<string, Promise<HTMLImageElement>>();

function spriteUrl(rel: string): string {
  return `../renderer/sprites/${rel}`;
}

function loadSprite(rel: string): Promise<HTMLImageElement> {
  let pending = spriteLoads.get(rel);
  if (!pending) {
    pending = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`frame could not be loaded: ${rel}`));
      img.src = spriteUrl(rel);
    });
    spriteLoads.set(rel, pending);
  }
  return pending;
}

async function spriteSource(rel: string, coat: PetCoat): Promise<string> {
  if (coat === 'calico') return spriteUrl(rel);
  const key = `${rel}|${coat}`;
  const cached = spriteCache.get(key);
  if (cached) return cached;
  const source = await loadSprite(rel);
  let url = spriteCache.get(key);
  if (!url) {
    url = recoloredDataUrl(source, coat, source.naturalWidth, source.naturalHeight);
    spriteCache.set(key, url);
  }
  return url;
}

/** Show `rel` on `img`; a slower answer for a frame that is no longer wanted is dropped. */
function paint(img: HTMLImageElement, rel: string): void {
  if (!rel) return;
  img.dataset.sprite = rel;
  const coat = spriteCoat;
  void spriteSource(rel, coat).then((url) => {
    if (img.dataset.sprite === rel && coat === spriteCoat) img.src = url;
  }).catch(() => {
    // the frame already on screen stays
  });
}

function setSpriteCoat(coat: PetCoat): void {
  if (spriteCoat === coat) return;
  spriteCoat = coat;
  // Drop prior derived data URLs so browsing through all coats stays lean.
  spriteCache.clear();
  for (const img of document.querySelectorAll<HTMLImageElement>('img[data-sprite]')) {
    paint(img, img.dataset.sprite ?? '');
  }
}

// ---------------------------------------------------------------------------
// Coat Cards (rendered from the single source of truth in coats.ts)
// ---------------------------------------------------------------------------

function buildCoatCards(): HTMLButtonElement[] {
  const grid = el('coat-grid');
  grid.replaceChildren();
  const created: HTMLButtonElement[] = [];
  for (const coat of COATS) {
    const info = COAT_INFO[coat];
    const button = document.createElement('button');
    button.className = 'coat-option';
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', 'false');
    button.dataset.coat = coat;
    button.title = info.blurb;
    button.setAttribute('aria-label', `${info.label}：${info.blurb}`);

    const art = document.createElement('span');
    art.className = 'coat-art';
    const img = document.createElement('img');
    img.dataset.coatArt = coat;
    img.src = spriteUrl(COAT_PREVIEW_FRAME);
    img.alt = '';
    art.append(img);

    const name = document.createElement('span');
    name.className = 'coat-name';
    name.textContent = info.label;

    const swatches = document.createElement('span');
    swatches.className = 'coat-swatches';
    swatches.setAttribute('aria-hidden', 'true');
    for (const rgb of info.swatches) {
      const dot = document.createElement('i');
      dot.style.background = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
      swatches.append(dot);
    }

    button.append(art, name, swatches);
    grid.append(button);
    created.push(button);
  }
  return created;
}

const coatCards = buildCoatCards();
const coatPreviews = new Map<PetCoat, string>();

async function coatPreviewUrl(coat: PetCoat): Promise<string> {
  if (coat === 'calico') return spriteUrl(COAT_PREVIEW_FRAME);
  let url = coatPreviews.get(coat);
  if (url) return url;
  const source = await loadSprite(COAT_PREVIEW_FRAME);
  url = coatPreviews.get(coat);
  if (!url) {
    url = recoloredDataUrl(source, coat, source.naturalWidth, source.naturalHeight);
    coatPreviews.set(coat, url);
  }
  return url;
}

function syncCoatCards(coat: PetCoat): void {
  for (const card of coatCards) {
    const active = card.dataset.coat === coat;
    card.classList.toggle('active', active);
    card.setAttribute('aria-checked', String(active));
    // a radio group is one tab stop: the checked card
    card.tabIndex = active ? 0 : -1;
  }
}

/** Each card is drawn in its own coat, whatever the cat on the desktop wears. */
async function initCoatCards(): Promise<void> {
  for (const card of coatCards) {
    const coat = card.dataset.coat as PetCoat;
    const info = COAT_INFO[coat];
    if (!info) continue;
    card.title = info.blurb;
    card.setAttribute('aria-label', `${info.label}：${info.blurb}`);
    const name = card.querySelector('.coat-name');
    if (name) name.textContent = info.label;
    card.querySelectorAll<HTMLElement>('.coat-swatches i').forEach((node, index) => {
      const rgb: Rgb | undefined = info.swatches[index];
      if (rgb) node.style.background = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
    });
    const img = card.querySelector('img');
    if (!img) continue;
    try {
      img.src = await coatPreviewUrl(coat);
    } catch {
      // the calico frame from the HTML stays
    }
  }
}

function chooseCoat(coat: PetCoat): void {
  if (currentState?.config.coat === coat) return;
  // The recolour is instant, so the page follows at once; the state push confirms it.
  syncCoatCards(coat);
  setSpriteCoat(coat);
  void update({ coat });
}

for (const card of coatCards) {
  card.addEventListener('click', () => chooseCoat(card.dataset.coat as PetCoat));
  card.addEventListener('keydown', (event) => {
    const idx = coatCards.indexOf(card);
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (idx + 1) % coatCards.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (idx - 1 + coatCards.length) % coatCards.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = coatCards.length - 1;
    if (next >= 0) {
      event.preventDefault();
      coatCards[next].focus();
      chooseCoat(coatCards[next].dataset.coat as PetCoat);
    }
  });
}
void initCoatCards();

// ---------------------------------------------------------------------------
// Live Pixel Cat Stage + Hover Pose Animation
// ---------------------------------------------------------------------------

let spriteMeta: SpriteMeta | null = null;
let stageAnimKey = 'sit';
let stageOverride: { key: string; frame: number; remaining: number } | null = null;
let stageFrame = 0;
let stageTimer: number | null = null;

function baseStageAnimForContext(): string {
  if (!currentState) return 'sit';
  if (currentTab === 'dnd' || currentTab === 'sound') return 'sleep';
  if (currentTab === 'companion') return focusingNow() ? 'sleep' : 'sit';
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
    if (frozen?.frames.length) paint(img, frozen.frames[0]);
    return;
  }
  const activeKey = stageOverride ? stageOverride.key : stageAnimKey;
  const anim = spriteMeta.anims[activeKey] ?? spriteMeta.anims.sit;
  if (!anim || anim.frames.length === 0) return;

  const idx = stageOverride ? stageOverride.frame : stageFrame % anim.frames.length;
  paint(img, anim.frames[idx]);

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
  const changed = next !== stageAnimKey;
  if (changed) {
    stageAnimKey = next;
    stageFrame = 0;
  }
  // Only step when something changed or nothing is running: the countdown
  // re-renders this page once a second, and that must not skip animation frames.
  if (!stageOverride && (changed || stageTimer === null)) stepStage();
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
  if (peak && img) paint(img, `frames/${peak}`);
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
    paint(img, anim.frames[idx]);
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
  el('pet-stage-btn').classList.toggle('is-hidden', state.hidden || state.autoHidden);

  const statusWrap = el('stage-status');
  const label = statusWrap.querySelector('em');
  let text = '待机';
  let muted = false;
  if (state.hidden) {
    text = '已隐藏';
    muted = true;
  } else if (state.autoHidden) {
    text = '全屏免打扰';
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

/** the full-screen card's one-line status: hidden by it now, watching, or off */
function updateFullscreenNote(state: SettingsState): void {
  el<HTMLInputElement>('setting-autohide').checked = state.config.autoHideFullscreen;
  const pill = el('fullscreen-state-pill');
  if (state.autoHidden) {
    pill.hidden = false;
    pill.textContent = '全屏应用运行中 · 已自动隐藏';
    pill.className = 'pill pill-good';
  } else if (state.config.autoHideFullscreen && state.fullscreenWatch && !state.hidden) {
    pill.hidden = false;
    pill.textContent = '全屏检测运行中';
    pill.className = 'pill';
  } else {
    pill.hidden = true;
  }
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
  updateFullscreenNote(state);
  syncCoatCards(state.config.coat);
  setSpriteCoat(state.config.coat);
  syncCompanionSettings(state);
  refreshBubblePreview(state.config.petName);
  syncStageAnim();
  void refreshCompanion();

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
}

async function update(part: Partial<PetConfig>): Promise<void> {
  setStatus('正在应用…');
  try {
    await window.settings.patch(part);
    setStatus('设置已应用并保存');
  } catch (err) {
    setStatus(`设置失败：${formatError(err)}`, true);
    // Put every control back in step with what is really stored (a refused
    // name, a value out of range, a failed save).
    window.settings.getState().then(render).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Pomodoro + Reminders
// ---------------------------------------------------------------------------

let companionSnapshot: CompanionSnapshot | null = null;

const MINUTE = 60_000;

function focusingNow(): boolean {
  const pomodoro = companionSnapshot?.pomodoro;
  return pomodoro?.phase === 'focus' && !pomodoro.paused;
}

/** A duration is a number box with presets: the presets only light up for a value they hold. */
function showDuration(selectId: string, inputId: string, minutes: number): void {
  const select = el<HTMLSelectElement>(selectId);
  select.value = [...select.options].some((option) => option.value === String(minutes)) ? String(minutes) : '';
  el<HTMLInputElement>(inputId).value = String(minutes);
  syncSegmentedFor(selectId);
}

function syncCompanionSettings(state: SettingsState): void {
  const cfg = state.config;
  showDuration('setting-pomo-focus', 'setting-pomo-focus-input', cfg.pomodoroFocusMinutes);
  showDuration('setting-pomo-break', 'setting-pomo-break-input', cfg.pomodoroBreakMinutes);
  el<HTMLInputElement>('setting-pomo-autonext').checked = cfg.pomodoroAutoNext;
  el<HTMLInputElement>('setting-break-enabled').checked = cfg.breakReminderEnabled;
  showDuration('setting-break-minutes', 'setting-break-minutes-input', cfg.breakReminderMinutes);
  el<HTMLSelectElement>('setting-break-minutes').disabled = !cfg.breakReminderEnabled;
  el<HTMLInputElement>('setting-break-minutes-input').disabled = !cfg.breakReminderEnabled;
  syncSegmentedFor('setting-break-minutes');
  el('break-state-pill').classList.toggle('pill-good', cfg.breakReminderEnabled);
}

function pomodoroCaption(pomodoro: CompanionSnapshot['pomodoro'], cfg: PetConfig): string {
  if (pomodoro.phase === 'idle') {
    return `专注 ${cfg.pomodoroFocusMinutes} 分钟 · 休息 ${cfg.pomodoroBreakMinutes} 分钟`;
  }
  const changedLength = pomodoro.phase === 'focus'
    ? cfg.pomodoroFocusMinutes * MINUTE !== pomodoro.totalMs
    : cfg.pomodoroBreakMinutes * MINUTE !== pomodoro.totalMs;
  const note = changedLength ? ' · 新时长从下一阶段起生效' : '';
  if (pomodoro.paused) return `已暂停 · 点「继续计时」接着走${note}`;
  if (pomodoro.phase === 'focus') return `专注中 · 到点猫咪会伸个懒腰提醒你休息${note}`;
  return cfg.pomodoroAutoNext ? `休息中 · 结束后自动开始下一轮专注${note}` : `休息中 · 结束后猫咪会轻声提醒你${note}`;
}

function renderCompanion(snapshot: CompanionSnapshot): void {
  companionSnapshot = snapshot;
  const cfg = currentState?.config;
  if (!cfg) return;
  const pomodoro = snapshot.pomodoro;
  const pill = el('pomodoro-phase-pill');
  pill.textContent = pomodoro.phase === 'idle' ? PHASE_LABELS.idle : `${PHASE_LABELS[pomodoro.phase]}${pomodoro.paused ? ' · 已暂停' : ''}`;
  pill.className = pomodoro.phase === 'idle' || pomodoro.paused ? 'pill'
    : pomodoro.phase === 'focus' ? 'pill pill-focus' : 'pill pill-good';
  el('pomodoro-time').textContent = pomodoro.phase === 'idle' ? `${cfg.pomodoroFocusMinutes}:00` : pomodoro.remainingLabel;
  el('pomodoro-caption').textContent = pomodoroCaption(pomodoro, cfg);
  el('pomodoro-completed').textContent = `本次已完成 ${pomodoro.completed} 轮`;
  el<HTMLButtonElement>('pomodoro-primary').textContent = pomodoro.phase === 'idle' ? '开始专注' : pomodoro.paused ? '继续计时' : '暂停计时';
  el<HTMLButtonElement>('pomodoro-reset').disabled = pomodoro.phase === 'idle';
  el('pomodoro-time').classList.toggle('is-paused', pomodoro.phase !== 'idle' && pomodoro.paused);

  el('break-state-pill').textContent = cfg.breakReminderEnabled
    ? `每 ${cfg.breakReminderMinutes} 分钟 · 还有 ${snapshot.reminder.remainingLabel}`
    : '已关闭';

  if (currentTab === 'companion') syncStageAnim();
}

function refreshCompanion(): Promise<void> {
  return window.settings.getCompanion().then(renderCompanion).catch(() => undefined);
}

async function companionAction(action: CompanionAction): Promise<void> {
  try {
    renderCompanion(await window.settings.companion(action));
    setStatus(COMPANION_STATUS[action]);
  } catch (err) {
    setStatus(`操作失败：${formatError(err)}`, true);
  }
}

/** what the one main button does right now: start, pause or carry on */
function nextCompanionAction(): CompanionAction {
  const pomodoro = companionSnapshot?.pomodoro;
  if (!pomodoro || pomodoro.phase === 'idle') return 'start';
  return pomodoro.paused ? 'resume' : 'pause';
}

/** A duration: presets write the number box, the number box is what gets saved. */
function wireDuration(
  selectId: string,
  inputId: string,
  key: 'pomodoroFocusMinutes' | 'pomodoroBreakMinutes' | 'breakReminderMinutes',
): void {
  const select = el<HTMLSelectElement>(selectId);
  const input = el<HTMLInputElement>(inputId);
  const low = Number(input.min);
  const high = Number(input.max);
  select.addEventListener('change', () => {
    const value = Number(select.value);
    if (!Number.isFinite(value) || currentState?.config[key] === value) return;
    input.value = String(value);
    void update({ [key]: value });
  });
  input.addEventListener('input', () => {
    // while typing, the presets follow the number so none stays lit wrongly
    select.value = [...select.options].some((option) => option.value === input.value.trim()) ? input.value.trim() : '';
    syncSegmentedFor(selectId);
  });
  input.addEventListener('change', () => {
    const typed = Math.trunc(Number(input.value));
    const value = input.value.trim() === '' || !Number.isFinite(typed) ? currentState?.config[key] ?? low : Math.min(high, Math.max(low, typed));
    input.value = String(value);
    void update({ [key]: value });
  });
}

wireDuration('setting-pomo-focus', 'setting-pomo-focus-input', 'pomodoroFocusMinutes');
wireDuration('setting-pomo-break', 'setting-pomo-break-input', 'pomodoroBreakMinutes');
wireDuration('setting-break-minutes', 'setting-break-minutes-input', 'breakReminderMinutes');
el<HTMLInputElement>('setting-break-enabled').addEventListener('change', (event) => void update({ breakReminderEnabled: (event.target as HTMLInputElement).checked }));
el<HTMLInputElement>('setting-pomo-autonext').addEventListener('change', (event) => void update({ pomodoroAutoNext: (event.target as HTMLInputElement).checked }));
el('pomodoro-primary').addEventListener('click', () => void companionAction(nextCompanionAction()));
el('pomodoro-reset').addEventListener('click', () => void companionAction('reset'));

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
el('setting-autohide').addEventListener('change', (event) => void update({ autoHideFullscreen: (event.target as HTMLInputElement).checked }));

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
el('open-repository').addEventListener('click', () => void window.settings.openRepository());

window.settings.onState(render);
window.settings.onCompanion(renderCompanion);
void window.settings.getState().then(render).catch((err: unknown) => {
  setStatus(`无法读取设置：${formatError(err)}`, true);
});
