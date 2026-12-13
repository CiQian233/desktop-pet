import test from 'node:test';
import assert from 'node:assert/strict';

import policy from '../dist/main/fullscreen-policy.js';

const { BLIND_REPORT, FullscreenDebouncer, decidePresence, isFullscreenOnPetDisplay, reasonHidesWindow } = policy;

/** a detector answer for an ordinary window in front, on the pet's display */
const REPORT = {
  ok: true, foreground: true, own: false, shell: false, visible: true, minimized: false,
  noActivate: false, clickThrough: false, sameMonitor: true, coversMonitor: false, state: 5,
};

test('the user, the system and a full-screen app outrank a visible pet, in that order', () => {
  const visible = { manuallyHidden: false, screenLocked: false, systemSuspended: false, autoHideEnabled: true, fullscreenCovering: false };
  assert.deepEqual(decidePresence(visible), { visible: true, reason: 'visible', polling: true });

  assert.deepEqual(decidePresence({ ...visible, fullscreenCovering: true }),
    { visible: false, reason: 'fullscreen', polling: true }, 'still watching, so it notices the app closing');
  // everything below beats the full-screen app
  assert.deepEqual(decidePresence({ ...visible, fullscreenCovering: true, manuallyHidden: true }),
    { visible: false, reason: 'manual', polling: false });
  assert.deepEqual(decidePresence({ ...visible, fullscreenCovering: true, screenLocked: true }),
    { visible: false, reason: 'system', polling: false });
  assert.deepEqual(decidePresence({ ...visible, fullscreenCovering: true, systemSuspended: true }),
    { visible: false, reason: 'system', polling: false });
  assert.deepEqual(decidePresence({ ...visible, screenLocked: true }), { visible: false, reason: 'system', polling: false });
  assert.deepEqual(decidePresence({ ...visible, manuallyHidden: true }), { visible: false, reason: 'manual', polling: false });
});

test('with the switch off a full-screen app changes nothing and nothing is watching', () => {
  for (const fullscreenCovering of [true, false]) {
    const decision = decidePresence({
      manuallyHidden: false, screenLocked: false, systemSuspended: false, autoHideEnabled: false, fullscreenCovering,
    });
    assert.equal(decision.visible, true);
    assert.equal(decision.reason, 'visible');
    assert.equal(decision.polling, false);
  }
});

test('the detector only runs while its answer could matter', () => {
  const base = { autoHideEnabled: true, fullscreenCovering: false };
  const watching = (flags) => decidePresence({ ...base, ...flags }).polling;
  assert.equal(watching({ manuallyHidden: false, screenLocked: false, systemSuspended: false }), true);
  for (const flags of [
    { manuallyHidden: true, screenLocked: false, systemSuspended: false },
    { manuallyHidden: false, screenLocked: true, systemSuspended: false },
    { manuallyHidden: false, screenLocked: false, systemSuspended: true },
  ]) {
    assert.equal(watching(flags), false, JSON.stringify(flags));
  }
});

test('the decision is pure: it writes nothing back and has no notion of a saved setting', () => {
  const input = { manuallyHidden: false, screenLocked: false, systemSuspended: false, autoHideEnabled: true, fullscreenCovering: true };
  const before = JSON.stringify(input);
  const decision = decidePresence(input);
  assert.equal(JSON.stringify(input), before, 'the inputs are not modified');
  assert.deepEqual(Object.keys(decision).sort(), ['polling', 'reason', 'visible']);
  assert.equal('paused' in decision, false, 'a runtime state is never a persisted preference');
});

test('only the user\'s own hide and the full-screen app hide the window itself', () => {
  assert.equal(reasonHidesWindow('manual'), true);
  assert.equal(reasonHidesWindow('fullscreen'), true);
  assert.equal(reasonHidesWindow('system'), false, 'a locked screen stops the pet where it is');
  assert.equal(reasonHidesWindow('visible'), false);
});

test('only a real full-screen window on the pet\'s own display counts', () => {
  assert.equal(isFullscreenOnPetDisplay(REPORT), false, 'an ordinary window in front');
  assert.equal(isFullscreenOnPetDisplay(BLIND_REPORT), false, 'no answer at all');

  const yes = (patch, why) => assert.equal(isFullscreenOnPetDisplay({ ...REPORT, ...patch }), true, why);
  yes({ coversMonitor: true }, 'a window that is exactly the display');
  yes({ state: 3 }, 'the shell reports a Direct3D app in full screen');
  yes({ state: 4 }, 'presentation mode');

  const no = (patch, why) => assert.equal(isFullscreenOnPetDisplay({ ...REPORT, ...patch }), false, why);
  no({ ok: false, coversMonitor: true }, 'a blind detector never hides the pet');
  no({ foreground: false, coversMonitor: true }, 'no foreground window');
  no({ own: true, coversMonitor: true }, 'this app\'s own window');
  no({ shell: true, coversMonitor: true }, 'the desktop, the taskbar, Start, Alt-Tab');
  no({ visible: false }, 'an invisible window');
  no({ minimized: true }, 'a minimized window');
  no({ noActivate: true }, 'an overlay that can never really be in front');
  no({ clickThrough: true }, 'a click-through overlay: an ordinary window is behind it');
  no({ sameMonitor: false, coversMonitor: true }, 'full screen on another display: the cat is not in the way');
  no({ sameMonitor: false, state: 3 }, '... whatever the shell says about that display');
  no({ state: 5 }, 'state 5 is "accepts notifications"');
  no({ state: 1 }, 'state 1 is "busy" (a dialog is showing)');
  no({ state: 2 }, 'state 2 is "presenting mode is not supported"');
});

test('the blind report can never be mistaken for full screen', () => {
  assert.equal(BLIND_REPORT.ok, false);
  assert.equal(isFullscreenOnPetDisplay(BLIND_REPORT), false);
  assert.deepEqual(Object.keys(BLIND_REPORT).sort(), Object.keys(REPORT).sort());
});

test('full screen must be seen twice before the pet leaves, and once to come back', () => {
  const debouncer = new FullscreenDebouncer();
  assert.equal(debouncer.sample(true), false, 'one sample: a window may merely be resizing');
  assert.equal(debouncer.current, false);
  assert.equal(debouncer.sample(false), false);
  assert.equal(debouncer.sample(true), false, 'the streak starts again');
  assert.equal(debouncer.sample(true), true, 'two in a row');
  assert.equal(debouncer.sample(true), true);
  assert.equal(debouncer.sample(false), false, 'the app closing is acted on at once');
  assert.equal(debouncer.sample(true), false, 'and it takes two again');
  debouncer.reset();
  assert.equal(debouncer.sample(true), false, 'a reset forgets what was seen');
  assert.equal(new FullscreenDebouncer(1).sample(true), true, 'the threshold is injectable');
});
