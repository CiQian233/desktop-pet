import type { PetCoat } from '../config-types';

/**
 * Cat coats: the same 76x68 frames with their colours remapped.
 *
 * The source artwork only ever uses the 22 colours of tools/palette.py, so a
 * coat is nothing more than "source colour -> replacement colour" for those
 * keys, applied pixel by pixel. No second set of PNGs is shipped: the calico
 * frames are the single source, and every other coat is derived from them at
 * runtime, which keeps the outline, the shading steps and every feature in
 * exactly the place the artist put it.
 *
 * Pure data and arithmetic on purpose (no DOM), so the rules are unit-tested
 * in Node against the real frames; coat-bitmap.ts owns the canvas work.
 */

/**
 * One colour of tools/palette.py. `k2` is an alias the Python palette keeps for
 * older maps and has the same RGB as `i`, so no lookup can tell the two apart.
 */
export type PaletteKey =
  | 'W' | 'w' | 'w2' | 'w3'
  | 'O' | 'o' | 'o2'
  | 'K' | 'k' | 'i' | 'k2'
  | 'E' | 'D' | 'A' | 'a' | 'a2'
  | 'P' | 'p' | 'H' | 'L' | 'S' | 'X';

export type Rgb = readonly [number, number, number];

/** the calico's 22 colours, byte for byte as tools/palette.py defines them */
export const CALICO_PALETTE: Readonly<Record<PaletteKey, Rgb>> = {
  // white fur: chest, muzzle, paws, blaze
  W: [243, 239, 232],
  w: [223, 218, 209],
  w2: [200, 193, 182],
  w3: [170, 161, 150],
  // orange / ginger patches: forehead, ears, back
  O: [191, 131, 66],
  o: [158, 100, 48],
  o2: [118, 71, 34],
  // ink-black patches; `i` is also the pupil
  K: [58, 49, 40],
  k: [38, 32, 26],
  i: [24, 20, 17],
  k2: [24, 20, 17],
  // iris (E and D are unused by the current frames, A/a/a2 are the visible amber)
  E: [152, 168, 92],
  D: [96, 110, 58],
  A: [216, 158, 66],
  a: [178, 118, 44],
  a2: [128, 80, 32],
  // face
  P: [214, 146, 142],
  p: [219, 160, 152],
  H: [250, 250, 244],
  // line work
  L: [30, 25, 21],
  S: [110, 96, 84],
  X: [214, 206, 194],
};

/**
 * Colours no coat may change. The outline is what keeps a silhouette crisp
 * against any wallpaper; the pupil, eye highlight, whisker and ground shadow
 * are line work and facial features rather than fur; the pink nose, inner ear
 * and blush stay the same on every cat.
 */
export const STRUCTURAL_KEYS: readonly PaletteKey[] = ['L', 'i', 'k2', 'H', 'X', 'S', 'P', 'p'];

/** fur keys from the lightest to the darkest step, per patch family */
const WHITE_STEPS: readonly PaletteKey[] = ['W', 'w', 'w2', 'w3'];
const GINGER_STEPS: readonly PaletteKey[] = ['O', 'o', 'o2'];
const BLACK_STEPS: readonly PaletteKey[] = ['K', 'k'];
const IRIS_STEPS: readonly PaletteKey[] = ['A', 'a', 'a2'];

export interface CoatInfo {
  label: string;
  blurb: string;
  /** the three colours the selection card shows as swatches */
  swatches: readonly Rgb[];
  /** palette keys that differ from the calico; everything else is kept */
  remap: Readonly<Partial<Record<PaletteKey, Rgb>>>;
}

/** every coat, in the order the menus and the settings page list them */
export const COATS: readonly PetCoat[] = ['calico', 'ginger', 'tuxedo', 'blue', 'siamese', 'black'];

