import test from 'node:test';
import assert from 'node:assert/strict';

import core from '../dist/main/companion-core.js';

const { DEFAULT_COMPANION_OPTIONS, CompanionScheduler, formatCountdown, isReminderCue } = core;

const MINUTE = 60_000;
const BASE = {
  pomodoroFocusMinutes: 25,
  pomodoroBreakMinutes: 5,
  pomodoroAutoNext: false,
  breakReminderEnabled: false,
  breakReminderMinutes: 45,
};
const DESKTOP = {
  screenLocked: false,
  systemSuspended: false,
  manuallyHidden: false,
  autoHidden: false,
  paused: false,
  bubblesEnabled: true,
  held: false,
};

/**
 * The scheduler on a fake clock with fake timers. `advance` runs time forward
 * and fires the timers in order; `tickEveryMs` additionally calls evaluate()
 * on that cadence, the way the app's once-a-second tick does.
 */
function harness(settings = {}, env = {}, options = {}) {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const events = [];
  const host = {
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, at: now + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  };
  const scheduler = new CompanionScheduler(host, { ...BASE, ...settings }, { ...DESKTOP, ...env }, options);
  scheduler.setListener((event) => {
    events.push(event.type === 'cue' ? `cue:${event.cue}` : `phase:${event.phase}${event.paused ? ':paused' : ''}`);
  });
  const advance = (ms, tickEveryMs = 0) => {
    const target = now + ms;
    let nextTick = tickEveryMs ? now + tickEveryMs : Number.POSITIVE_INFINITY;
    for (let guard = 0; guard < 1_000_000; guard++) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due && nextTick > target) break;
      if (nextTick <= target && (!due || nextTick <= due[1].at)) {
        now = nextTick;
        nextTick += tickEveryMs;
        scheduler.evaluate();
        continue;
      }
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = target;
  };
  return {
    scheduler,
    advance,
    timers,
    events,
    cues: () => events.filter((event) => event.startsWith('cue:')).map((event) => event.slice(4)),
    take: () => events.splice(0),
    pomodoro: () => scheduler.snapshot().pomodoro,
    reminder: () => scheduler.snapshot().reminder,
  };
}

test('a focus session runs, breaks and rests on its own timers', () => {
  const h = harness();
  assert.equal(h.pomodoro().phase, 'idle');
  assert.equal(h.pomodoro().remainingLabel, '0:00');
  assert.equal(h.pomodoro().totalMs, 0);
  assert.equal(h.scheduler.start(), true);
  assert.equal(h.scheduler.start(), false, 'a session that runs is not restarted');
  assert.deepEqual(h.take(), ['phase:focus', 'cue:focus-start']);
  assert.equal(h.pomodoro().phase, 'focus');
  assert.equal(h.pomodoro().paused, false);
  assert.equal(h.pomodoro().totalMs, 25 * MINUTE);
  assert.equal(h.pomodoro().remainingLabel, '25:00');

  h.advance(MINUTE * 24 + 57_000, 1000);
  assert.equal(h.pomodoro().remainingLabel, '0:03');
  h.advance(2999);
  assert.equal(h.pomodoro().phase, 'focus', 'not over until the last second has passed');
  h.advance(1);
  assert.equal(h.pomodoro().phase, 'break');
  assert.equal(h.pomodoro().completed, 1);
  assert.equal(h.pomodoro().totalMs, 5 * MINUTE);
  assert.equal(h.pomodoro().remainingLabel, '5:00');
  assert.deepEqual(h.take(), ['phase:break', 'cue:focus-end']);

  h.advance(5 * MINUTE - 1);
  assert.equal(h.pomodoro().phase, 'break');
  h.advance(1);
  assert.equal(h.pomodoro().phase, 'idle');
  assert.equal(h.pomodoro().completed, 1, 'finished sessions are counted, not reset');
  assert.equal(h.pomodoro().remainingLabel, '0:00');
  assert.deepEqual(h.take(), ['phase:idle', 'cue:break-end']);
  h.advance(60 * MINUTE, 1000);
  assert.equal(h.pomodoro().phase, 'idle', 'nothing else happens until someone starts a session');
  assert.deepEqual(h.take(), []);
});

