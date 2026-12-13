import test from 'node:test';
import assert from 'node:assert/strict';

import { PetController, ROAM_SPEED_PX, TUNING } from '../dist/renderer/renderer/core/controller.js';

function createPet(area = { x: 0, y: 0, width: 1000, height: 800 }) {
  const atlas = { width: 76, height: 68 };
  const anim = {
    isTransient: false,
    holdOverride() {},
    releaseOverride() {},
    setBase() {},
    playTransient() {},
  };
  return new PetController(atlas, anim, area, 3, 'rest');
}

function throwAcrossArea(direction) {
  const area = { x: 0, y: 0, width: 1000, height: 800 };
  const pet = createPet(area);
  pet.restore(500, 400, 1);
  pet.startDrag();
  // The controller measures throw velocity from recent drag samples. Seed the
  // same internal value directly so this regression is deterministic and does
  // not depend on wall-clock timing between synthetic pointer moves.
  pet.dragVx = direction * 900;
  pet.dragSampleAt = performance.now();
  pet.dragTo(500 + direction * 40, 400);
  pet.endDrag();

  let minLeft = Infinity;
  let maxRight = -Infinity;
  for (let i = 0; i < 120; i++) {
    pet.update(1 / 60, {
      dragging: false,
      pointer: { x: 0, y: 0 },
      roamSpeed: 'normal',
    });
    minLeft = Math.min(minLeft, pet.x - pet.spriteW / 2);
    maxRight = Math.max(maxRight, pet.x + pet.spriteW / 2);
  }
  return { area, minLeft, maxRight };
}

test('thrown pet stays fully inside both horizontal work-area edges', () => {
  for (const direction of [1, -1]) {
    const { area, minLeft, maxRight } = throwAcrossArea(direction);
    assert.ok(minLeft >= area.x, `left edge crossed for direction ${direction}: ${minLeft}`);
    assert.ok(maxRight <= area.x + area.width, `right edge crossed for direction ${direction}: ${maxRight}`);
  }
});

test('travel waits for a reaction or natural action to finish', () => {
  // A seated "pat" or a stretch used to slide across the screen: the position
  // kept advancing while the animation played. The controller now holds.
  // Pin the wander destination so "it moved" cannot depend on a lucky target.
  const random = Math.random;
  Math.random = () => 0.9;
  try {
    for (const mode of ['roam', 'follow']) {
      const pet = createPet();
      pet.mode = mode;
      pet.restore(500, 780, 1);
      const step = (animBusy) => pet.update(1 / 60, {
        dragging: false,
        pointer: { x: 900, y: 300 },
        roamSpeed: 'normal',
        animBusy,
      });

      step(true);
      assert.equal(pet.isMoving, false, `${mode}: the cat must not set off under another pose`);
      assert.deepEqual({ x: pet.x, y: pet.y }, { x: 500, y: 780 });

      step(false);
      step(false);
      assert.equal(pet.isMoving, true, `${mode}: it sets off once the animation is done`);
      assert.notDeepEqual({ x: pet.x, y: pet.y }, { x: 500, y: 780 });

      const before = { x: pet.x, y: pet.y };
      for (let i = 0; i < 30; i++) step(true);
      assert.deepEqual({ x: pet.x, y: pet.y }, before, `${mode}: a leg under way pauses for the animation`);

      step(false);
      assert.notDeepEqual({ x: pet.x, y: pet.y }, before, `${mode}: and continues afterwards`);
    }
  } finally {
    Math.random = random;
  }
});

test('gravity is never held: a falling cat lands even while an animation plays', () => {
  const pet = createPet();
  pet.restore(500, 400, 1);
  assert.equal(pet.onGround, false);
  for (let i = 0; i < 60; i++) {
    pet.update(1 / 60, { dragging: false, pointer: { x: 0, y: 0 }, roamSpeed: 'normal', animBusy: true });
  }
  assert.equal(pet.y, 800);
  assert.equal(pet.onGround, true);
});

test('roam velocity vector matches the configured walk speed on diagonal legs', () => {
  const random = Math.random;
  Math.random = () => 0.1;
  try {
    const pet = createPet();
    pet.mode = 'roam';
    pet.restore(700, 780, 1);
    pet.update(1 / 60, { dragging: false, pointer: { x: 0, y: 0 }, roamSpeed: 'normal' });
    const speed = Math.hypot(pet.vx, pet.vy);
    assert.ok(
      Math.abs(speed - ROAM_SPEED_PX.normal) < 0.01,
      `expected velocity magnitude ${ROAM_SPEED_PX.normal}, got ${speed} (vx=${pet.vx}, vy=${pet.vy})`,
    );
  } finally {
    Math.random = random;
  }
});

test('settle() stops travel at once, holds through a focus session and gives a breather after it', () => {
  const random = Math.random;
  Math.random = () => 0.9;
  try {
    for (const mode of ['roam', 'follow']) {
      const pet = createPet();
      pet.mode = mode;
      pet.restore(500, 800, 1);            // on the ground, so gravity adds nothing
      const step = (animBusy) => pet.update(1 / 60, {
        dragging: false,
        pointer: { x: 900, y: 300 },
        roamSpeed: 'normal',
        animBusy,
      });
      step(false);
      step(false);
      assert.equal(pet.isMoving, true, `${mode}: on its way`);

      pet.settle();
      assert.equal(pet.isMoving, false, `${mode}: not travelling the moment the session starts`);
      assert.ok(pet.roamRestLeft > 0 && pet.roamRestLeft <= TUNING.roamRestMaxMs / 1000, `${mode}: a short breather, not a long one`);
      const where = { x: pet.x, y: pet.y };
      for (let i = 0; i < 600; i++) step(true);   // ten seconds of focus
      assert.deepEqual({ x: pet.x, y: pet.y }, where, `${mode}: the cat stays exactly where it settled`);
      assert.equal(pet.isMoving, false);

      // ... but not for good: once the session is over it sets off again
      let moved = false;
      for (let i = 0; i < 300 && !moved; i++) {
        step(false);
        moved = Math.hypot(pet.x - where.x, pet.y - where.y) > 1;
      }
      assert.equal(moved, true, `${mode}: travels again when the session ends`);
    }
    // a resting cat has nothing to settle, and settling does not pick it up
    const rest = createPet();
    rest.restore(500, 800, 1);
    rest.settle();
    assert.equal(rest.isMoving, false);
    assert.deepEqual({ x: rest.x, y: rest.y }, { x: 500, y: 800 });
  } finally {
    Math.random = random;
  }
});