export const COAT_INFO: Readonly<Record<PetCoat, CoatInfo>> = {
  calico: {
    label: '三花',
    blurb: '原始画稿 · 白底橘黑斑',
    swatches: [[243, 239, 232], [191, 131, 66], [38, 32, 26]],
    remap: {},
  },
  ginger: {
    label: '橘猫',
    blurb: '暖橘奶油配虎斑浅金',
    swatches: [[250, 240, 222], [228, 156, 74], [150, 90, 38]],
    remap: {
      W: [250, 240, 222], w: [240, 224, 196], w2: [222, 200, 164], w3: [192, 166, 128],
      O: [228, 156, 74], o: [200, 132, 56], o2: [158, 98, 40],
      K: [186, 116, 52], k: [150, 90, 38],
      A: [250, 190, 78], a: [228, 156, 48], a2: [184, 114, 32],
      E: [240, 172, 62], D: [206, 136, 40],
    },
  },
  tuxedo: {
    label: '奶牛',
    blurb: '墨黑披风配雪白胸爪',
    swatches: [[243, 239, 232], [66, 58, 50], [222, 196, 84]],
    remap: {
      O: [76, 68, 60], o: [50, 44, 38], o2: [34, 30, 26],
      K: [66, 58, 50], k: [40, 35, 30],
      A: [222, 196, 84], a: [194, 166, 60], a2: [150, 124, 42],
      E: [214, 204, 96], D: [146, 142, 60],
    },
  },
  blue: {
    label: '蓝猫',
    blurb: '蓝灰四阶毛色配铜眼',
    swatches: [[182, 190, 206], [108, 118, 144], [246, 180, 86]],
    remap: {
      W: [182, 190, 206], w: [158, 168, 188], w2: [132, 142, 164], w3: [102, 112, 136],
      O: [150, 160, 182], o: [124, 134, 158], o2: [96, 106, 132],
      K: [108, 118, 144], k: [82, 92, 118],
      A: [246, 180, 86], a: [220, 144, 54], a2: [172, 104, 38],
      E: [232, 162, 70], D: [188, 118, 44],
    },
  },
  siamese: {
    label: '暹罗',
    blurb: '奶油躯干配深棕重点色',
    swatches: [[250, 242, 226], [104, 72, 54], [146, 206, 238]],
    remap: {
      W: [250, 242, 226], w: [240, 228, 204], w2: [222, 206, 176], w3: [194, 176, 144],
      O: [134, 96, 74], o: [104, 72, 54], o2: [76, 52, 38],
      K: [118, 84, 64], k: [92, 62, 46],
      A: [182, 230, 250], a: [146, 206, 238], a2: [106, 172, 214],
      E: [166, 218, 244], D: [120, 180, 222],
    },
  },
  black: {
    label: '黑猫',
    blurb: '墨黑丝绒配金黄大眼',
    swatches: [[72, 68, 78], [40, 37, 45], [255, 216, 96]],
    remap: {
      W: [72, 68, 78], w: [59, 55, 65], w2: [47, 44, 53], w3: [37, 35, 43],
      O: [66, 62, 71], o: [53, 49, 58], o2: [42, 39, 47],
      K: [61, 57, 67], k: [40, 37, 45],
      A: [255, 216, 96], a: [242, 182, 54], a2: [198, 132, 32],
      E: [250, 206, 84], D: [214, 160, 44],
    },
  },
};

export function isPetCoat(value: unknown): value is PetCoat {
  return typeof value === 'string' && (COATS as readonly string[]).includes(value);
}

const palettes = new Map<PetCoat, Readonly<Record<PaletteKey, Rgb>>>();

/** the 22 colours a coat is drawn with: the calico's, with the coat's keys replaced */
export function coatPalette(coat: PetCoat): Readonly<Record<PaletteKey, Rgb>> {
  let palette = palettes.get(coat);
  if (!palette) {
    palette = { ...CALICO_PALETTE, ...COAT_INFO[coat].remap } as Record<PaletteKey, Rgb>;
    palettes.set(coat, palette);
  }
  return palette;
}

/** (r, g, b) as one 24-bit number: the key every lookup works with */
export function packRgb(r: number, g: number, b: number): number {
  return ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
}

const luts = new Map<PetCoat, ReadonlyMap<number, number>>();

/**
 * Source colour -> replacement colour for one coat.
 *
 * Empty for the calico: it is the reference every other coat is derived from
 * and is drawn from its own PNGs without a single pixel being touched.
 */
export function buildColorLut(coat: PetCoat): ReadonlyMap<number, number> {
  let lut = luts.get(coat);
  if (!lut) {
    const table = new Map<number, number>();
    const palette = coatPalette(coat);
    for (const key of Object.keys(CALICO_PALETTE) as PaletteKey[]) {
      const from = CALICO_PALETTE[key];
      const to = palette[key];
      if (from[0] !== to[0] || from[1] !== to[1] || from[2] !== to[2]) {
        table.set(packRgb(from[0], from[1], from[2]), packRgb(to[0], to[1], to[2]));
      }
    }
    lut = table;
    luts.set(coat, lut);
  }
  return lut;
}

/**
 * Apply a lookup table to raw RGBA pixels, in place.
 *
 * A fully transparent pixel is left byte for byte alone (its colour is
 * meaningless and Chromium zeroes it anyway), a colour the table does not know
 * is kept, and alpha is never written. That is what keeps the click-through
 * mask, the outline and every edge identical across coats. Returns how many
 * pixels were recoloured.
 */
export function remapRgba(data: Uint8ClampedArray | Uint8Array, lut: ReadonlyMap<number, number>): number {
  let changed = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const to = lut.get(packRgb(data[i], data[i + 1], data[i + 2]));
    if (to === undefined) continue;
    data[i] = (to >> 16) & 255;
    data[i + 1] = (to >> 8) & 255;
    data[i + 2] = to & 255;
    changed++;
  }
  return changed;
}

/** relative luminance, for checking that a coat keeps its light-to-dark steps */
export function luminance(rgb: Rgb): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

/** each fur family's keys in the order a coat must keep getting darker */
export const SHADE_ORDER: ReadonlyArray<readonly PaletteKey[]> = [WHITE_STEPS, GINGER_STEPS, BLACK_STEPS, IRIS_STEPS];
