import test from 'node:test';
import assert from 'node:assert/strict';

import { PetController } from '../dist/renderer/renderer/core/controller.js';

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
      pointerIdleMs: 0,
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