test('the once-a-second tick keeps both clocks running (they used to stop after the first one)', () => {
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 45 });
  h.scheduler.start();
  h.advance(MINUTE, 1000);
  assert.equal(h.pomodoro().remainingLabel, '24:00');
  assert.equal(h.reminder().remainingLabel, '44:00');
  // the probe's fast-forward moves the same clocks
  h.scheduler.advance(10_000);
  assert.equal(h.pomodoro().remainingLabel, '23:50');
  assert.equal(h.reminder().remainingLabel, '43:50');
  assert.equal(h.scheduler.advance(-5), undefined);
  h.advance(23 * MINUTE + 50_000, 1000);
  assert.equal(h.pomodoro().phase, 'break');
  h.scheduler.advance(5 * MINUTE + 1000);
  assert.equal(h.pomodoro().phase, 'idle');
  h.advance(14 * MINUTE, 1000);
  assert.equal(h.cues().includes('sit-break'), false, 'the reminder is due at minute 45 of virtual time');
  h.advance(MINUTE, 1000);
  assert.deepEqual(h.cues(), ['focus-start', 'focus-end', 'break-end', 'sit-break']);
  // the interval restarted when the reminder fell due, one second before now
  assert.ok(h.reminder().remainingMs > 44 * MINUTE && h.reminder().remainingMs <= 45 * MINUTE,
    `a seen reminder restarts its interval: ${h.reminder().remainingLabel}`);
});

test('without any tick the deadline timer alone carries the session across its boundaries', () => {
  const h = harness();
  h.scheduler.start();
  assert.equal(h.timers.size, 1, 'exactly one host timer, for whatever happens next');
  h.scheduler.evaluate();
  h.scheduler.evaluate();
  assert.equal(h.timers.size, 1, 'a tick re-arms that one timer and adds none');
  h.advance(25 * MINUTE);
  assert.equal(h.pomodoro().phase, 'break');
  h.advance(5 * MINUTE);
  assert.equal(h.pomodoro().phase, 'idle');
  assert.equal(h.timers.size, 0, 'nothing left armed with no session and no reminders');
});

test('pausing freezes the session where it is and carrying on continues from there', () => {
  const h = harness();
  assert.equal(h.scheduler.pause(), false, 'nothing to pause while idle');
  assert.equal(h.scheduler.resume(), false);
  h.scheduler.start();
  h.advance(10 * MINUTE);
  assert.equal(h.scheduler.pause(), true);
  assert.equal(h.scheduler.pause(), false, 'already paused');
  assert.equal(h.pomodoro().paused, true);
  assert.equal(h.pomodoro().phase, 'focus', 'the phase is kept and the pause is a flag on top of it');
  assert.equal(h.pomodoro().remainingLabel, '15:00');
  assert.equal(h.timers.size, 0);
  h.advance(30 * MINUTE, 1000);
  assert.equal(h.pomodoro().remainingLabel, '15:00', 'no time passes while paused');
  assert.equal(h.scheduler.togglePause(), true);
  assert.equal(h.pomodoro().paused, false);
  h.advance(1000);
  assert.equal(h.pomodoro().remainingLabel, '14:59');
  assert.equal(h.scheduler.togglePause(), true);
  assert.equal(h.pomodoro().paused, true);
  assert.deepEqual(h.take(), ['phase:focus', 'cue:focus-start', 'phase:focus:paused', 'phase:focus', 'phase:focus:paused']);
  // pausing during a break keeps the break, and auto-next still applies when it ends
  const g = harness({ pomodoroAutoNext: true });
  g.scheduler.start();
  g.advance(25 * MINUTE);
  g.scheduler.pause();
  g.advance(60 * MINUTE);
  assert.equal(g.pomodoro().phase, 'break');
  g.scheduler.resume();
  g.advance(5 * MINUTE);
  assert.equal(g.pomodoro().phase, 'focus');
});

