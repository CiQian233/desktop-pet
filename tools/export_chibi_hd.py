"""Export the high-density chibi into the shape the renderer / preview needs.

Frames are written per animation, plus a metadata file (frame counts, fps,
native size, anchor) that both the browser preview and the Electron renderer
consume -- one source of truth for animation timing.
"""

from __future__ import annotations

import json
import math
import shutil
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))

from pixel import Canvas
from chibi_hd import Params, chibi
from natural_frames import NATURAL_ANIMS  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "art" / "sprites" / "chibi-hd"
PREVIEW = ROOT / "preview"
PHOTO = ROOT / "Picture"

SCALE = 6

# name -> (label, fps, loop, [pose params or Canvas])
ANIMS: dict[str, tuple[str, float, bool, list[Params | Canvas]]] = {
    "sit": ("坐着待机", 2.6, True, [
        # Symmetric sine tail sway + one subtle ear twitch; breathing is scaled
        # smoothly at the canvas level by the renderer so the silhouette stays put.
        Params(tail_swing=0.00),
        Params(tail_swing=0.28),
        Params(tail_swing=0.40),
        Params(tail_swing=0.14),
        Params(tail_swing=-0.24, ear_twitch_r=0.25),
        Params(tail_swing=-0.30),
    ]),
    "blink": ("眨眼", 9.0, True, [
        Params(blink=0),
        Params(blink=1),
        Params(blink=2),
        Params(blink=2),
        Params(blink=1),
        Params(blink=0),
    ]),
    "walk": ("走路", 9.0, True, [
        # Continuous 8-phase symmetric gait cycle: alternating lifted front paws,
        # opposite hind-paw stride, subtle vertical body bob, and phase-lagged tail.
        Params(
            walk_amp=1.0,
            walk_phase=2.0 * math.pi * i / 8.0,
            tail_swing=0.85 * math.sin(2.0 * math.pi * i / 8.0 - 0.6),
            tail_lift=0.25,
            look=-0.35 + 0.20 * math.cos(2.0 * math.pi * i / 8.0),
            head_dx=-0.8 + 0.4 * math.cos(2.0 * math.pi * i / 8.0),
        )
        for i in range(8)
    ]),
    "sleep": ("打盹", 1.8, True, [
        # Cozy tucked-paw loaf sleeping with slow breathing and gentle tail tip sway.
        Params(loaf=1.0, blink=2, mood="sleepy", squash=0.0, head_dy=0.0, tail_swing=0.08, ear_flat=0.20),
        Params(loaf=1.0, blink=2, mood="sleepy", squash=0.4, head_dy=0.5, tail_swing=0.16, ear_flat=0.22),
        Params(loaf=1.0, blink=2, mood="sleepy", squash=0.8, head_dy=0.9, tail_swing=0.10, ear_flat=0.25),
        Params(loaf=1.0, blink=2, mood="sleepy", squash=0.8, head_dy=0.9, tail_swing=-0.04, ear_flat=0.25),
        Params(loaf=1.0, blink=2, mood="sleepy", squash=0.4, head_dy=0.5, tail_swing=-0.10, ear_flat=0.22),
        Params(loaf=1.0, blink=2, mood="sleepy", squash=0.0, head_dy=0.0, tail_swing=0.00, ear_flat=0.20),
    ]),
    "pat": ("被摸头", 5.5, False, [
        # Happy smiling ^ ^ eyes, gently lowered ears, rosy cheeks, wagging tail.
        Params(blink=1, squash=0.5, ear_flat=0.18, tail_swing=0.25, tail_lift=0.2),
        Params(blink=2, mood="happy", squash=1.4, head_dy=1.2, ear_flat=0.35, blush=True, mouth="smile", tail_swing=0.65, tail_lift=0.45),
        Params(blink=2, mood="happy", squash=1.6, head_dy=1.4, head_tilt=-0.35, ear_flat=0.38, blush=True, mouth="smile", tail_swing=0.95, tail_lift=0.60),
        Params(blink=2, mood="happy", squash=1.4, head_dy=1.2, head_tilt=0.35, ear_flat=0.35, blush=True, mouth="smile", tail_swing=0.40, tail_lift=0.55),
        Params(blink=2, mood="happy", squash=0.9, head_dy=0.6, ear_flat=0.22, blush=True, mouth="smile", tail_swing=0.75, tail_lift=0.35),
        Params(blink=1, squash=0.3, ear_flat=0.10, tail_swing=0.30, tail_lift=0.15),
        Params(),
    ]),
    "carry": ("被拎起后颈", 3.8, True, [
        # Smooth pendulum sway, natural S-curved hanging tail, meek ears, soft blink.
        Params(hang=1.0, dangle=1.0, blink=1, mood="sleepy", ear_flat=0.28, hang_sway=0.00),
        Params(hang=1.0, dangle=1.0, blink=0, mood="neutral", ear_flat=0.24, hang_sway=0.12, look=0.2),
        Params(hang=1.0, dangle=1.0, blink=0, mood="neutral", ear_flat=0.22, hang_sway=0.20, look=0.3),
        Params(hang=1.0, dangle=1.0, blink=0, mood="neutral", ear_flat=0.25, hang_sway=0.05, look=0.0),
        Params(hang=1.0, dangle=1.0, blink=2, mood="sleepy", ear_flat=0.32, hang_sway=-0.14),
        Params(hang=1.0, dangle=1.0, blink=0, mood="neutral", ear_flat=0.26, hang_sway=-0.07, look=-0.2),
    ]),
    "angry": ("生气", 6.0, False, [
        # Airplane ears, puffed arched back, fierce brows, hiss mouth, lashing tail.
        Params(mood="angry", ear_flat=0.55, arch=0.50, tail_puff=0.5, tail_lift=0.35, tail_swing=-0.25, head_dy=0.5),
        Params(mood="angry", ear_flat=0.88, arch=0.95, tail_puff=1.0, tail_lift=0.60, tail_swing=0.60, mouth="hiss", head_dy=1.0),
        Params(mood="angry", ear_flat=0.92, arch=1.00, tail_puff=1.0, tail_lift=0.65, tail_swing=-0.40, mouth="hiss", head_dy=1.0),
        Params(mood="angry", ear_flat=0.85, arch=0.85, tail_puff=0.9, tail_lift=0.55, tail_swing=0.50, mouth="hiss", head_dy=0.8),
        Params(mood="angry", ear_flat=0.45, arch=0.40, tail_puff=0.4, tail_lift=0.25, tail_swing=-0.18),
        Params(),
    ]),
}
ANIMS.update(NATURAL_ANIMS)


