import test from 'node:test';
import assert from 'node:assert/strict';

import { IdleScheduler } from '../dist/renderer/renderer/core/idle-scheduler.js';

const SITTING = { paused: false, active: true, dragging: false, moving: false, base: 'sit', transient: false, held: false };

/**
 * A scheduler on a fake clock. `random()` is pinned to 0.5, so every interval is
 * the midpoint of its range: blink 5.46 s, first natural action 26 s, next one
 * 97.5 s, chatter 4 min, wake-up stretch 24 s.
 */
function harness({ testMode = false, fastIdle = false } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const state = { ...SITTING };
  const calls = { blink: 0, chatter: 0, natural: 0, wake: 0 };
  /** [name, time] of every callback, so intervals can be asserted exactly */
  const events = [];
  const fire = (name) => () => {
    calls[name]++;
    events.push([name, now]);
  };
  const host = {
    state: () => state,
    now: () => now,
    random: () => 0.5,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, at: now + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    hasAnim: () => true,
    blink: fire('blink'),
    chatter: fire('chatter'),
    natural: fire('natural'),
    wake: fire('wake'),
  };
  const scheduler = new IdleScheduler(host, { testMode, fastIdle });
  scheduler.start({ bubblesEnabled: true, randomChatter: true, naturalEnabled: true, naturalFrequency: 'low' });

  /** run time forward, firing timers in order; `perFrame` runs every 16 ms like the renderer loop */
  const advance = (ms, perFrame) => {
    const target = now + ms;
    let nextFrame = now;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      const frameIsNext = perFrame !== undefined && nextFrame <= target && (!due || nextFrame <= due[1].at);
      if (!due && !frameIsNext) break;
      if (frameIsNext) {
        now = nextFrame;
        nextFrame += 16;
        perFrame();
        continue;
      }
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = target;
  };
  const times = (name) => events.filter(([event]) => event === name).map(([, at]) => at);
  return { scheduler, state, calls, advance, timers, times };
}

test('a blink plays while the cat sits still and comes back on its interval', () => {
  const h = harness();
  assert.equal(h.timers.size, 3, 'blink, chatter and natural action are armed');
  h.advance(5459);
  assert.equal(h.calls.blink, 0);
  h.advance(1);
  assert.equal(h.calls.blink, 1);
  assert.equal(h.timers.size, 3, 'the blink re-arms itself');
});

test('a blink never plays while the cat is walking, dozing or occupied', () => {
  const h = harness();
  h.state.base = 'walk';
  h.advance(60_000);
  assert.equal(h.calls.blink, 0, 'a walking cat must not show the seated blink pose');
  h.state.base = 'sleep';
  h.advance(60_000);
  assert.equal(h.calls.blink, 0, 'a dozing cat must not blink');
  h.state.base = 'sit';
  h.state.transient = true;
  h.advance(60_000);
  assert.equal(h.calls.blink, 0, 'a reaction already on screen is never interrupted');
  h.state.transient = false;
  h.state.moving = true;
  h.advance(60_000);
  assert.equal(h.calls.blink, 0, 'a travelling cat does not blink');
  h.state.moving = false;
  h.advance(60_000);
  const blinks = h.times('blink');
  assert.equal(blinks[0] <= 240_000 + 2_000, true, 'blinking resumes within one retry of sitting still');
  assert.ok(blinks.length >= 10, 'and then keeps blinking');
  const gaps = blinks.slice(1).map((at, index) => at - blinks[index]);
  assert.ok(gaps.every((gap) => gap === 5460), `after a played blink the next is a full interval away, got ${gaps.join()}`);
});

test('a roaming cat never dozes, however long ago the last click was', () => {
  const h = harness();
  h.state.moving = true;
  h.advance(120_000, () => h.scheduler.tick());
  assert.equal(h.scheduler.sleepy(), false);
  // it stops for a breather between legs: the doze clock starts NOW, not at the
  // last click, so a 0.5-1.6 s pause can never turn into a nap
  h.state.moving = false;
  h.advance(25_000);
  assert.equal(h.scheduler.sleepy(), false);
  h.advance(1_500);
  assert.equal(h.scheduler.sleepy(), true, 'only a cat that stays still dozes');
  assert.equal(h.calls.wake, 0);
});

