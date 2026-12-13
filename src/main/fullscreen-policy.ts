/**
 * Whether the pet should be on screen right now, and whether the full-screen
 * detector should be looking.
 *
 * Pure: the main process feeds these functions flags and acts on the answer,
 * so every priority rule here is unit-tested without a window, a child process
 * or a second monitor. The rules, in order of precedence:
 *
 *   1. The user's own "hide the pet" always wins. A full-screen app ending
 *      never brings back a cat the user hid on purpose.
 *   2. A locked screen or a suspended machine stops the pet, whatever else.
 *   3. With the switch on, a full-screen window covering the pet's display
 *      hides the pet temporarily; that state is never persisted.
 */

export type PresenceReason = 'visible' | 'manual' | 'fullscreen' | 'system';

export interface PresenceInput {
  /** the user's own "hide the pet" (a runtime flag, not persisted) */
  manuallyHidden: boolean;
  screenLocked: boolean;
  systemSuspended: boolean;
  /** the settings switch for full-screen auto-hide */
  autoHideEnabled: boolean;
  /** a full-screen window is covering the display the pet lives on */
  fullscreenCovering: boolean;
}

export interface PresenceDecision {
  /** whether the pet is on screen and animating */
  visible: boolean;
  reason: PresenceReason;
  /** whether the detector should be polling right now */
  polling: boolean;
}

/** the pet window itself has to be hidden (not merely stopped) for these */
export function reasonHidesWindow(reason: PresenceReason): boolean {
  return reason === 'manual' || reason === 'fullscreen';
}

export function decidePresence(input: PresenceInput): PresenceDecision {
  const polling = input.autoHideEnabled && !input.manuallyHidden && !input.screenLocked && !input.systemSuspended;
  if (input.manuallyHidden) return { visible: false, reason: 'manual', polling };
  if (input.screenLocked || input.systemSuspended) return { visible: false, reason: 'system', polling };
  if (input.autoHideEnabled && input.fullscreenCovering) return { visible: false, reason: 'fullscreen', polling };
  return { visible: true, reason: 'visible', polling };
}

/**
 * What the detector child answers with for the foreground window. Every field
 * is a plain measurement; turning them into a decision is isFullscreenOnPetDisplay.
 */
export interface ForegroundReport {
  /** the child could answer at all */
  ok: boolean;
  /** there is a foreground window */
  foreground: boolean;
  /** it belongs to this app (the pet, the bubble, the settings window, a menu) */
  own: boolean;
  /** the desktop, the taskbar or another shell surface (Start, search, Alt-Tab) */
  shell: boolean;
  visible: boolean;
  minimized: boolean;
  /** WS_EX_NOACTIVATE: an overlay that is never really in front */
  noActivate: boolean;
  /** WS_EX_TRANSPARENT: click-through, so there is an ordinary window behind it */
  clickThrough: boolean;
  /** it sits on the display the pet lives on */
  sameMonitor: boolean;
  /** its rectangle IS the whole display -- not merely larger than it */
  coversMonitor: boolean;
  /** SHQueryUserNotificationState: 3 = a Direct3D app is full screen, 4 = presentation mode */
  state: number;
}

/** SHQueryUserNotificationState values that report a full-screen app */
const STATE_D3D_FULLSCREEN = 3;
const STATE_PRESENTATION_MODE = 4;

/**
 * Is the foreground window a full-screen application on the pet's display?
 *
 * Being larger than the display is not enough: a maximized window overhangs
 * its monitor by its frame on every side, so the rectangle has to match the
 * monitor. Anything this app owns, anything the shell draws, and overlays that
 * cannot take the foreground are never full-screen apps. A full-screen window
 * on another display does not count: the cat is not in its way.
 */
export function isFullscreenOnPetDisplay(report: ForegroundReport): boolean {
  if (!report.ok || !report.foreground || report.own || report.shell) return false;
  if (!report.visible || report.minimized || report.noActivate || report.clickThrough) return false;
  if (!report.sameMonitor) return false;
  return report.coversMonitor || report.state === STATE_D3D_FULLSCREEN || report.state === STATE_PRESENTATION_MODE;
}

/** the answer that means "the detector could not look": never counts as full screen */
export const BLIND_REPORT: ForegroundReport = {
  ok: false,
  foreground: false,
  own: false,
  shell: false,
  visible: false,
  minimized: false,
  noActivate: false,
  clickThrough: false,
  sameMonitor: false,
  coversMonitor: false,
  state: 0,
};

/**
 * Full-screen has to be seen twice in a row before the pet disappears, and
 * only once to come back. A window that is briefly the size of the display
 * while an app starts or switches modes costs one sample; a pet that vanishes
 * while its user is working costs their trust.
 */
export class FullscreenDebouncer {
  private streak = 0;
  private covering = false;

  constructor(private readonly confirmAfter = 2) {}

  /** feed one sample; returns whether the pet's display is considered covered */
  sample(hit: boolean): boolean {
    this.streak = hit ? this.streak + 1 : 0;
    this.covering = this.streak >= Math.max(1, this.confirmAfter);
    return this.covering;
  }

  /** the pet's display is considered covered after the samples seen so far */
  get current(): boolean {
    return this.covering;
  }

  reset(): void {
    this.streak = 0;
    this.covering = false;
  }
}