test('reset returns to idle, keeps the count and forgets a cue nobody saw', () => {
  const h = harness({ pomodoroFocusMinutes: 5 });
  assert.equal(h.scheduler.reset(), false, 'nothing to reset while idle');
  h.scheduler.start();
  h.advance(MINUTE);
  h.scheduler.setEnvironment({ manuallyHidden: true });
  h.advance(4 * MINUTE);
  assert.equal(h.pomodoro().phase, 'break');
  assert.equal(h.scheduler.pendingCue, 'focus-end');
  assert.equal(h.scheduler.reset(), true);
  assert.equal(h.pomodoro().phase, 'idle');
  assert.equal(h.pomodoro().paused, false);
  assert.equal(h.pomodoro().remainingLabel, '0:00');
  assert.equal(h.scheduler.pendingCue, null, 'the cue belonged to the session that was thrown away');
  h.scheduler.setEnvironment({ manuallyHidden: false });
  h.advance(MINUTE);
  assert.deepEqual(h.cues(), ['focus-start']);
  assert.equal(h.pomodoro().completed, 1);
  assert.equal(h.scheduler.reset(), false);
});

test('auto-next runs the break straight into the next focus session', () => {
  const h = harness({ pomodoroAutoNext: true });
  h.scheduler.start();
  h.advance(25 * MINUTE);
  assert.equal(h.pomodoro().phase, 'break');
  h.advance(5 * MINUTE - 1);
  assert.equal(h.pomodoro().phase, 'break');
  h.advance(1);
  assert.equal(h.pomodoro().phase, 'focus');
  assert.equal(h.pomodoro().completed, 1);
  assert.equal(h.pomodoro().totalMs, 25 * MINUTE);
  assert.deepEqual(h.take(), [
    'phase:focus', 'cue:focus-start', 'phase:break', 'cue:focus-end', 'phase:focus', 'cue:next-round',
  ]);
  h.advance(25 * MINUTE);
  assert.equal(h.pomodoro().completed, 2);
  assert.equal(h.pomodoro().phase, 'break');
  // switching it off during a break ends the chain after that break
  h.scheduler.applySettings({ ...BASE, pomodoroAutoNext: false });
  h.advance(5 * MINUTE);
  assert.equal(h.pomodoro().phase, 'idle');
  // (the cues before the `take()` above are gone from the list)
  assert.deepEqual(h.cues(), ['focus-end', 'break-end']);
});

test('new lengths apply from the next phase on and never cut a session short', () => {
  const h = harness();
  h.scheduler.start();
  h.advance(5 * MINUTE);
  h.scheduler.applySettings({ ...BASE, pomodoroFocusMinutes: 50, pomodoroBreakMinutes: 15 });
  assert.equal(h.pomodoro().remainingLabel, '20:00', 'the running session keeps the length it started with');
  assert.equal(h.pomodoro().totalMs, 25 * MINUTE);
  h.advance(20 * MINUTE);
  assert.equal(h.pomodoro().phase, 'break');
  assert.equal(h.pomodoro().totalMs, 15 * MINUTE, 'the break takes its new length at once');
  h.advance(15 * MINUTE);
  assert.equal(h.pomodoro().phase, 'idle');
  h.scheduler.start();
  assert.equal(h.pomodoro().totalMs, 50 * MINUTE);
});

test('a locked screen or a sleeping machine stops the clocks and keeps what is left', () => {
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 45 });
  h.scheduler.start();
  h.advance(5 * MINUTE);
  h.scheduler.setEnvironment({ screenLocked: true });
  assert.equal(h.timers.size, 0, 'nothing runs while locked');
  h.advance(60 * MINUTE, 1000);
  assert.equal(h.pomodoro().remainingLabel, '20:00');
  assert.equal(h.pomodoro().phase, 'focus', 'leaving for an hour finishes no session');
  h.scheduler.setEnvironment({ screenLocked: false });
  h.advance(MINUTE);
  assert.equal(h.pomodoro().remainingLabel, '19:00');

  h.scheduler.setEnvironment({ systemSuspended: true });
  h.advance(60 * MINUTE);
  assert.equal(h.pomodoro().remainingLabel, '19:00');
  h.scheduler.setEnvironment({ systemSuspended: false });
  h.advance(MINUTE);
  assert.equal(h.pomodoro().remainingLabel, '18:00');
  assert.deepEqual(h.take(), ['phase:focus', 'cue:focus-start']);
});

