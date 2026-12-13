import type { NaturalFrequency } from '../config-types';
import { TUNING } from './controller';

/**
 * Decides WHEN the cat does its idle behaviours: blinking, dozing off and
 * waking up, random chatter and the random natural actions.
 *
 * Pure logic on purpose. The clock, the randomness and the timers are injected
 * by the host, so every rule below is unit-tested on a fake clock instead of by
 * waiting minutes in a real window. The renderer keeps the "what" (animator,
 * IPC, drawing) behind four callbacks.
 *
 * Two rules matter most and used to be enforced nowhere:
 *
 *   - A blink is a SEATED pose. It only plays while the cat is sitting still,
 *     never while it walks or dozes.
 *   - The cat dozes when it has been STILL and left alone for a while -- not
 *     merely when the user has not clicked it. Keying this on clicks alone made
 *     a roaming cat doze at every stop and a following cat doze on arrival.
 */

/** Everything the scheduler may know about the cat, read when a timer fires. */
export interface IdleSnapshot {
  paused: boolean;
  /** false while hidden, locked out or suspended */
  active: boolean;
  dragging: boolean;
  /** the controller is travelling this frame (walking or chasing) */
  moving: boolean;
  /** base animation key: 'sit', 'walk' or 'sleep' */
  base: string;
  /** a transient reaction or natural action is on screen */
  transient: boolean;
  /** a held pose (the cat is being carried) is active */
  held: boolean;
}

export interface IdleSettings {
  bubblesEnabled: boolean;
  randomChatter: boolean;
  naturalEnabled: boolean;
  naturalFrequency: NaturalFrequency;
}

export interface IdleHost<Timer = unknown> {
  /** the cat right now; re-read at the moment each timer fires */
  state(): IdleSnapshot;
  now(): number;
  random(): number;
  setTimer(callback: () => void, ms: number): Timer;
  clearTimer(timer: Timer): void;
  /** whether the atlas has an animation (the wake-up stretch is optional) */
  hasAnim(key: string): boolean;
  blink(): void;
  chatter(): void;
  natural(): void;
  wake(): void;
}

/** random chatter: 3-5 minutes between attempts */
const CHATTER_MIN_MS = 180_000;
const CHATTER_SPREAD_MS = 120_000;
/** dozing this long earns a wake-up stretch */
const WAKE_MIN_MS = 18_000;
const WAKE_SPREAD_MS = 12_000;
/** a blink that could not play is retried this soon, not a full interval later */
const BLINK_RETRY_MS = 2_000;
/** after a pomodoro or reminder line, the cat's own small talk waits this long */
const CHATTER_HOLD_MS = 60_000;

const NATURAL_TIMING: Record<NaturalFrequency, { first: number; firstJitter: number; next: number; nextJitter: number }> = {
  low: { first: 22_000, firstJitter: 8_000, next: 75_000, nextJitter: 45_000 },
  normal: { first: 15_000, firstJitter: 7_000, next: 45_000, nextJitter: 30_000 },
  high: { first: 8_000, firstJitter: 6_000, next: 25_000, nextJitter: 20_000 },
};

export class IdleScheduler<Timer = unknown> {
  private lastActivity: number;
  private blinkTimer: Timer | null = null;
  private chatterTimer: Timer | null = null;
  private naturalTimer: Timer | null = null;
  private wakeTimer: Timer | null = null;
  /** false while the pet is paused, hidden, locked out or suspended */
  private running = true;
  private pausedAt: number | null = null;
  private settings: IdleSettings | null = null;
  /** a focus session is on: the cat keeps quiet */
  private focusMode = false;
  private chatterHoldUntil = Number.NEGATIVE_INFINITY;
  /** when the armed chatter timer is due */
  private chatterDueAt = Number.POSITIVE_INFINITY;

  constructor(
    private readonly host: IdleHost<Timer>,
    private readonly options: { testMode: boolean; fastIdle: boolean },
  ) {
    this.lastActivity = host.now();
  }

  /** diagnostics: a random chatter / natural action is currently armed */
  get chatterScheduled(): boolean {
    return this.chatterTimer !== null;
  }