test('an untouched sitting cat dozes after 26 s, stretches awake and stays up for a while', () => {
  const h = harness();
  h.state.base = 'sleep';
  const frame = () => h.scheduler.tick();
  h.advance(26_499, frame);
  assert.equal(h.calls.wake, 0);
  h.advance(24_000, frame);           // 26.5 s: dozing; + 24 s: the stretch is due
  assert.equal(h.calls.wake, 1);
  assert.equal(h.scheduler.sleepy(), false, 'waking up restarts the doze clock');
  h.advance(30_000, frame);           // awake for another 26 s, then dozing again
  assert.equal(h.calls.wake, 1);
  h.advance(24_000, frame);           // ... and the next stretch comes 24 s later
  assert.equal(h.calls.wake, 2);
});

test('the wake-up stretch is skipped when the cat got up on its own', () => {
  const h = harness();
  const frame = () => h.scheduler.tick();
  h.advance(26_500, frame);
  assert.equal(h.scheduler.sleepy(), true);
  h.advance(10_000, frame);           // ten seconds into the doze the cursor moves
  h.state.base = 'walk';
  h.state.moving = true;
  h.advance(5_000, frame);
  h.state.moving = false;
  h.state.base = 'sit';
  h.advance(60_000, frame);
  assert.equal(h.calls.wake, 0, 'a cat that is already up must not stretch awake later');
});

test('random chatter and natural actions wait for their interval and a free cat', () => {
  const h = harness();
  h.advance(25_999);
  assert.equal(h.calls.natural, 0);
  h.advance(1);
  assert.equal(h.calls.natural, 1, 'first natural action after 26 s');
  h.advance(213_999);                 // 3-5 minutes: 4 min here
  assert.equal(h.calls.chatter, 0);
  h.advance(1);
  assert.equal(h.calls.chatter, 1);
  assert.equal(h.calls.natural, 3, 'then every 97.5 s');
});

test('an occupied cat skips a random action and tries again later', () => {
  const h = harness();
  h.state.dragging = true;
  h.advance(26_000);
  assert.equal(h.calls.natural, 0, 'a carried cat does not start stretching');
  h.state.dragging = false;
  h.state.base = 'sleep';
  h.advance(97_500);
  assert.equal(h.calls.natural, 0, 'a dozing cat does not start grooming');
  h.state.base = 'sit';
  h.advance(97_500);
  assert.equal(h.calls.natural, 1);
});

test('automated runs never arm random chatter or natural actions', () => {
  const h = harness({ testMode: true });
  assert.equal(h.scheduler.chatterScheduled, false);
  assert.equal(h.scheduler.naturalScheduled, false);
  h.advance(600_000);
  assert.equal(h.calls.chatter, 0);
  assert.equal(h.calls.natural, 0);
  assert.ok(h.calls.blink > 0, 'blinking stays real so the animator path is exercised');
});

test('a settings change re-arms only the schedules it affects', () => {
  const h = harness();
  assert.equal(h.scheduler.naturalScheduled, true);
  assert.equal(h.scheduler.chatterScheduled, true);
  h.scheduler.applySettings({ bubblesEnabled: true, randomChatter: true, naturalEnabled: false, naturalFrequency: 'low' });
  assert.equal(h.scheduler.naturalScheduled, false);
  assert.equal(h.scheduler.chatterScheduled, true);
  h.scheduler.applySettings({ bubblesEnabled: false, randomChatter: true, naturalEnabled: false, naturalFrequency: 'low' });
  assert.equal(h.scheduler.chatterScheduled, false);
  h.advance(600_000);
  assert.equal(h.calls.chatter + h.calls.natural, 0);
  h.scheduler.applySettings({ bubblesEnabled: true, randomChatter: true, naturalEnabled: true, naturalFrequency: 'high' });
  assert.equal(h.scheduler.naturalScheduled, true);
  assert.equal(h.scheduler.chatterScheduled, true);
});

test('a paused or hidden pet keeps no timers, stays awake on resume, and re-arms', () => {
  const h = harness();
  h.scheduler.setRunning(false);
  assert.equal(h.timers.size, 0, 'paused/hidden pet leaves zero timers armed');
  assert.equal(h.scheduler.chatterScheduled, false);
  assert.equal(h.scheduler.naturalScheduled, false);
  h.advance(600_000);
  assert.equal(h.calls.blink + h.calls.chatter + h.calls.natural + h.calls.wake, 0);

  // Settings edited while paused must not arm background timers early.
  h.scheduler.applySettings({ bubblesEnabled: true, randomChatter: true, naturalEnabled: true, naturalFrequency: 'high' });
  assert.equal(h.timers.size, 0, 'changing settings while stopped does not arm timers');

  h.scheduler.setRunning(true);
  assert.equal(h.scheduler.sleepy(), false, 'time spent hidden or paused must not make the cat doze immediately on resume');
  assert.equal(h.timers.size, 3, 'blink, chatter and natural timers are re-armed on resume');
  assert.equal(h.scheduler.chatterScheduled, true);
  assert.equal(h.scheduler.naturalScheduled, true);

  h.advance(2999);                    // 2-4 s after resuming: 3 s here
  assert.equal(h.calls.blink, 0);
  h.advance(1);
  assert.equal(h.calls.blink, 1);
});

