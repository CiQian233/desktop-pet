import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import {
  CALICO_PALETTE,
  COAT_INFO,
  COATS,
  SHADE_ORDER,
  STRUCTURAL_KEYS,
  buildColorLut,
  coatPalette,
  isPetCoat,
  luminance,
  packRgb,
  remapRgba,
} from '../dist/renderer/renderer/core/coats.js';

/**
 * An 8-bit RGBA PNG decoded here, filter by filter, with nothing but zlib from
 * Node: independent of the decoder Chromium uses, so "the lookup knows every
 * colour of the artwork" is checked against the bytes in the file.
 */
function decodePng(file) {
  const png = readFileSync(file);
  assert.equal(png.toString('latin1', 1, 4), 'PNG', `${file} is a PNG`);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(png[24], 8, `${file}: bit depth`);
  assert.equal(png[25], 6, `${file}: must be RGBA`);
  assert.equal(png[28], 0, `${file}: must not be interlaced`);
  const idat = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
      idat.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  assert.equal(raw.length, (stride + 1) * height, `${file}: pixel data size`);
  const out = Buffer.alloc(stride * height);
  let above = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? line[i - 4] : 0;
      const up = above[i];
      const corner = i >= 4 ? above[i - 4] : 0;
      if (filter === 1) line[i] += left;
      else if (filter === 2) line[i] += up;
      else if (filter === 3) line[i] += (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - corner;
        const toLeft = Math.abs(estimate - left);
        const toUp = Math.abs(estimate - up);
        const toCorner = Math.abs(estimate - corner);
        line[i] += toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
      } else {
        assert.equal(filter, 0, `${file}: unsupported PNG filter ${filter}`);
      }
    }
    line.copy(out, y * stride);
    above = line;
  }
  return { width, height, data: out };
}

const SPRITES = fileURLToPath(new URL('../dist/renderer/renderer/sprites/', import.meta.url));
const META = JSON.parse(readFileSync(`${SPRITES}pet.json`, 'utf8'));
const FRAME_FILES = readdirSync(`${SPRITES}frames`).filter((name) => name.endsWith('.png')).sort();

const pack = (r, g, b) => packRgb(r, g, b);
const packed = (rgb) => pack(rgb[0], rgb[1], rgb[2]);
/** the decoder, run once per frame: [name, RGBA bytes] */
const frames = FRAME_FILES.map((name) => [name, decodePng(`${SPRITES}frames/${name}`).data]);

test('the shipped art is 14 animations of 126 frames on the native grid', () => {
  assert.equal(FRAME_FILES.length, 126);
  assert.deepEqual(META.native, [76, 68]);
  assert.equal(Object.keys(META.anims).length, 14);
  const listed = new Set();
  for (const anim of Object.values(META.anims)) {
    for (const frame of anim.frames) listed.add(frame.replace(/^frames\//, ''));
  }
  assert.equal(listed.size, 126);
  assert.deepEqual([...listed].sort(), FRAME_FILES, 'every listed frame ships, and nothing else does');
});

test('the calico palette is tools/palette.py, key for key', () => {
  const python = readFileSync(new URL('../tools/palette.py', import.meta.url), 'utf8');
  const source = new Map();
  for (const match of python.matchAll(/"([A-Za-z0-9]+)":\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g)) {
    source.set(match[1], [Number(match[2]), Number(match[3]), Number(match[4])]);
  }
  assert.equal(source.size, 22);
  assert.deepEqual(Object.keys(CALICO_PALETTE).sort(), [...source.keys()].sort());
  for (const [key, rgb] of source) assert.deepEqual(CALICO_PALETTE[key], rgb, key);
  // i and k2 are one colour, so 22 keys are 21 colours
  assert.equal(new Set(Object.values(CALICO_PALETTE).map(packed)).size, 21);
});

test('every frame is drawn only with the palette, with hard edges and a binary alpha', () => {
  const known = new Set(Object.values(CALICO_PALETTE).map(packed));
  const used = new Set();
  let opaque = 0;
  for (const [name, data] of frames) {
    assert.equal(data.length, 76 * 68 * 4, name);
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3];
      assert.ok(alpha === 0 || alpha === 255, `${name}: soft alpha ${alpha} at pixel ${i / 4}`);
      if (alpha === 0) continue;
      opaque++;
      const colour = pack(data[i], data[i + 1], data[i + 2]);
      assert.ok(known.has(colour), `${name}: colour ${colour} is not in the palette`);
      used.add(colour);
    }
  }
  assert.ok(opaque > 126 * 500, 'the frames are not empty');
  // the amber iris keys are the eyes; the yellow-green pair is kept for older maps
  assert.equal(used.size, 19);
  assert.equal(used.has(packed(CALICO_PALETTE.E)), false);
  assert.equal(used.has(packed(CALICO_PALETTE.D)), false);
  assert.equal(used.has(packed(CALICO_PALETTE.A)), true);
});

