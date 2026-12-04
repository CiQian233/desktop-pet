import test from 'node:test';
import assert from 'node:assert/strict';

import { Animator } from '../dist/renderer/renderer/core/animator.js';

function makeAnim(label, frameCount, fps = 10, loop = true) {
  return {
    label,
    fps,
    loop,
    count: frameCount,
    frames: Array.from({ length: frameCount }, (_, index) => ({ img: { index }, w: 76, h: 68 })),
    isIdle: label === 'sit',
  };
}

function makeAnimator() {
  const atlas = {
    anims: new Map([
      ['sit', makeAnim('sit', 1)],
      ['blink', makeAnim('blink', 2)],
      ['pat', makeAnim('pat', 2)],
      ['carry', makeAnim('carry', 2)],
    ]),
  };
  return new Animator(atlas);
}

test('transient reaction returns control to the base animation', () => {
  const animator = makeAnimator();
  animator.playTransient('pat');
  assert.equal(animator.ch.override, 'pat');
  animator.update(0.25, false);
  assert.equal(animator.ch.override, null);
  assert.equal(animator.ch.base, 'sit');
});

test('held carry pose cannot be stolen by an idle blink', () => {
  const animator = makeAnimator();
  animator.holdOverride('carry');
  animator.playTransient('blink');
  assert.equal(animator.ch.override, 'carry');
  assert.equal(animator.ch.persistent, true);
});

test('paused animation clock does not advance', () => {
  const animator = makeAnimator();
  animator.playTransient('pat');
  const before = animator.ch.index;
  animator.update(1, true);
  assert.equal(animator.ch.index, before);
  assert.equal(animator.ch.override, 'pat');
});
