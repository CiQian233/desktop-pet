import type { PetCoat, Rect } from '../config-types';

const MASK_CELL = 4;

export interface SpriteMetrics {
  drawW: number;
  drawH: number;
  left: number;
  top: number;
}

function sameMask(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return a !== null;
  return a !== null && b !== null && a.length === b.length && a.every((cell, index) => cell === b[index]);
}

/**
 * Maintains the sprite's rasterised scratch canvas, alpha hit-test mask cache,
 * and deduplicated native window shape updates.
 */
export class MaskShapeTracker {
  private readonly maskCanvas = document.createElement('canvas');
  private readonly maskCtx = this.maskCanvas.getContext('2d', { willReadFrequently: true })!;
  private readonly maskCache = new Map<string, { data: Uint8Array; w: number; h: number }>();

  private spriteMask: Uint8Array | null = null;
  private maskW = 0;
  private maskH = 0;
  private maskKey = '';
  private shapeKey = '';
  private shapeMask: Uint8Array | null = null;

  shapeRectCount = 0;
  shapeRevision = 0;
  maskBuilds = 0;
  hasMask = false;
  maskCellLabel = '';

  get canvas(): HTMLCanvasElement {
    return this.maskCanvas;
  }

  clearScaleCache(): void {
    this.maskCache.clear();
    this.maskKey = '';
  }

  /**
   * Rasterise the current frame once per (frame, coat, facing, scale) so clicks
   * only land on the cat's silhouette. Returns true when rasterisation ran.
   */
  ensureMask(
    frameSrc: string,
    coat: PetCoat,
    sourceImg: CanvasImageSource,
    facing: 1 | -1,
    scale: number,
    spriteW: number,
    spriteH: number,
  ): boolean {
    const key = `${frameSrc}|${coat}|${facing}|${scale}`;
    if (key === this.maskKey) return false;
    const alphaKey = `${frameSrc}|${facing}|${scale}`;
    this.buildMask(sourceImg, facing > 0, alphaKey, spriteW, spriteH);
    this.maskKey = key;
    return true;
  }

  private buildMask(
    img: CanvasImageSource,
    flip: boolean,
    alphaKey: string,
    w: number,
    h: number,
  ): void {
    if (this.maskCanvas.width !== w || this.maskCanvas.height !== h) {
      this.maskCanvas.width = w;
      this.maskCanvas.height = h;
    } else {
      this.maskCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.maskCtx.clearRect(0, 0, w, h);
    }
    this.maskCtx.imageSmoothingEnabled = false;
    if (flip) {
      this.maskCtx.save();
      this.maskCtx.translate(w, 0);
      this.maskCtx.scale(-1, 1);
      this.maskCtx.drawImage(img, 0, 0, w, h);
      this.maskCtx.restore();
    } else {
      this.maskCtx.drawImage(img, 0, 0, w, h);
    }

    const cached = this.maskCache.get(alphaKey);
    if (cached) {
      this.maskW = cached.w;
      this.maskH = cached.h;
      this.spriteMask = cached.data;
      return;
    }

    this.maskW = Math.ceil(w / MASK_CELL);
    this.maskH = Math.ceil(h / MASK_CELL);
    const data = this.maskCtx.getImageData(0, 0, w, h).data;
    const next = new Uint8Array(this.maskW * this.maskH);
    for (let cy = 0; cy < this.maskH; cy++) {
      const y0 = cy * MASK_CELL;
      const y1 = Math.min(y0 + MASK_CELL, h);
      for (let cx = 0; cx < this.maskW; cx++) {
        const x0 = cx * MASK_CELL;
        const x1 = Math.min(x0 + MASK_CELL, w);
        let visible = false;
        for (let y = y0; y < y1 && !visible; y++) {
          for (let x = x0; x < x1; x++) {
            if (data[(y * w + x) * 4 + 3] > 24) {
              visible = true;
              break;
            }
          }
        }
        if (visible) next[cy * this.maskW + cx] = 1;
      }
    }
    this.maskCache.set(alphaKey, { data: next, w: this.maskW, h: this.maskH });
    this.spriteMask = next;
    this.hasMask = true;
    this.maskCellLabel = `${this.maskW}x${this.maskH}`;
    this.maskBuilds++;
  }

  hitTest(x: number, y: number, metrics: SpriteMetrics, spriteW: number, spriteH: number): boolean {
    if (
      x < metrics.left ||
      x > metrics.left + metrics.drawW ||
      y < metrics.top ||
      y > metrics.top + metrics.drawH
    ) {
      return false;
    }
    const sx = ((x - metrics.left) / metrics.drawW) * spriteW;
    const sy = ((y - metrics.top) / metrics.drawH) * spriteH;
    if (this.spriteMask) {
      const cx = Math.floor(sx / MASK_CELL);
      const cy = Math.floor(sy / MASK_CELL);
      if (cx < 0 || cy < 0 || cx >= this.maskW || cy >= this.maskH) return false;
      return this.spriteMask[cy * this.maskW + cx] === 1;
    }
    return true;
  }

  syncWindowShape(
    metrics: SpriteMetrics,
    windowRect: Rect,
    scale: number,
    spriteW: number,
    spriteH: number,
    sendShape: (rects: Rect[]) => void,
  ): void {
    if (!this.spriteMask) return;
    // Quantise deformation to 4 CSS px. The 2px safety margin covers the interval
    // so squash/breath cannot shave visible pixels between native region updates.
    const key = `${scale}|${Math.round(metrics.drawW / 4)}|${Math.round(metrics.drawH / 4)}`;
    if (key === this.shapeKey && sameMask(this.shapeMask, this.spriteMask)) return;
    this.shapeKey = key;
    this.shapeMask = this.spriteMask;

    const cellW = (metrics.drawW / spriteW) * MASK_CELL;
    const cellH = (metrics.drawH / spriteH) * MASK_CELL;
    const left = metrics.left - windowRect.x;
    const top = metrics.top - windowRect.y;
    const margin = 2;
    const rects: Rect[] = [];

    for (let cy = 0; cy < this.maskH; cy++) {
      let run = -1;
      for (let cx = 0; cx <= this.maskW; cx++) {
        const filled = cx < this.maskW && this.spriteMask[cy * this.maskW + cx] === 1;
        if (filled && run < 0) run = cx;
        if (!filled && run >= 0) {
          const x = Math.floor(left + run * cellW) - margin;
          const y = Math.floor(top + cy * cellH) - margin;
          const right = Math.ceil(left + cx * cellW) + margin;
          const bottom = Math.ceil(top + (cy + 1) * cellH) + margin;
          rects.push({ x, y, width: right - x, height: bottom - y });
          run = -1;
        }
      }
    }
    this.shapeRectCount = rects.length;
    this.shapeRevision++;
    sendShape(rects);
  }
}