test('a pending wake timer is cleared immediately when paused or hidden', () => {
  const h = harness();
  h.state.base = 'sleep';
  const frame = () => h.scheduler.tick();
  h.advance(26_500, frame);
  assert.equal(h.timers.size, 4, 'wake timer is armed alongside the three idle timers');
  h.scheduler.setRunning(false);
  assert.equal(h.timers.size, 0, 'stopping clears the wake timer immediately without waiting for another loop tick');
  h.advance(60_000);
  assert.equal(h.calls.wake, 0);
});

test('wake timer does not arm while a transient natural action is still playing', () => {
  const h = harness();
  const frame = () => h.scheduler.tick();
  h.advance(25_500, frame);
  h.state.transient = true;
  h.advance(2_000, frame);
  assert.equal(h.timers.size, 3, 'no wake timer while a transient animation is active');
  h.state.transient = false;
  h.state.base = 'sleep';
  h.advance(16, frame);
  assert.equal(h.timers.size, 4, 'wake timer arms once the cat is actually asleep');
});

test('a focus session silences the small talk and lets go afterwards', () => {
  const h = harness();
  assert.equal(h.scheduler.focusing, false);
  assert.equal(h.scheduler.chatterScheduled, true);
  assert.equal(h.scheduler.naturalScheduled, true);
  const frame = () => h.scheduler.tick();

  h.scheduler.setFocus(true);
  assert.equal(h.scheduler.focusing, true);
  assert.equal(h.scheduler.chatterScheduled, false, 'no chatter while focusing');
  assert.equal(h.scheduler.naturalScheduled, false, 'and no random actions');
  h.advance(600_000, frame);
  assert.equal(h.calls.chatter + h.calls.natural, 0);
  assert.ok(h.calls.blink > 0, 'blinking is not small talk: a focusing cat still blinks');

  // settings changed, or a stop and a resume, during the session re-arm nothing
  h.scheduler.applySettings({ bubblesEnabled: true, randomChatter: true, naturalEnabled: true, naturalFrequency: 'high' });
  assert.equal(h.scheduler.chatterScheduled, false);
  assert.equal(h.scheduler.naturalScheduled, false);
  h.scheduler.setRunning(false);
  h.scheduler.setRunning(true);
  assert.equal(h.scheduler.chatterScheduled, false);
  assert.equal(h.scheduler.naturalScheduled, false);
  h.scheduler.setFocus(true);
  assert.equal(h.scheduler.focusing, true);

  // the session over, the cat gets its small talk back
  h.scheduler.setFocus(false);
  assert.equal(h.scheduler.focusing, false);
  assert.equal(h.scheduler.chatterScheduled, true);
  assert.equal(h.scheduler.naturalScheduled, true);
  h.advance(600_000, frame);
  assert.ok(h.calls.chatter > 0, 'chatter resumes');
  assert.ok(h.calls.natural > 0, 'random actions resume');
});

test('after a companion line the small talk stays quiet for a minute', () => {
  const h = harness();                     // chatter is due at 4:00
  h.advance(200_000);                      // 3:20: a reminder line is shown
  h.scheduler.noteCompanionCue();
  h.advance(60_999);
  assert.equal(h.calls.chatter, 0, 'no small talk within a minute of the reminder');
  h.advance(1);
  assert.equal(h.calls.chatter, 1, 'the chatter that was on its way plays right after the hold');
  assert.equal(h.scheduler.chatterScheduled, true, 'and the interval starts again');

  // a cue that lands long before the chatter is due leaves the schedule alone
  const g = harness();
  g.advance(10_000);
  g.scheduler.noteCompanionCue();
  g.advance(229_999);
  assert.equal(g.calls.chatter, 0);
  g.advance(1);
  assert.equal(g.calls.chatter, 1, 'still at 4:00, well clear of the hold');

  // with the chatter off there is nothing to hold
  const off = harness();
  off.scheduler.applySettings({ bubblesEnabled: true, randomChatter: false, naturalEnabled: true, naturalFrequency: 'low' });
  off.scheduler.noteCompanionCue();
  assert.equal(off.scheduler.chatterScheduled, false);
  assert.equal(off.timers.size, 2, 'blink and natural action, and nothing else');
});