test('a coat is a table over the 22 colours and nothing else', () => {
  assert.deepEqual([...COATS], ['calico', 'ginger', 'tuxedo', 'blue', 'siamese', 'black']);
  assert.equal(isPetCoat('calico'), true);
  assert.equal(isPetCoat('pink'), false);
  assert.equal(isPetCoat('CALICO'), false);
  for (const bad of ['', 3, null, undefined, {}]) assert.equal(isPetCoat(bad), false);

  const structural = new Set(STRUCTURAL_KEYS.map((key) => packed(CALICO_PALETTE[key])));
  const outline = packed(CALICO_PALETTE.L);
  assert.equal(buildColorLut('calico').size, 0, 'the default cat is never recoloured');

  for (const coat of COATS) {
    const label = `${coat}:`;
    const palette = coatPalette(coat);
    const values = Object.keys(CALICO_PALETTE).map((key) => packed(palette[key]));
    assert.equal(new Set(values).size, 21, `${label} two keys share a colour beyond i/k2`);
    assert.equal(values.filter((colour) => colour === outline).length, 1, `${label} nothing may wear the outline colour`);
    for (const key of STRUCTURAL_KEYS) {
      assert.deepEqual(palette[key], CALICO_PALETTE[key], `${label} ${key} must stay`);
    }
    // outline, pupil, eye highlight, whisker and shadow are never a source of a change
    for (const from of buildColorLut(coat).keys()) {
      assert.equal(structural.has(from), false, `${label} the lookup would repaint line work`);
    }
    // ... and every change lands on a colour of the coat
    for (const to of buildColorLut(coat).values()) {
      assert.equal(values.includes(to), true, `${label} the lookup paints a foreign colour`);
    }
    // every fur family still steps from light to dark
    for (const family of SHADE_ORDER) {
      for (let i = 1; i < family.length; i++) {
        assert.ok(luminance(palette[family[i - 1]]) > luminance(palette[family[i]]),
          `${label} ${family[i - 1]} must be lighter than ${family[i]}`);
      }
    }
    // the outline stays the darkest thing that is fur, so it still reads as an outline
    for (const key of Object.keys(CALICO_PALETTE)) {
      if (STRUCTURAL_KEYS.includes(key)) continue;
      assert.ok(luminance(palette[key]) > luminance(CALICO_PALETTE.L), `${label} ${key} is darker than the outline`);
    }
    // the swatches the settings card shows are colours of the coat itself
    assert.equal(COAT_INFO[coat].swatches.length, 3);
    assert.equal(new Set(COAT_INFO[coat].swatches.map(packed)).size, 3);
    for (const rgb of COAT_INFO[coat].swatches) {
      assert.equal(values.includes(packed(rgb)), true, `${label} swatch ${rgb} is not a colour of this coat`);
    }
    assert.ok(COAT_INFO[coat].label.length > 0 && COAT_INFO[coat].blurb.length > 0);
  }
  // six coats, six looks: no two share their white or their eyes
  for (let i = 0; i < COATS.length; i++) {
    for (let j = i + 1; j < COATS.length; j++) {
      const a = coatPalette(COATS[i]);
      const b = coatPalette(COATS[j]);
      assert.notDeepEqual([a.W, a.K, a.A], [b.W, b.K, b.A], `${COATS[i]} and ${COATS[j]} look alike`);
    }
  }
});

test('recolouring repaints fur pixels and touches nothing else, in all 126 frames', () => {
  const changedTotals = new Map(COATS.map((coat) => [coat, 0]));
  let recolouredFrames = 0;
  for (const [name, data] of frames) {
    for (const coat of COATS) {
      const lut = buildColorLut(coat);
      const copy = Buffer.from(data);
      const changed = remapRgba(copy, lut);
      let expected = 0;
      let alphaChanged = 0;
      let untouchedChanged = 0;
      let landedWrong = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (copy[i + 3] !== data[i + 3]) alphaChanged++;
        if (data[i + 3] === 0) {
          if (copy.readUInt32BE(i) !== data.readUInt32BE(i)) untouchedChanged++;
          continue;
        }
        const to = lut.get(pack(data[i], data[i + 1], data[i + 2]));
        if (to === undefined) {
          if (copy.readUInt32BE(i) !== data.readUInt32BE(i)) untouchedChanged++;
        } else {
          expected++;
          if (pack(copy[i], copy[i + 1], copy[i + 2]) !== to) landedWrong++;
        }
      }
      const where = `${name} as ${coat}`;
      assert.equal(alphaChanged, 0, `${where}: alpha was written (the click mask would change)`);
      assert.equal(untouchedChanged, 0, `${where}: a pixel the lookup does not name was written`);
      assert.equal(landedWrong, 0, `${where}: a pixel did not get its coat colour`);
      assert.equal(changed, expected, `${where}: changed count`);
      changedTotals.set(coat, changedTotals.get(coat) + changed);
      if (coat === 'calico') {
        assert.equal(changed, 0, `${where}: the default cat must not be touched`);
        assert.deepEqual(copy, data, `${where}: the default cat must be byte for byte its PNG`);
      } else if (changed > 0) {
        recolouredFrames++;
      }
    }
  }
  // 126 frames x 5 derived coats: every one of them has fur to repaint
  assert.equal(recolouredFrames, 126 * (COATS.length - 1));
  for (const coat of COATS) {
    if (coat !== 'calico') assert.ok(changedTotals.get(coat) > 126 * 500, `${coat} recoloured too little`);
  }
});

test('the lookup leaves unknown colours and transparent pixels alone', () => {
  const lut = buildColorLut('ginger');
  const white = CALICO_PALETTE.W;
  const ginger = coatPalette('ginger').W;
  const data = Uint8Array.from([
    white[0], white[1], white[2], 255,   // palette colour: repainted
    255, 0, 0, 255,                      // not a palette colour: kept
    white[0], white[1], white[2], 0,     // transparent: not even looked at
    0, 0, 0, 0,
  ]);
  const changed = remapRgba(data, lut);
  assert.equal(changed, 1);
  assert.deepEqual([...data], [ginger[0], ginger[1], ginger[2], 255, 255, 0, 0, 255, white[0], white[1], white[2], 0, 0, 0, 0, 0]);
  assert.equal(remapRgba(new Uint8Array(0), lut), 0);
});