test('a cue that comes due while the cat cannot be seen waits, and is dropped if it waits too long', () => {
  const cases = [
    ['manuallyHidden', 'the user hid the pet'],
    ['autoHidden', 'a full-screen app covers the display'],
    ['paused', 'the animation is frozen'],
    ['bubblesEnabled', 'bubbles are off'],
    ['held', 'the pointer is carrying the cat'],
  ];
  for (const [flag, why] of cases) {
    const h = harness({ pomodoroFocusMinutes: 5 });
    h.scheduler.start();
    h.advance(4 * MINUTE + 59_000);
    h.scheduler.setEnvironment({ [flag]: flag !== 'bubblesEnabled' });
    h.advance(1000);
    assert.equal(h.pomodoro().phase, 'break', `${why}: the session still moves on`);
    assert.equal(h.scheduler.pendingCue, 'focus-end', why);
    assert.equal(h.cues().includes('focus-end'), false, `${why}: the cue must not be handed over`);
    h.advance(MINUTE);
    assert.equal(h.scheduler.pendingCue, 'focus-end', `${why}: still within the two minutes`);
    h.scheduler.setEnvironment({ [flag]: flag === 'bubblesEnabled' });
    assert.equal(h.scheduler.pendingCue, null, `${why}: delivered the moment the cat can be seen`);
    assert.equal(h.cues().includes('focus-end'), true, why);
  }
  // too late: a focus-end nobody saw within two minutes is skipped, not replayed
  const late = harness({ pomodoroFocusMinutes: 5 });
  late.scheduler.start();
  late.advance(4 * MINUTE + 59_000);
  late.scheduler.setEnvironment({ manuallyHidden: true });
  late.advance(1000);
  assert.equal(late.scheduler.pendingCue, 'focus-end');
  late.advance(2 * MINUTE - 1);
  assert.equal(late.scheduler.pendingCue, 'focus-end');
  late.advance(1);
  assert.equal(late.scheduler.pendingCue, null, 'dropped by its own timer, before anyone comes back');
  late.scheduler.setEnvironment({ manuallyHidden: false });
  late.advance(MINUTE);
  assert.deepEqual(late.cues(), ['focus-start']);
});

test('a reminder waits five minutes for a quiet moment, then skips', () => {
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 10 });
  h.advance(9 * MINUTE + 59_000);
  h.scheduler.setEnvironment({ autoHidden: true });
  h.advance(1000);
  assert.equal(h.scheduler.pendingCue, 'sit-break');
  assert.deepEqual(h.cues(), []);
  h.advance(5 * MINUTE - 1000);
  assert.equal(h.scheduler.pendingCue, 'sit-break');
  h.advance(1000);
  assert.equal(h.scheduler.pendingCue, null, 'skipped: the interval restarted when it fell due');
  h.scheduler.setEnvironment({ autoHidden: false });
  h.advance(MINUTE);
  assert.deepEqual(h.cues(), [], 'a skipped reminder is never replayed');
  assert.equal(h.reminder().remainingLabel, '4:00', 'six minutes into the interval that restarted at the due time');
});

test('two companion cues are never closer together than the spacing', () => {
  // focus ends at 5:00 and the break ends at 10:00, exactly when the reminder is due
  const h = harness({ pomodoroFocusMinutes: 5, breakReminderEnabled: true, breakReminderMinutes: 10 });
  h.scheduler.start();
  h.advance(10 * MINUTE);
  assert.deepEqual(h.cues(), ['focus-start', 'focus-end', 'break-end']);
  assert.equal(h.scheduler.pendingCue, 'sit-break', 'the reminder gives the pomodoro cue its moment');
  h.advance(29_999);
  assert.equal(h.scheduler.pendingCue, 'sit-break');
  h.advance(1);
  assert.equal(h.scheduler.pendingCue, null);
  assert.deepEqual(h.cues(), ['focus-start', 'focus-end', 'break-end', 'sit-break']);
  assert.equal(h.timers.size, 1);
  h.advance(10 * MINUTE);
  assert.equal(h.cues()[4], 'water-break', 'sitting and drinking water take turns');
  assert.equal(h.timers.size <= 1, true, 'one deadline timer at any time');
});

