import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../dist/main/bubble-timing.js';

const { bubbleDurationMs } = core;

test('bubbleDurationMs scales with text length, clamps to 3.5-7s, and extends companion cues', () => {
  assert.equal(bubbleDurationMs('喵', 'random'), 3500);
  assert.equal(bubbleDurationMs('a'.repeat(120), 'random'), 7000);
  assert.equal(bubbleDurationMs('a'.repeat(120), 'focus-end'), 7000);

  const sample = '喝口水歇一歇吧';
  const normal = bubbleDurationMs(sample, 'random');
  const companion = bubbleDurationMs(sample, 'water-break');
  assert.equal(normal, 3500);
  assert.ok(companion > normal, `expected companion duration (${companion}) > normal (${normal})`);

  const midText = '专注时间快结束啦，等会儿记得起来伸伸懒腰走两步哦';
  assert.equal(bubbleDurationMs(midText, 'time'), 2600 + midText.length * 90);
  assert.equal(bubbleDurationMs(midText, 'sit-break'), 2600 + midText.length * 90 + 1200);
});