def export() -> dict:
    OUT.mkdir(parents=True, exist_ok=True)
    for stale in OUT.glob("*.png"):
        if stale.name.startswith("_"):
            continue          # keep dev/diagnostic images
        stale.unlink()

    base = chibi(Params())
    meta: dict = {
        "variant": "chibi-hd",
        "label": "三花猫 · 高密度像素",
        "native": [base.w, base.h],
        "scale": SCALE,
        "anims": {},
    }

    for key, (label, fps, loop, poses) in ANIMS.items():
        urls = []
        for i, p in enumerate(poses):
            canvas = p if isinstance(p, Canvas) else chibi(p)
            name = f"{key}_{i}.png"
            Image.fromarray(canvas.to_array(SCALE), mode="RGBA").save(OUT / name)
            Image.fromarray(canvas.to_array(1), mode="RGBA").save(OUT / f"{key}_{i}@1x.png")
            urls.append(f"frames/{key}_{i}.png")
        meta["anims"][key] = {
            "label": label, "fps": fps, "loop": loop,
            "count": len(poses), "frames": urls,
        }
        print(f"  {key:6s} {len(poses)} frames @ {fps}fps  ({label})")

    (OUT / "meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    # frame dir the preview page reads
    fdir = PREVIEW / "frames"
    if fdir.exists():
        shutil.rmtree(fdir)
    fdir.mkdir(parents=True, exist_ok=True)
    for png in OUT.glob("*.png"):
        if "@1x" in png.name or png.name == "sheet.png":
            continue
        shutil.copy2(png, fdir / png.name)
    return meta


def photos() -> list[str]:
    out = PREVIEW / "photos"
    out.mkdir(parents=True, exist_ok=True)
    names = []
    for p in sorted(PHOTO.glob("*.jpg")):
        im = Image.open(p).convert("RGB")
        im.thumbnail((520, 520), Image.LANCZOS)
        dst = out / (p.stem + ".jpg")
        im.save(dst, quality=84, optimize=True)
        names.append(dst.name)
    return names


def main() -> None:
    PREVIEW.mkdir(parents=True, exist_ok=True)
    print("exporting chibi-hd...")
    meta = export()
    photos()
    (PREVIEW / "pet.json").write_text(
        json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    total = sum(v["count"] for v in meta["anims"].values())
    print(f"done: {total} frames, native {meta['native'][0]}x{meta['native'][1]}")


if __name__ == "__main__":
    main()