  get naturalScheduled(): boolean {
    return this.naturalTimer !== null;
  }

  /** The user touched the cat, or it just woke up: restart the doze clock. */
  noteInteraction(): void {
    this.lastActivity = this.host.now();
    if (!this.running) this.pausedAt = this.lastActivity;
  }

  /** Wind the doze clock back, so an automated run can doze on demand. */
  ageIdle(ms: number): void {
    const now = this.host.now();
    this.lastActivity = now - ms;
    if (!this.running) this.pausedAt = now;
  }

  get focusing(): boolean {
    return this.focusMode;
  }

  /**
   * A focus session started or ended. While focusing the cat keeps quiet: the
   * chatter and random-action timers are dropped and not re-armed, whatever
   * the settings say, until the session ends.
   */
  setFocus(focusing: boolean): void {
    if (this.focusMode === focusing) return;
    this.focusMode = focusing;
    if (focusing) {
      this.dismiss(this.chatterTimer);
      this.chatterTimer = null;
      this.dismiss(this.naturalTimer);
      this.naturalTimer = null;
      return;
    }
    this.armChatter();
    this.armNatural(false);
  }

  /** A pomodoro or reminder line was just shown; the small talk waits a while. */
  noteCompanionCue(): void {
    const now = this.host.now();
    this.chatterHoldUntil = now + CHATTER_HOLD_MS;
    // A chatter that is already on its way and would land inside that while is
    // pushed to just after it, so two bubbles never follow hard on each other.
    if (this.chatterTimer !== null && this.chatterDueAt <= this.chatterHoldUntil + 1000) {
      this.armChatter(this.chatterHoldUntil + 1000 - now);
    }
  }

  /**
   * True when the cat has been still and left alone long enough to doze.
   *
   * A travelling or carried cat counts as busy, however long ago the last click
   * was: every such frame restarts the doze clock.
   */
  sleepy(): boolean {
    const state = this.host.state();
    if (state.moving || state.dragging) this.lastActivity = this.host.now();
    return this.host.now() - this.lastActivity > TUNING.sleepAfterMs;
  }

  /**
   * Per-frame housekeeping: keep the one-shot wake-up armed exactly while the
   * cat is dozing, and nowhere else.
   */
  tick(): void {
    const state = this.host.state();
    if (!this.running || state.transient || state.held || !this.sleepy() || !this.host.hasAnim('wakeUp')) {
      this.dismiss(this.wakeTimer);
      this.wakeTimer = null;
      return;
    }
    if (this.wakeTimer !== null) return;
    this.wakeTimer = this.host.setTimer(() => {
      this.wakeTimer = null;
      const state = this.host.state();
      // only a cat that is still asleep stretches; one that got up meanwhile
      // (cursor moved, user clicked) simply carries on
      if (this.running && !state.transient && state.base === 'sleep') {
        this.noteInteraction();
        this.host.wake();
      }
    }, this.options.fastIdle ? 60 : WAKE_MIN_MS + this.host.random() * WAKE_SPREAD_MS);
  }

  /** Start the idle life after boot. */
  start(settings: IdleSettings): void {
    this.settings = settings;
    this.armBlink();
    this.armChatter();
    this.armNatural(true);
  }

  /** Apply a config change; only the timers it affects are re-armed. */
  applySettings(next: IdleSettings): void {
    const previous = this.settings;
    this.settings = next;
    if (!previous) return;
    if (previous.randomChatter !== next.randomChatter || previous.bubblesEnabled !== next.bubblesEnabled) {
      this.armChatter();
    }
    if (previous.naturalEnabled !== next.naturalEnabled || previous.naturalFrequency !== next.naturalFrequency) {
      this.armNatural(true);
    }
  }

