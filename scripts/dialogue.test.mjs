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

const CUES = ['focus-start', 'focus-end', 'break-end', 'next-round', 'sit-break', 'water-break'];
const PERSONALITIES = ['gentle', 'lively', 'aloof'];

/** every line a cat can say for a kind: the picker is driven through the whole pool */
function poolFor(petName, personality, kind, hour = 8) {
  const lines = new Set();
  for (let slot = 0; slot < 40; slot++) {
    lines.add(chooseDialogue({ petName, personality }, kind, new Date(2026, 0, 1, hour), () => slot / 40).text);
  }
  return [...lines];
}

test('every companion cue has more than one line, in every personality', () => {
  for (const cue of CUES) {
    for (const personality of PERSONALITIES) {
      const pool = poolFor('团子', personality, cue);
      assert.ok(pool.length >= 2, `${cue}/${personality}: only ${pool.length} line(s)`);
      for (let slot = 0; slot < 40; slot++) {
        const line = chooseDialogue({ petName: '团子', personality }, cue, new Date(2026, 0, 1, 14), () => slot / 40);
        assert.equal(line.kind, cue, 'a cue answers with its own kind, whatever the hour');
        assert.ok(pool.includes(line.text));
        assert.doesNotMatch(line.text, /\{name\}/, 'the placeholder is always replaced');
      }
    }
  }
});

test('each personality says the cues its own way, and the cat\'s name lands where the line wants it', () => {
  for (const cue of CUES) {
    const spoken = new Set(PERSONALITIES.map((personality) => poolFor('团子', personality, cue).join('|')));
    assert.equal(spoken.size, PERSONALITIES.length, `${cue}: two personalities share their lines`);
  }
  for (const cue of CUES) {
    for (const personality of PERSONALITIES) {
      for (let slot = 0; slot < 40; slot++) {
        const at = () => slot / 40;
        const forTuanzi = chooseDialogue({ petName: '团子', personality }, cue, new Date(2026, 0, 1, 8), at).text;
        const forJuju = chooseDialogue({ petName: '菊菊', personality }, cue, new Date(2026, 0, 1, 8), at).text;
        assert.equal(forTuanzi.replaceAll('团子', '菊菊'), forJuju, `${cue}/${personality}: the name is not substituted`);
      }
    }
  }
  // most cues address the cat by name at least once (a break simply ending need not)
  const namedCues = CUES.filter((cue) =>
    PERSONALITIES.some((personality) => poolFor('团子', personality, cue).some((text) => text.includes('团子'))));
  assert.ok(namedCues.length >= CUES.length - 1, `only ${namedCues.join()} use the cat's name`);
});

test('a companion cue never falls through to the small talk', () => {
  const smallTalk = new Set();
  for (const kind of ['startup', 'time', 'random']) {
    for (const personality of PERSONALITIES) {
      for (const hour of [3, 8, 14, 20]) {
        for (const text of poolFor('团子', personality, kind, hour)) smallTalk.add(text);
      }
    }
  }
  assert.ok(smallTalk.size >= 12, 'the small-talk pools were collected');
  for (const cue of CUES) {
    for (const personality of PERSONALITIES) {
      for (const text of poolFor('团子', personality, cue)) {
        assert.equal(smallTalk.has(text), false, `${cue} borrowed a small-talk line: ${text}`);
      }
    }
  }
});
