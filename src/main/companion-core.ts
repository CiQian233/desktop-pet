import type { CompanionCue, CompanionSnapshot, PomodoroPhase } from '../shared/ipc';

/**
 * The pomodoro timer and the sedentary / water reminders: WHEN something is
 * due, and whether the cat may act on it right now.
 *
 * Pure logic, like the renderer's idle scheduler. The clock and the timers are
 * injected, every rule is unit-tested on a fake clock, and the main process
 * only wraps the answers in a tray line, an IPC message and a bubble request.
 * WHAT the cat does for a cue (animation, line of dialogue) is the renderer's
 * business; this module never picks words.
 *
 * Rules that matter most:
 *
 *   - Both clocks only run while the desktop is in use. Locking the screen or
 *     suspending stops them, and they carry on where they left off, so leaving
 *     for an hour neither finishes a focus session nor fires a reminder.
 *   - A cue that comes due while the cat cannot be seen (hidden, covering a
 *     full-screen app, frozen, being dragged, bubbles off, screen locked) waits
 *     for a quiet moment. It is dropped if that moment comes too late, instead
 *     of being replayed long after it stopped being relevant.
 *   - Two companion bubbles are never closer together than the cue spacing;
 *     a reminder that collides with a pomodoro cue waits its turn.
 */

export interface CompanionSettings {
  pomodoroFocusMinutes: number;
  pomodoroBreakMinutes: number;
  pomodoroAutoNext: boolean;
  breakReminderEnabled: boolean;
  breakReminderMinutes: number;
}

/** everything outside the timers that decides whether the cat may act now */
export interface CompanionEnvironment {
  screenLocked: boolean;
  systemSuspended: boolean;
  /** the user hid the pet themselves */
  manuallyHidden: boolean;
  /** hidden because a full-screen window covers the pet's display */
  autoHidden: boolean;
  /** the animation is frozen (the persisted pause setting) */
  paused: boolean;
  bubblesEnabled: boolean;
  /** the pointer is carrying the cat */
  held: boolean;
}

export interface CompanionHost<Timer = unknown> {
  now(): number;
  setTimer(callback: () => void, ms: number): Timer;
  clearTimer(timer: Timer): void;
}

export interface CompanionOptions {
  /** two companion bubbles are never closer together than this */
  cueSpacingMs?: number;
  /** a pomodoro cue nobody saw by then is dropped instead of replayed late */
  pomodoroCueTtlMs?: number;
  /** a sedentary / water reminder waits this long for a quiet moment, then skips */
  reminderGraceMs?: number;
  /** after unlocking, no reminder for at least this long */
  postUnlockGraceMs?: number;
  /** changing the reminder interval never fires a reminder straight away */
  settingsSettleMs?: number;
}

export type CompanionEvent =
  /** the pomodoro phase or its pause flag changed; carry `phase` to the renderer */
  | { type: 'pomodoro'; phase: PomodoroPhase; paused: boolean }
  /** the cat should act this cue out now */
  | { type: 'cue'; cue: CompanionCue };

export const DEFAULT_COMPANION_OPTIONS: Required<CompanionOptions> = {
  cueSpacingMs: 30_000,
  pomodoroCueTtlMs: 120_000,
  reminderGraceMs: 300_000,
  postUnlockGraceMs: 120_000,
  settingsSettleMs: 30_000,
};

const MINUTE = 60_000;
/** a reminder cue; the other cues belong to the pomodoro */
const REMINDER_CUES: readonly CompanionCue[] = ['sit-break', 'water-break'];
/** the longest single timer the host is asked for (setTimeout's ceiling) */
const MAX_TIMER_MS = 2_147_000_000;

export function isReminderCue(cue: CompanionCue): boolean {
  return REMINDER_CUES.includes(cue);
}

export class CompanionScheduler<Timer = unknown> {
  private settings: CompanionSettings;
  private env: CompanionEnvironment;
  private readonly options: Required<CompanionOptions>;
  private listener: ((event: CompanionEvent) => void) | null = null;

  // pomodoro
  private phase: PomodoroPhase = 'idle';
  private paused = false;
  private completed = 0;
  /** ms left in the current phase, not counting a running segment */
  private remaining = 0;
  /** full length of the current phase */
  private total = 0;
  /** when the running segment began; null while the pomodoro clock is stopped */
  private segmentStart: number | null = null;

