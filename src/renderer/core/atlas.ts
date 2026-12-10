import type { AnimMeta, PetMeta } from './types';

export interface Frame {
  img: HTMLImageElement;
}

export interface LoadedAnim extends Omit<AnimMeta, 'frames'> {
  /** decoded frames, replacing the meta's relative URLs */
  frames: Frame[];
}

/**
 * Loads every frame up-front and exposes per-animation frame sequences.
 *
 * All frames share the sprite's native size, so the atlas reports one size for
 * everything -- which is what the hit box and the physics ground contact need.
 */
export class SpriteAtlas {
  readonly anims = new Map<string, LoadedAnim>();
  width = 0;
  height = 0;

  static async load(metaUrl: string): Promise<SpriteAtlas> {
    const res = await fetch(metaUrl);
    if (!res.ok) throw new Error(`无法读取 ${metaUrl} (HTTP ${res.status})`);
    const meta = (await res.json()) as PetMeta;
    const atlas = new SpriteAtlas();
    atlas.width = meta.native[0];
    atlas.height = meta.native[1];

    const base = metaUrl.replace(/[^/]*$/, '');
    const loaded = await Promise.all(
      Object.entries(meta.anims).map(async ([key, anim]) => {
        const frames = await Promise.all(anim.frames.map((rel) => loadFrame(base + rel)));
        return [key, { ...anim, frames }] as const;
      }),
    );
    for (const [key, anim] of loaded) {
      atlas.anims.set(key, anim);
    }
    return atlas;
  }
}

function loadFrame(src: string): Promise<Frame> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ img });
    img.onerror = () => reject(new Error(`帧加载失败: ${src}`));
    img.src = src;
  });
}