test('a newer cue replaces an older one, but the wait is counted from the first', () => {
  const h = harness({ pomodoroFocusMinutes: 5 }, {}, { pomodoroCueTtlMs: 10 * MINUTE });
  h.scheduler.start();
  h.scheduler.setEnvironment({ manuallyHidden: true });
  h.advance(10 * MINUTE);
  assert.equal(h.scheduler.pendingCue, 'break-end', 'the newest cue is the one kept');
  h.advance(4 * MINUTE);
  assert.equal(h.scheduler.pendingCue, 'break-end');
  h.advance(MINUTE);
  assert.equal(h.scheduler.pendingCue, null, 'ten minutes after the FIRST of them, not the second');
  const g = harness({ pomodoroFocusMinutes: 5 }, {}, { pomodoroCueTtlMs: 10 * MINUTE });
  g.scheduler.start();
  g.scheduler.setEnvironment({ manuallyHidden: true });
  g.advance(10 * MINUTE);
  g.scheduler.setEnvironment({ manuallyHidden: false });
  assert.deepEqual(g.cues(), ['focus-start', 'break-end'], 'only the newest is played');
});

test('a pending reminder yields to a pomodoro cue and cannot expire it early', () => {
  // 1) pomodoro cue already waiting: a reminder arriving while hidden yields
  const h = harness({ pomodoroFocusMinutes: 5, breakReminderEnabled: true, breakReminderMinutes: 5 });
  h.scheduler.start();
  h.advance(4 * MINUTE + 50_000);
  h.scheduler.setEnvironment({ manuallyHidden: true });
  h.advance(10_000);
  assert.equal(h.scheduler.pendingCue, 'focus-end', 'pomodoro cue wins when both collide while hidden');
  h.scheduler.setEnvironment({ manuallyHidden: false });
  assert.deepEqual(h.cues(), ['focus-start', 'focus-end']);

  // 2) an older reminder waiting >2min must not immediately expire a brand-new focus-end cue
  const g = harness({ pomodoroFocusMinutes: 8, breakReminderEnabled: true, breakReminderMinutes: 5 });
  g.scheduler.start();
  g.advance(4 * MINUTE + 59_000);
  g.scheduler.setEnvironment({ manuallyHidden: true });
  g.advance(1000);
  assert.equal(g.scheduler.pendingCue, 'sit-break');
  // 3 minutes later (> 2min pomodoro TTL, < 5min reminder grace), focus ends
  g.advance(3 * MINUTE);
  assert.equal(g.pomodoro().phase, 'break');
  assert.equal(g.scheduler.pendingCue, 'focus-end', 'fresh pomodoro cue replaces older reminder with its own TTL');
  g.advance(MINUTE);
  assert.equal(g.scheduler.pendingCue, 'focus-end', 'still alive within its own 2-minute TTL');
  g.scheduler.setEnvironment({ manuallyHidden: false });
  assert.deepEqual(g.cues(), ['focus-start', 'focus-end']);
});

test('coming back after a lock gives the reminders a grace period', () => {
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 10 });
  h.advance(9 * MINUTE + 50_000);
  h.scheduler.setEnvironment({ screenLocked: true });
  h.advance(30 * MINUTE);
  h.scheduler.setEnvironment({ screenLocked: false });
  assert.equal(h.reminder().remainingLabel, '2:00', 'a reminder that was ten seconds away waits two minutes');
  h.advance(2 * MINUTE - 1000);
  assert.deepEqual(h.cues(), []);
  h.advance(1000);
  assert.deepEqual(h.cues(), ['sit-break']);

  const g = harness({ breakReminderEnabled: true, breakReminderMinutes: 10 });
  g.advance(5 * MINUTE);
  g.scheduler.setEnvironment({ systemSuspended: true });
  g.advance(30 * MINUTE);
  g.scheduler.setEnvironment({ systemSuspended: false });
  assert.equal(g.reminder().remainingLabel, '5:00', 'one further away is left where it was');
});