  // reminders: one clock, alternating between sitting and drinking water
  private reminderElapsed = 0;
  private reminderSegmentStart: number | null = null;
  private reminderTheme: CompanionCue = 'sit-break';

  /** cue bookkeeping */
  private lastCueAt = Number.NEGATIVE_INFINITY;
  private pending: { cue: CompanionCue; dueAt: number } | null = null;
  private deadlineTimer: Timer | null = null;

  /** virtual time already fast-forwarded on top of the host clock */
  private offset = 0;

  constructor(
    private readonly host: CompanionHost<Timer>,
    settings: CompanionSettings,
    env: CompanionEnvironment,
    options: CompanionOptions = {},
  ) {
    this.settings = { ...settings };
    this.env = { ...env };
    this.options = { ...DEFAULT_COMPANION_OPTIONS, ...options };
    this.openReminderClock(this.now());
  }

  /** see every phase change and every cue the moment it is handed over */
  setListener(listener: ((event: CompanionEvent) => void) | null): void {
    this.listener = listener;
  }

  // -- reading ----------------------------------------------------------------

  snapshot(): CompanionSnapshot {
    const now = this.now();
    const interval = this.reminderMs();
    const elapsed = this.reminderSegmentStart === null
      ? this.reminderElapsed
      : this.reminderElapsed + (now - this.reminderSegmentStart);
    return {
      pomodoro: {
        phase: this.phase,
        paused: this.paused,
        remainingMs: this.remainingAt(now),
        remainingLabel: formatCountdown(this.remainingAt(now)),
        totalMs: this.total,
        completed: this.completed,
      },
      reminder: {
        enabled: this.settings.breakReminderEnabled,
        intervalMs: interval,
        remainingMs: this.settings.breakReminderEnabled ? Math.max(0, interval - elapsed) : interval,
        remainingLabel: formatCountdown(this.settings.breakReminderEnabled ? Math.max(0, interval - elapsed) : interval),
      },
    };
  }

  /** the cue waiting for a quiet moment, if any (diagnostics and tests) */
  get pendingCue(): CompanionCue | null {
    return this.pending ? this.pending.cue : null;
  }

  // -- pomodoro controls ------------------------------------------------------

  /** begin a focus session; ignored while one is already under way */
  start(): boolean {
    if (this.phase !== 'idle') return false;
    const now = this.now();
    this.closeSegments(now);
    this.phase = 'focus';
    this.paused = false;
    this.total = this.focusMs();
    this.remaining = this.total;
    if (this.pomodoroClockRuns()) this.segmentStart = now;
    this.dropPending((cue) => !isReminderCue(cue));
    this.emitPhase();
    this.offer('focus-start');
    this.evaluate();
    return true;
  }

  pause(): boolean {
    if (this.phase === 'idle' || this.paused) return false;
    this.closeSegments(this.now());
    this.paused = true;
    this.emitPhase();
    this.evaluate();
    return true;
  }

  resume(): boolean {
    if (this.phase === 'idle' || !this.paused) return false;
    const now = this.now();
    this.paused = false;
    if (this.pomodoroClockRuns()) this.segmentStart = now;
    this.emitPhase();
    this.evaluate();
    return true;
  }

  togglePause(): boolean {
    return this.paused ? this.resume() : this.pause();
  }

  /** back to idle; the finished-session count is kept */
  reset(): boolean {
    if (this.phase === 'idle') return false;
    this.closeSegments(this.now());
    this.phase = 'idle';
    this.paused = false;
    this.remaining = 0;
    this.total = 0;
    this.dropPending((cue) => !isReminderCue(cue));
    this.emitPhase();
    this.evaluate();
    return true;
  }

  // -- settings and surroundings ---------------------------------------------

  applySettings(next: CompanionSettings): void {
    const previous = this.settings;
    this.settings = { ...next };
    const now = this.now();
    this.closeSegments(now);

    if (next.breakReminderMinutes !== previous.breakReminderMinutes) {
      // A shorter interval must not fire the moment it is chosen.
      const settle = Math.max(0, this.reminderMs() - this.options.settingsSettleMs);
      this.reminderElapsed = Math.min(this.reminderElapsed, settle);
    }
    if (next.breakReminderEnabled !== previous.breakReminderEnabled) {
      this.reminderElapsed = 0;
      if (!next.breakReminderEnabled) this.dropPending(isReminderCue);
    }
    this.openReminderClock(now);
    if (this.pomodoroClockRuns()) this.segmentStart = now;
    this.evaluate();
  }