  /**
   * Pause, hide, lock or suspend: stop every idle timer so the renderer
   * process gets to idle completely, and exclude the stopped period from the
   * doze clock so resuming never puts the cat to sleep on the first frame.
   */
  setRunning(running: boolean): void {
    if (running === this.running) return;
    this.running = running;
    if (!running) {
      this.pausedAt = this.host.now();
      this.dismiss(this.blinkTimer);
      this.blinkTimer = null;
      this.dismiss(this.wakeTimer);
      this.wakeTimer = null;
      this.dismiss(this.chatterTimer);
      this.chatterTimer = null;
      this.dismiss(this.naturalTimer);
      this.naturalTimer = null;
    } else {
      if (this.pausedAt !== null) {
        this.lastActivity += Math.max(0, this.host.now() - this.pausedAt);
        this.pausedAt = null;
      }
      this.armBlink(BLINK_RETRY_MS + this.host.random() * 2_000);
      this.armChatter();
      this.armNatural(false);
    }
  }

  private dismiss(timer: Timer | null): void {
    if (timer !== null) this.host.clearTimer(timer);
  }

  private blinkInterval(): number {
    return TUNING.blinkEveryMs * (0.6 + this.host.random() * 0.9);
  }

  private armBlink(delay = this.blinkInterval()): void {
    this.dismiss(this.blinkTimer);
    this.blinkTimer = null;
    if (!this.running) return;
    this.blinkTimer = this.host.setTimer(() => {
      this.blinkTimer = null;
      if (!this.running) return;
      const state = this.host.state();
      const played = this.canBlink(state);
      if (played) this.host.blink();
      // A blink that could not play (walking, carried) is worth another try
      // soon. A dozing cat stays asleep for a good while: wait a full interval.
      this.armBlink(played || state.base === 'sleep' ? this.blinkInterval() : BLINK_RETRY_MS);
    }, delay);
  }

  /** only a sitting, still, unoccupied cat blinks */
  private canBlink(state: IdleSnapshot): boolean {
    return !state.paused && state.active && !state.dragging && !state.moving &&
      !state.transient && !state.held && state.base === 'sit';
  }

  /** the cat has its paws free: not paused, not carried, not already busy */
  private canDoIdleAction(state: IdleSnapshot): boolean {
    return !state.paused && state.active && !state.dragging && !state.moving &&
      !state.transient && !state.held;
  }

  private armChatter(delay = this.chatterDelay()): void {
    this.dismiss(this.chatterTimer);
    this.chatterTimer = null;
    this.chatterDueAt = Number.POSITIVE_INFINITY;
    const settings = this.settings;
    // Automated runs trigger exact lines through the test hook instead of waiting.
    if (!this.running || !settings || this.options.testMode || this.focusMode ||
      !settings.randomChatter || !settings.bubblesEnabled) return;
    this.chatterDueAt = this.host.now() + delay;
    this.chatterTimer = this.host.setTimer(() => {
      this.chatterTimer = null;
      if (!this.running) return;
      const state = this.host.state();
      if (this.canDoIdleAction(state)) this.host.chatter();
      this.armChatter();
    }, delay);
  }

  /** the usual 3-5 minutes, but never before a companion line has had its moment */
  private chatterDelay(): number {
    const delay = CHATTER_MIN_MS + this.host.random() * CHATTER_SPREAD_MS;
    return Math.max(delay, this.chatterHoldUntil - this.host.now() + 1000);
  }

  private armNatural(first: boolean): void {
    this.dismiss(this.naturalTimer);
    this.naturalTimer = null;
    const settings = this.settings;
    // The random schedule is off in automated runs and when the user opts out;
    // explicit previews go through their own path and need no timer.
    if (!this.running || !settings || this.options.testMode || this.focusMode || !settings.naturalEnabled) return;
    const timing = NATURAL_TIMING[settings.naturalFrequency];
    const delay = first
      ? timing.first + this.host.random() * timing.firstJitter
      : timing.next + this.host.random() * timing.nextJitter;
    this.naturalTimer = this.host.setTimer(() => {
      this.naturalTimer = null;
      if (!this.running) return;
      const state = this.host.state();
      // natural actions start from the seated pose only
      if (this.canDoIdleAction(state) && state.base === 'sit') this.host.natural();
      this.armNatural(false);
    }, delay);
  }
}