test('changing the reminder settings never fires one on the spot', () => {
  // a shorter interval
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 45 });
  h.advance(44 * MINUTE + 30_000);
  h.scheduler.applySettings({ ...BASE, breakReminderEnabled: true, breakReminderMinutes: 10 });
  h.advance(29_999);
  assert.deepEqual(h.cues(), []);
  h.advance(1);
  assert.deepEqual(h.cues(), ['sit-break']);
  // a longer interval keeps the time already put in
  const g = harness({ breakReminderEnabled: true, breakReminderMinutes: 45 });
  g.advance(20 * MINUTE);
  g.scheduler.applySettings({ ...BASE, breakReminderEnabled: true, breakReminderMinutes: 60 });
  assert.equal(g.reminder().remainingLabel, '40:00');
  // switching it on starts the interval from now
  const off = harness({ breakReminderEnabled: false, breakReminderMinutes: 10 });
  off.advance(9 * MINUTE);
  off.scheduler.applySettings({ ...BASE, breakReminderEnabled: true, breakReminderMinutes: 10 });
  assert.equal(off.reminder().enabled, true);
  assert.equal(off.reminder().remainingLabel, '10:00');
  off.advance(10 * MINUTE);
  assert.deepEqual(off.cues(), ['sit-break']);
  // switching it off drops a reminder that was still waiting
  off.advance(9 * MINUTE + 59_000);
  off.scheduler.setEnvironment({ held: true });
  off.advance(1000);
  assert.equal(off.scheduler.pendingCue, 'water-break');
  off.scheduler.applySettings({ ...BASE, breakReminderEnabled: false, breakReminderMinutes: 10 });
  assert.equal(off.scheduler.pendingCue, null);
  assert.equal(off.reminder().enabled, false);
  assert.equal(off.timers.size, 0);
});

test('surroundings that do not change whether the desktop is in use only re-check the cues', () => {
  const h = harness();
  h.scheduler.start();
  h.advance(MINUTE);
  h.scheduler.setEnvironment({ held: true });
  h.scheduler.setEnvironment({ held: false });
  h.scheduler.setEnvironment({ paused: true });
  h.scheduler.setEnvironment({ bubblesEnabled: false });
  h.advance(MINUTE);
  assert.equal(h.pomodoro().remainingLabel, '23:00', 'being carried or frozen does not stop the clock');
  assert.deepEqual(h.take(), ['phase:focus', 'cue:focus-start']);
});

test('the snapshot is plain data for the tray and the settings page', () => {
  const idle = harness().scheduler.snapshot();
  assert.deepEqual(idle.pomodoro, {
    phase: 'idle', paused: false, remainingMs: 0, remainingLabel: '0:00', totalMs: 0, completed: 0,
  });
  assert.deepEqual(idle.reminder, { enabled: false, intervalMs: 45 * MINUTE, remainingMs: 45 * MINUTE, remainingLabel: '45:00' });
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 30, pomodoroFocusMinutes: 25 });
  h.scheduler.start();
  h.advance(18 * MINUTE + 18_000);
  const snap = h.scheduler.snapshot();
  assert.equal(snap.pomodoro.remainingLabel, '6:42');
  assert.equal(snap.pomodoro.remainingMs, snap.pomodoro.totalMs - 18 * MINUTE - 18_000);
  assert.equal(snap.reminder.enabled, true);
  assert.equal(snap.reminder.intervalMs, 30 * MINUTE);
  assert.equal(snap.reminder.remainingLabel, '11:42');
  assert.equal(JSON.stringify(snap).includes('function'), false);
});

test('countdown labels, reminder kinds and the default spacing', () => {
  assert.equal(formatCountdown(0), '0:00');
  assert.equal(formatCountdown(999), '0:01');
  assert.equal(formatCountdown(1000), '0:01');
  assert.equal(formatCountdown(59_001), '1:00');
  assert.equal(formatCountdown(1_122_000), '18:42');
  assert.equal(formatCountdown(-5), '0:00');
  assert.equal(isReminderCue('sit-break'), true);
  assert.equal(isReminderCue('water-break'), true);
  for (const cue of ['focus-start', 'focus-end', 'break-end', 'next-round']) assert.equal(isReminderCue(cue), false);
  assert.deepEqual(DEFAULT_COMPANION_OPTIONS, {
    cueSpacingMs: 30_000, pomodoroCueTtlMs: 120_000, reminderGraceMs: 300_000,
    postUnlockGraceMs: 120_000, settingsSettleMs: 30_000,
  });
});

test('dispose leaves no timer and no listener behind', () => {
  const h = harness({ breakReminderEnabled: true, breakReminderMinutes: 10 });
  h.scheduler.start();
  assert.equal(h.timers.size, 1);
  h.take();
  h.scheduler.dispose();
  assert.equal(h.timers.size, 0);
  h.advance(60 * MINUTE, 1000);
  assert.deepEqual(h.take(), []);
  assert.equal(h.scheduler.pendingCue, null);
  h.scheduler.dispose();
});
