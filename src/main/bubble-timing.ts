/**
 * Pure bubble timing helper (Electron-free so Node tests can import it directly).
 */
const COMPANION_KINDS = new Set([
  'focus-start',
  'focus-end',
  'break-end',
  'next-round',
  'sit-break',
  'water-break',
]);

export function bubbleDurationMs(text: string, kind: string): number {
  const bonus = COMPANION_KINDS.has(kind) ? 1200 : 0;
  const raw = 2600 + text.length * 90 + bonus;
  return Math.max(3500, Math.min(7000, raw));
}