  /**
   * Something around the timers changed: the screen was locked, the pet was
   * hidden or shown, the animation frozen, the cat picked up or put down.
   */
  setEnvironment(next: Partial<CompanionEnvironment>): void {
    const wasActive = this.desktopActive();
    this.env = { ...this.env, ...next };
    const now = this.now();
    if (this.desktopActive() === wasActive) {
      this.evaluate();
      return;
    }
    this.closeSegments(now);
    if (this.desktopActive()) {
      // Coming back must not open with a reminder. Whatever is left of the
      // interval is stretched to the grace period.
      const interval = this.reminderMs();
      if (interval - this.reminderElapsed < this.options.postUnlockGraceMs) {
        this.reminderElapsed = Math.max(0, interval - this.options.postUnlockGraceMs);
      }
      if (this.pomodoroClockRuns()) this.segmentStart = now;
    }
    this.openReminderClock(now);
    this.evaluate();
  }

  /** move the clock forward at once: the automated probe and the unit tests */
  advance(ms: number): void {
    this.offset += Math.max(0, ms);
    this.evaluate();
  }

  /** the app is quitting: leave no timer behind */
  dispose(): void {
    if (this.deadlineTimer !== null) {
      this.host.clearTimer(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    this.segmentStart = null;
    this.reminderSegmentStart = null;
    this.pending = null;
    this.listener = null;
  }

  /**
   * Bring everything up to date: bank the time that passed, cross a phase
   * boundary, raise a due reminder and hand over whatever may be shown now.
   * Called by the deadline timer, by every control above and once a second.
   */
  evaluate(): void {
    const now = this.now();
    this.closeSegments(now);

    if (this.phase !== 'idle' && !this.paused && this.remaining <= 0) {
      this.crossPhaseBoundary();
    }
    // Whatever was closed above runs on from this instant, whether or not a
    // boundary was crossed: this is called once a second and by every timer,
    // and a clock left closed here would simply never move again.
    if (this.pomodoroClockRuns()) this.segmentStart = now;

    if (this.reminderRunning() && this.reminderElapsed >= this.reminderMs()) {
      // The interval restarts at the due time, whether or not the cue is seen:
      // a skipped reminder is simply skipped, never piled onto the next one.
      this.reminderElapsed = 0;
      const cue = this.reminderTheme;
      this.reminderTheme = cue === 'sit-break' ? 'water-break' : 'sit-break';
      this.offer(cue);
    }
    this.openReminderClock(now);
    this.flushPending(now);
    this.armDeadline(now);
  }

  // -- internals --------------------------------------------------------------

  private now(): number {
    return this.host.now() + this.offset;
  }

  private focusMs(): number {
    return this.settings.pomodoroFocusMinutes * MINUTE;
  }

  private breakMs(): number {
    return this.settings.pomodoroBreakMinutes * MINUTE;
  }

  private reminderMs(): number {
    return this.settings.breakReminderMinutes * MINUTE;
  }

  /** the screen is unlocked and the machine is awake */
  private desktopActive(): boolean {
    return !this.env.screenLocked && !this.env.systemSuspended;
  }

  private pomodoroClockRuns(): boolean {
    return this.phase !== 'idle' && !this.paused && this.desktopActive();
  }

  private reminderRunning(): boolean {
    return this.settings.breakReminderEnabled && this.desktopActive();
  }

  private remainingAt(now: number): number {
    return this.segmentStart === null ? this.remaining : Math.max(0, this.remaining - (now - this.segmentStart));
  }

  /** bank the time that passed since the running segments began, and stop them */
  private closeSegments(now: number): void {
    if (this.segmentStart !== null) {
      this.remaining = Math.max(0, this.remaining - (now - this.segmentStart));
      this.segmentStart = null;
    }
    if (this.reminderSegmentStart !== null) {
      this.reminderElapsed += now - this.reminderSegmentStart;
      this.reminderSegmentStart = null;
    }
  }

  private openReminderClock(now: number): void {
    if (this.reminderSegmentStart !== null) {
      this.reminderElapsed += now - this.reminderSegmentStart;
      this.reminderSegmentStart = null;
    }
    if (this.reminderRunning()) this.reminderSegmentStart = now;
  }

  private crossPhaseBoundary(): void {
    if (this.phase === 'focus') {
      this.completed++;
      this.phase = 'break';
      this.total = this.breakMs();
      this.remaining = this.total;
      this.emitPhase();
      this.offer('focus-end');
    } else {
      // auto-next starts the following session at once; otherwise the timer rests
      this.phase = this.settings.pomodoroAutoNext ? 'focus' : 'idle';
      this.total = this.phase === 'focus' ? this.focusMs() : 0;
      this.remaining = this.total;
      this.paused = false;
      this.emitPhase();
      this.offer(this.phase === 'focus' ? 'next-round' : 'break-end');
    }
  }

  /** whether the cat could act a cue out and be seen doing it */
  private canDeliver(now: number): boolean {
    const env = this.env;
    return this.desktopActive() && !env.manuallyHidden && !env.autoHidden && !env.paused &&
      env.bubblesEnabled && !env.held && now - this.lastCueAt >= this.options.cueSpacingMs;
  }

  private ttlFor(cue: CompanionCue): number {
    return isReminderCue(cue) ? this.options.reminderGraceMs : this.options.pomodoroCueTtlMs;
  }

  private offer(cue: CompanionCue): void {
    const now = this.now();
    if (this.canDeliver(now)) {
      this.deliver(cue, now);
      return;
    }
    const existing = this.pending;
    // A reminder yields to a pomodoro cue that is already waiting.
    if (existing && !isReminderCue(existing.cue) && isReminderCue(cue)) return;
    // Same-category cues keep the earlier due time so a chain of cues cannot
    // keep a stale one alive; a higher-priority pomodoro cue replacing an older
    // reminder starts its own TTL instead of expiring immediately.
    const sameKind = existing !== null && isReminderCue(existing.cue) === isReminderCue(cue);
    this.pending = { cue, dueAt: sameKind ? Math.min(existing.dueAt, now) : now };
  }

  private deliver(cue: CompanionCue, now: number): void {
    this.lastCueAt = now;
    if (this.listener) this.listener({ type: 'cue', cue });
  }

  private flushPending(now: number): void {
    const pending = this.pending;
    if (!pending) return;
    if (now - pending.dueAt >= this.ttlFor(pending.cue)) {
      // Nobody would see it in time: skip it silently rather than replay it late.
      this.pending = null;
    } else if (this.canDeliver(now)) {
      this.pending = null;
      this.deliver(pending.cue, now);
    }
  }

  private dropPending(shouldDrop: (cue: CompanionCue) => boolean): void {
    if (this.pending && shouldDrop(this.pending.cue)) this.pending = null;
  }

  private emitPhase(): void {
    if (this.listener) this.listener({ type: 'pomodoro', phase: this.phase, paused: this.paused });
  }

  /** one timer for whatever happens next: a boundary, a retry or a cue expiring */
  private armDeadline(now: number): void {
    if (this.deadlineTimer !== null) {
      this.host.clearTimer(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    let delay = Number.POSITIVE_INFINITY;
    if (this.segmentStart !== null) delay = Math.min(delay, this.remainingAt(now));
    if (this.reminderSegmentStart !== null) delay = Math.min(delay, this.reminderMs() - this.reminderElapsed);
    if (this.pending) {
      // either the spacing lets it through, or it is old enough to be dropped
      const free = this.options.cueSpacingMs - (now - this.lastCueAt);
      if (free > 0) delay = Math.min(delay, free);
      const expires = this.ttlFor(this.pending.cue) - (now - this.pending.dueAt);
      delay = Math.min(delay, Math.max(0, expires));
    }
    if (!Number.isFinite(delay)) return;
    this.deadlineTimer = this.host.setTimer(() => {
      this.deadlineTimer = null;
      this.evaluate();
    }, Math.min(MAX_TIMER_MS, Math.max(0, delay)));
  }
}

/** "18:42" for the tray and the settings page */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
}
