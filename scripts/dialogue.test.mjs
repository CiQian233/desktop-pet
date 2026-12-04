import test from 'node:test';
import assert from 'node:assert/strict';

import { chooseDialogue, periodForHour } from '../dist/renderer/renderer/core/dialogue.js';

test('day periods use stable local-hour boundaries', () => {
  assert.equal(periodForHour(4), 'night');
  assert.equal(periodForHour(5), 'morning');
  assert.equal(periodForHour(10), 'morning');
  assert.equal(periodForHour(11), 'afternoon');
  assert.equal(periodForHour(17), 'afternoon');
  assert.equal(periodForHour(18), 'evening');
  assert.equal(periodForHour(22), 'evening');
  assert.equal(periodForHour(23), 'night');
});

test('dialogue substitutes the configured name and selected personality', () => {
  const line = chooseDialogue(
    { petName: '团子', personality: 'lively' },
    'startup',
    new Date(2026, 0, 1, 8),
    () => 0,
  );
  assert.equal(line.kind, 'startup');
  assert.equal(line.period, 'morning');
  assert.match(line.text, /团子/);
  assert.doesNotMatch(line.text, /\{name\}/);
});

test('time dialogue reports the period used to select its pool', () => {
  const line = chooseDialogue(
    { petName: '三花', personality: 'gentle' },
    'time',
    new Date(2026, 0, 1, 23),
    () => 0.5,
  );
  assert.equal(line.kind, 'time');
  assert.equal(line.period, 'night');
  assert.ok(line.text.length > 0);
});
