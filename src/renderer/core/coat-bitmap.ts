import type { PetCoat } from '../config-types';
import { buildColorLut, remapRgba } from './coats';

/**
 * Canvas side of the coats: turns a decoded frame into its recoloured twin.
 *
 * Everything here is exact by construction. The frames are 8-bit RGBA PNGs
 * whose opaque pixels are palette colours and whose alpha is 0 or 255; the
 * lookup replaces whole pixels and writes no alpha, and every canvas is only
 * ever scaled by whole factors with smoothing off. So a coat is the calico with
 * some pixels repainted and nothing else: no blended edge, no half-transparent
 * speck, the same silhouette for the hit mask.
 */

/**
 * `source` with the coat's palette.
 *
 * The calico artwork is the reference itself and is handed back untouched, so
 * the default cat never passes through a second canvas at all.
 */
export function recolor(source: CanvasImageSource, coat: PetCoat, width: number, height: number): CanvasImageSource {
  if (coat === 'calico') return source;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return source;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(source, 0, 0);
  const image = ctx.getImageData(0, 0, width, height);
  remapRgba(image.data, buildColorLut(coat));
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/**
 * Recoloured frames, built the first time each (frame, coat) is asked for and
 * reused for every later pass of the animation. Grouped by coat so switching
 * coats can discard prior derived caches while WeakMap entries stay GC-safe.
 */
export class CoatFrames {
  private readonly cache = new Map<PetCoat, WeakMap<HTMLImageElement, HTMLCanvasElement>>();
  /** how many recoloured frames have been built so far (diagnostics) */
  built = 0;

  constructor(
    private readonly width: number,
    private readonly height: number,
  ) {}

  /** what to draw for `source` under `coat`: the image itself, or its recoloured copy */
  for(source: HTMLImageElement, coat: PetCoat): CanvasImageSource {
    if (coat === 'calico') return source;
    let byImage = this.cache.get(coat);
    if (!byImage) {
      byImage = new WeakMap();
      this.cache.set(coat, byImage);
    }
    let canvas = byImage.get(source);
    if (!canvas) {
      canvas = recolor(source, coat, this.width, this.height) as HTMLCanvasElement;
      byImage.set(source, canvas);
      this.built++;
    }
    return canvas;
  }

  /** Drop cached canvases for every coat other than `activeCoat` (`calico` drops all). */
  keepOnly(activeCoat: PetCoat): void {
    for (const coat of [...this.cache.keys()]) {
      if (coat !== activeCoat) this.cache.delete(coat);
    }
  }
}

/**
 * A recoloured frame as a PNG data URL, for the <img> elements of the settings
 * page. Callers hand the calico's own URL through instead.
 */
export function recoloredDataUrl(source: HTMLImageElement, coat: PetCoat, width: number, height: number): string {
  return (recolor(source, coat, width, height) as HTMLCanvasElement).toDataURL('image/png');
}
