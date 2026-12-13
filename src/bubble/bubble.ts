import type { BubbleBridge } from '../shared/ipc';

declare global { interface Window { bubble: BubbleBridge } }

const PERIOD_LABEL: Record<string, string> = {
  morning: '清晨', afternoon: '午后', evening: '傍晚', night: '夜晚',
};
const KIND_LABEL: Record<string, string> = {
  startup: '迎接', time: '时段', random: '闲聊',
  'focus-start': '专注', 'focus-end': '番茄钟', 'break-end': '番茄钟', 'next-round': '番茄钟',
  'sit-break': '久坐提醒', 'water-break': '喝水提醒',
};

window.bubble.onShow((payload) => {
  document.getElementById('bubble-name')!.textContent = payload.name;
  document.getElementById('bubble-period')!.textContent = payload.kind === 'time'
    ? PERIOD_LABEL[payload.period] ?? KIND_LABEL.time
    : KIND_LABEL[payload.kind] ?? PERIOD_LABEL[payload.period] ?? '';
  document.getElementById('bubble-text')!.textContent = payload.text;
  const card = document.getElementById('bubble-card')!;
  card.classList.remove('show');
  void card.offsetWidth;
  card.classList.add('show');
});

window.bubble.onPlacement(({ placement, tailX }) => {
  const isBelow = placement === 'below';
  document.body.classList.toggle('below', isBelow);
  const card = document.getElementById('bubble-card')!;
  card.classList.toggle('below', isBelow);
  const safeX = Math.max(24, Math.min(316, Number.isFinite(tailX) ? tailX : 170));
  card.style.setProperty('--tail-x', `${safeX - 10}px`);
});
