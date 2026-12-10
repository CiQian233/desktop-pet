"""Structured high-density chibi calico cat sprite engine.

Preserves the exact 76x68 native raster (72x68 stage + 2px horizontal pad),
22-colour calico palette, iconic head/body proportions, and single continuous
exterior-only outline (`unify_outer_outline`), while rendering all poses from
vector-space masks instead of raster rotation/stretching:
  * curved closed eyes (calm downward arc and happy smiling ^ ^)
  * airplane ears and independent ear twitches
  * symmetric continuous walk gait with hind paw and body bob
  * tucked-paw loaf lie-down and cozy curled sleep (never squashed head)
  * true cat-bow stretch (low chest, outstretched paws, high rump and tail)
  * grounded belly-up roll with four curled paws and pink paw pads
  * raised-paw greet wave, face-wash groom, and floor claw-raking scratch
  * smooth S-curved dangling tail for scruff carry
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from PIL import Image

from palette import EMPTY, PALETTE
from pixel import Canvas, shift


# --------------------------------------------------------------------------
# shared pixel-mask primitives (float-space for crisp 72x68 rasterisation)
# --------------------------------------------------------------------------

def _ellipse_mask(w: int, h: int, cx: float, cy: float, rx: float, ry: float,
                  sx: float = 1.0, sy: float = 1.0) -> np.ndarray:
    """Float-space ellipse mask; optional sx/sy preserve backwards compatibility."""
    X, Y = np.meshgrid(np.arange(w) + 0.5 - cx, np.arange(h) + 0.5 - cy)
    if sy != 1.0 and sy:
        Y = Y / sy
    if sx != 1.0 and sx:
        X = X / sx
    return (X / max(rx, 0.25)) ** 2 + (Y / max(ry, 0.25)) ** 2 <= 1.0


def _rot_ellipse_mask(w: int, h: int, cx: float, cy: float, rx: float, ry: float, deg: float) -> np.ndarray:
    rad = math.radians(deg)
    ca, sa = math.cos(rad), math.sin(rad)
    X, Y = np.meshgrid(np.arange(w) + 0.5 - cx, np.arange(h) + 0.5 - cy)
    xr = X * ca + Y * sa
    yr = -X * sa + Y * ca
    return (xr / max(rx, 0.25)) ** 2 + (yr / max(ry, 0.25)) ** 2 <= 1.0


def blob_mask(w: int, h: int, parts) -> np.ndarray:
    m = np.zeros((h, w), dtype=bool)
    for part in parts:
        if len(part) == 4:
            cx, cy, rx, ry = part
            m |= _ellipse_mask(w, h, cx, cy, rx, ry)
        else:
            cx, cy, rx, ry, deg = part
            m |= _rot_ellipse_mask(w, h, cx, cy, rx, ry, deg)
    return m


def taper_mask(w: int, h: int, pts, widths) -> np.ndarray:
    """Thick polyline with per-point radius -- used for tails, limbs and tongues."""
    m = np.zeros((h, w), dtype=bool)
    for i in range(len(pts) - 1):
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        r0, r1 = widths[i], widths[i + 1]
        steps = int(max(abs(x1 - x0), abs(y1 - y0)) * 3) + 2
        for s in range(steps + 1):
            t = s / steps
            cx = x0 + (x1 - x0) * t
            cy = y0 + (y1 - y0) * t
            r = r0 + (r1 - r0) * t
            m |= _ellipse_mask(w, h, cx, cy, r, r)
    return m


def _erode(m: np.ndarray) -> np.ndarray:
    """One-pixel erosion that does NOT wrap around the canvas edges."""
    e = m.copy()
    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        e &= shift(m, dy, dx)
    return e


def ellipse_face(c: Canvas, part: np.ndarray, base: str, light: str, mid: str,
                 shade: str, deep: str) -> None:
    """Shade a mask with a lit-from-above ramp plus a subtle lower rim shadow."""
    ys, xs = np.nonzero(part)
    if len(ys) == 0:
        return
    y0, y1 = ys.min(), ys.max()
    span = max(1, y1 - y0)
    for y, x in zip(ys, xs):
        t = (y - y0) / span
        if t < 0.26:
            ch = light
        elif t < 0.62:
            ch = base
        elif t < 0.86:
            ch = mid
        else:
            ch = shade
        c.put(x, y, ch)
    edge = part & ~_erode(part)
    for y, x in zip(*np.nonzero(edge)):
        if (y - y0) / span > 0.78:
            c.put(x, y, deep)


def _nearest_char(rgb: tuple) -> str:
    """Map a rendered colour back to a palette character (exact match expected)."""
    best, dist = EMPTY, None
    for ch, pal in PALETTE.items():
        d = sum((int(a) - int(b)) ** 2 for a, b in zip(rgb, pal))
        if dist is None or d < dist:
            best, dist = ch, d
    return best


def fit_into(c: Canvas, box_w: int, box_h: int) -> Canvas:
    """Scale the art down to fit a box, keeping it centred and pixel-crisp."""
    m = c.filled_mask()
    ys, xs = np.nonzero(m)
    if len(ys) == 0:
        return c
    h = int(ys.max() - ys.min() + 1)
    w = int(xs.max() - xs.min() + 1)
    crop = c.crop_to_content()
    arr = crop.to_array(1)
    factor = min(1.0, box_w / w, box_h / h)
    new_w = max(1, int(round(arr.shape[1] * factor)))
    new_h = max(1, int(round(arr.shape[0] * factor)))
    img = Image.fromarray(arr, mode="RGBA").resize((new_w, new_h), Image.NEAREST)
    out = Canvas(c.w, c.h)
    ox = (c.w - new_w) // 2
    oy = (c.h - new_h) // 2
    px = img.load()
    for y in range(new_h):
        for x in range(new_w):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            out.grid[y + oy][x + ox] = _nearest_char((r, g, b))
    return out


def paint_calico_tail(c: Canvas, tail: np.ndarray, pts: list[tuple[float, float]]) -> None:
    """Colour a tail mask with calico bands along its polyline length (works at any angle)."""
    ys, xs = np.nonzero(tail)
    if len(ys) == 0:
        return
    seg_pts = np.array(pts, dtype=float)
    ts = np.linspace(0.0, 1.0, len(seg_pts))
    ty0, ty1 = ys.min(), ys.max()
    ty_span = max(1, ty1 - ty0)
    for y, x in zip(ys, xs):
        d2 = (seg_pts[:, 0] - (x + 0.5)) ** 2 + (seg_pts[:, 1] - (y + 0.5)) ** 2
        t = float(ts[int(np.argmin(d2))])
        if t < 0.28:
            ch = "k"
        elif t < 0.44:
            ch = "K"
        elif t < 0.64:
            ch = "o"
        elif t < 0.76:
            ch = "O"
        else:
            ch = "k"
        if (y - ty0) / ty_span < 0.28:
            ch = {"k": "K", "K": "K", "o": "O", "O": "O"}.get(ch, ch)
        c.put(x, y, ch)


def draw_curved_line(c: Canvas, pts: list[tuple[float, float]], ch: str, radius: float = 0.65) -> None:
    """Draw a crisp 1-2px pixel stroke along float control points."""
    for i in range(len(pts) - 1):
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        steps = int(max(abs(x1 - x0), abs(y1 - y0)) * 3) + 2
        for s in range(steps + 1):
            t = s / steps
            px = x0 + (x1 - x0) * t
            py = y0 + (y1 - y0) * t
            ix0, ix1 = int(px - radius - 1), int(px + radius + 1)
            iy0, iy1 = int(py - radius - 1), int(py + radius + 1)
            for yy in range(iy0, iy1 + 1):
                for xx in range(ix0, ix1 + 1):
                    if (xx + 0.5 - px) ** 2 + (yy + 0.5 - py) ** 2 <= radius ** 2:
                        c.put(xx, yy, ch)


def draw_paw(c: Canvas, W: int, H: int, px: float, py: float, rx: float = 4.3, ry: float = 2.9,
             bright: bool = True, pad_dot: bool = False, tilt: float = 0.0,
             rim_sep: bool = False) -> None:
    paw = _rot_ellipse_mask(W, H, px, py, rx, ry, tilt) if tilt else _ellipse_mask(W, H, px, py, rx, ry)
    for y, x in zip(*np.nonzero(paw)):
        c.put(x, y, "W" if bright else "w")
    paw_edge = paw & ~_erode(paw)
    for y, x in zip(*np.nonzero(paw_edge)):
        if rim_sep:
            c.put(x, y, "w3" if y >= py - 1.0 else "w2")
        elif y >= py:
            c.put(x, y, "w3")
    if pad_dot:
        pad = _ellipse_mask(W, H, px, py + 0.2, 1.7, 1.3)
        for y, x in zip(*np.nonzero(pad)):
            c.put(x, y, "P")
        for ox, oy in ((-1.8, -1.2), (0.0, -1.6), (1.8, -1.2)):
            c.put(int(round(px + ox)), int(round(py + oy)), "P")
    else:
        for t in (-1.8, 0.2, 2.2):
            for k in range(2):
                c.put(int(px + t), int(py + 0.5) + k, "w2")


def draw_head(
    c: Canvas, W: int, H: int,
    hx: float, hy: float,
    *,
    blink: int = 0,
    mood: str = "neutral",
    look: float = 0.0,
    look_y: float = 0.0,
    head_tilt: float = 0.0,
    ear_flat: float = 0.0,
    ear_twitch_l: float = 0.0,
    ear_twitch_r: float = 0.0,
    blush: bool = False,
    mouth: str = "closed",      # "closed" | "lick" | "hiss" | "yawn" | "smile"
    tongue_dx: float = 0.0,
    tongue_len: float = 0.0,
    hrx: float = 15.5,
    hry: float = 13.5,
) -> None:
    """Draw the calico head with vector-sharp ears, face markings, eyes, nose and expression."""
    X, Y = np.meshgrid(np.arange(W) + 0.5, np.arange(H) + 0.5)
    head = _ellipse_mask(W, H, hx, hy, hrx, hry)

    # ---------------- ears (behind skull) ----------------------------
    for sgn, fur, twitch in ((-1, "o", ear_twitch_l), (1, "k", ear_twitch_r)):
        flat = max(0.0, min(1.0, ear_flat))
        tilt_dy = sgn * head_tilt * 1.4
        bx = hx + sgn * hrx * (0.60 + 0.08 * flat)
        tipx = hx + sgn * (hrx * 0.60 + 6.6 + 3.4 * flat + 1.8 * twitch)
        base_y = hy - hry * (0.46 - 0.16 * flat) + tilt_dy
        tip_rise = 7.4 * (1.0 - 0.72 * flat) - 1.8 * twitch
        ear = np.zeros((H, W), dtype=bool)
        for s in range(70):
            t = s / 69
            cx = bx + (tipx - bx) * t
            cy = base_y - tip_rise * t
            r = 5.4 * (1 - t) + 0.7
            ear |= _ellipse_mask(W, H, cx, cy, r * (1.10 + 0.15 * flat), r * (1.45 - 0.30 * flat))
        ear &= ~head
        for y, x in zip(*np.nonzero(ear)):
            c.put(x, y, fur)
        inner = ear & _ellipse_mask(
            W, H,
            bx + (tipx - bx) * 0.30,
            base_y - tip_rise * 0.32,
            1.9, max(1.4, 3.4 * (1.0 - 0.45 * flat)),
        )
        for y, x in zip(*np.nonzero(inner)):
            c.put(x, y, "p")
        ear_edge = ear & ~_erode(ear)
        near_head = np.zeros((H, W), dtype=bool)
        exposed = np.zeros((H, W), dtype=bool)
        solid = ear | head
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            near_head |= shift(head, dy, dx)
            exposed |= ~shift(solid, dy, dx)
        for y, x in zip(*np.nonzero(ear_edge & near_head & ~exposed)):
            c.put(x, y, "i")

    ellipse_face(c, head, "W", "W", "W", "w", "w2")

    # ---------------- calico cap -------------------------------------
    Xc = (X - hx) / hrx
    Yc = (Y - hy) / hry
    Xc_t = Xc + Yc * (head_tilt * 0.10)
    Yc_t = Yc - Xc * (head_tilt * 0.10)
    blaze = head & (np.abs(Xc_t) < 0.20) & (Yc_t < 0.52)
    cap_g = head & (Xc_t < -0.12) & (Yc_t < 0.06)
    cap_i = head & (Xc_t > 0.18) & (Yc_t < -0.02)
    for y, x in zip(*np.nonzero(cap_i & ~blaze)):
        c.put(x, y, "K" if Yc_t[y, x] > -0.55 else "k")
    for y, x in zip(*np.nonzero(cap_g & ~blaze & ~cap_i)):
        c.put(x, y, "O" if Yc_t[y, x] > -0.50 else "o")
    for y, x in zip(*np.nonzero(blaze)):
        c.put(x, y, "W")

    # muzzle
    muz = _ellipse_mask(W, H, hx - 1.0, hy + hry * 0.44, hrx * 0.56, hry * 0.46)
    ellipse_face(c, muz, "W", "W", "W", "w", "w2")

    # ---------------- eyes -------------------------------------------
    sleepy = mood == "sleepy"
    angry = mood == "angry"
    happy = mood == "happy"

    for sgn in (-1, 1):
        ex = hx + sgn * hrx * 0.44
        ey = hy - hry * 0.16 + sgn * head_tilt * 1.1

        if blink == 2:
            # Place closed-eye arcs slightly lower inside the white cheek zone
            # with a tight white clearance halo so the right eye never merges
            # into the dark forehead cap.
            cy_closed = ey + 1.4
            clear_y = cy_closed + (0.4 if happy else 1.0)
            clear_zone = head & _ellipse_mask(W, H, ex, clear_y, 3.8, 1.7)
            for y, x in zip(*np.nonzero(clear_zone)):
                if c.grid[y][x] in ("K", "k"):
                    c.put(x, y, "W")
            if happy:
                arc_pts = [
                    (ex - 3.6, cy_closed + 1.1),
                    (ex - 1.8, cy_closed - 0.9),
                    (ex,       cy_closed - 1.5),
                    (ex + 1.8, cy_closed - 0.9),
                    (ex + 3.6, cy_closed + 1.1),
                ]
                draw_curved_line(c, arc_pts, "k", radius=0.85)
            else:
                arc_pts = [
                    (ex - 3.6, cy_closed - 0.5),
                    (ex - 1.8, cy_closed + 1.1),
                    (ex,       cy_closed + 1.5),
                    (ex + 1.8, cy_closed + 1.1),
                    (ex + 3.6, cy_closed - 0.5),
                ]
                draw_curved_line(c, arc_pts, "k", radius=0.82)
                if sleepy:
                    c.put(int(round(ex + sgn * 3.9)), int(round(cy_closed - 0.9)), "k")
            if blush:
                for ox in (-1, 0, 1):
                    c.put(int(round(ex + sgn * 2.0 + ox)), int(round(cy_closed + 3.2)), "p")
            continue

        lid = _ellipse_mask(W, H, ex, ey, 4.5, 4.1)
        for y, x in zip(*np.nonzero(lid)):
            c.put(x, y, "k")
        px_off = look * 1.3
        py_off = look_y * 1.1
        iris = _ellipse_mask(W, H, ex + px_off, ey + 0.4 + py_off, 3.5, 3.2) & lid
        for y, x in zip(*np.nonzero(iris)):
            t = (y - (ey - 3.2)) / 6.4
            c.put(x, y, "A" if t < 0.35 else "a" if t < 0.72 else "a2")
        p_rx = 1.1 if angry else 1.5
        pupil = _ellipse_mask(W, H, ex + px_off, ey + 0.5 + py_off, p_rx, 2.8) & iris
        for y, x in zip(*np.nonzero(pupil)):
            c.put(x, y, "i")
        c.put(int(ex - 1.6 + px_off * 0.7), int(ey - 1.5 + py_off * 0.5), "H")
        c.put(int(ex - 0.8 + px_off * 0.7), int(ey - 1.1 + py_off * 0.5), "H")
        c.put(int(ex + 1.5 + px_off * 0.5), int(ey + 1.7 + py_off * 0.5), "A")

        if blink == 1 or sleepy:
            cut_y = ey + (0.2 if blink == 1 else -0.6)
            lid_cover = lid & (Y < cut_y)
            for y, x in zip(*np.nonzero(lid_cover)):
                if cap_i[y, x] and not blaze[y, x]:
                    c.put(x, y, "K")
                elif cap_g[y, x] and not blaze[y, x]:
                    c.put(x, y, "O")
                else:
                    c.put(x, y, "W")
            lash_pts = [
                (ex - 4.0, cut_y - 0.3),
                (ex,       cut_y + 0.5),
                (ex + 4.0, cut_y - 0.3),
            ]
            draw_curved_line(c, lash_pts, "k", radius=0.72)

        if angry:
            brow_pts = [
                (ex + sgn * 4.2, ey - 4.4),
                (ex,             ey - 3.0),
                (ex - sgn * 3.6, ey - 1.2),
            ]
            draw_curved_line(c, brow_pts, "k", radius=0.9)

        if blush:
            for ox in (-1, 0, 1):
                c.put(int(round(ex + sgn * 2.0 + ox)), int(round(ey + 4.2)), "p")

    # ---------------- nose and mouth ---------------------------------
    ny = hy + hry * 0.34
    nose = np.zeros((H, W), dtype=bool)
    for yy in range(max(0, int(ny - 2)), min(H, int(ny + 2))):
        half = 2.6 - abs(yy - ny) * 1.5
        for xx in range(max(0, int(hx - half) - 1), min(W, int(hx + half) + 2)):
            if abs(xx - hx) <= half:
                nose[yy, xx] = True
    for y, x in zip(*np.nonzero(nose)):
        c.put(x, y, "P")

    if mouth == "hiss":
        m_out = _ellipse_mask(W, H, hx, ny + 4.0, 2.8, 2.1)
        for y, x in zip(*np.nonzero(m_out)):
            c.put(x, y, "k")
        m_in = _ellipse_mask(W, H, hx, ny + 4.3, 1.8, 1.2)
        for y, x in zip(*np.nonzero(m_in)):
            c.put(x, y, "P")
    elif mouth == "yawn":
        m_out = _ellipse_mask(W, H, hx, ny + 4.2, 2.6, 2.6)
        for y, x in zip(*np.nonzero(m_out)):
            c.put(x, y, "o2")
        m_in = _ellipse_mask(W, H, hx, ny + 4.4, 1.8, 1.8)
        for y, x in zip(*np.nonzero(m_in)):
            c.put(x, y, "P")
    elif mouth == "smile":
        c.put(int(round(hx)), int(round(ny + 2)), "o2")
        c.put(int(round(hx - 1)), int(round(ny + 3)), "o2")
        c.put(int(round(hx + 1)), int(round(ny + 3)), "o2")
        c.put(int(round(hx - 2)), int(round(ny + 2)), "S")
        c.put(int(round(hx + 2)), int(round(ny + 2)), "S")
    elif mouth == "lick":
        c.put(int(round(hx)), int(round(ny + 2)), "o2")
        c.put(int(round(hx - 1)), int(round(ny + 3)), "S")
        c.put(int(round(hx + 1)), int(round(ny + 3)), "S")
        if tongue_len > 0.2:
            t_pts = [
                (hx - 0.5, ny + 3.0),
                (hx + tongue_dx * 0.5, ny + 3.2 + tongue_len * 0.5),
                (hx + tongue_dx, ny + 3.5 + tongue_len),
            ]
            t_mask = taper_mask(W, H, t_pts, [1.5, 1.4, 1.1])
            for y, x in zip(*np.nonzero(t_mask)):
                c.put(x, y, "P")
    else:
        c.put(int(round(hx)), int(round(ny + 2)), "o2")
        c.put(int(round(hx - 1)), int(round(ny + 3)), "S")
        c.put(int(round(hx + 1)), int(round(ny + 3)), "S")


def draw_whiskers(c: Canvas, hx: float, hy: float, head_tilt: float = 0.0,
                  hrx: float = 15.5, hry: float = 13.5) -> None:
    """Place white whiskers strictly inside the cheek interior so they never split the outer outline."""
    inner_head = _erode(_ellipse_mask(c.w, c.h, hx, hy, hrx - 0.8, hry - 0.8))
    ny_w = hy + hry * 0.34 + 2.5
    for sgn in (-1, 1):
        for k, dy in enumerate((0, 2)):
            for s in range(1, 6):
                wob = 1 if (k == 1 and s >= 4) else 0
                tilt_y = int(round(sgn * head_tilt * 0.6))
                wx = int(round(hx + sgn * (6 + s)))
                wy = int(round(ny_w + dy + wob + tilt_y))
                if 0 <= wx < c.w and 0 <= wy < c.h and inner_head[wy, wx] and c.grid[wy][wx] not in (EMPTY, "L"):
                    c.put(wx, wy, "X")


def finalize_canvas(c: Canvas, pad: int = 2, fit_box: bool = False, unify: bool = True) -> Canvas:
    if fit_box:
        c = fit_into(c, c.w - pad * 2, c.h - pad * 2)
        c = c.padded(pad, 0, pad, 0)
    elif pad:
        c = c.padded(pad, 0, pad, 0)
    if unify:
        c.unify_outer_outline()
    return c


# --------------------------------------------------------------------------
# Pose Mode 1: Sitting / Walking / Loaf / Scratch / Groom / Greet / Angry / Carry
# --------------------------------------------------------------------------

@dataclass
class Params:
    breath: int = 0
    blink: int = 0                # 0 open, 1 half, 2 closed
    mood: str = "neutral"         # neutral | sleepy | happy | angry
    look: float = 0.0
    look_y: float = 0.0
    gait: int = 0                 # legacy -1 / 0 / +1 compatibility
    squash: float = 0.0
    tail_swing: float = 0.0
    tail_lift: float = 0.0        # >0 raises tail prouder
    tail_puff: float = 0.0        # >0 puffs tail (angry)
    head_dx: float = 0.0
    head_dy: float = 0.0
    head_tilt: float = 0.0
    ear_flat: float = 0.0
    ear_twitch_l: float = 0.0
    ear_twitch_r: float = 0.0
    blush: bool = False
    mouth: str = "closed"
    tongue_dx: float = 0.0
    tongue_len: float = 0.0
    walk_amp: float = 0.0         # 0 = standing/sitting; 1 = full walk
    walk_phase: float = 0.0       # radians 0..2pi
    loaf: float = 0.0             # 0 = sitting, 1 = full cozy loaf on ground
    arch: float = 0.0             # 0 = normal, 1 = arched angry puff
    paw_l_pos: tuple[float, float] | None = None
    paw_l_pad: bool = False
    paw_l_in_front: bool = False  # draw raised paw over head (face wash)
    reach_l: float = 0.0          # forward claw-raking reach per paw (0..1)
    reach_r: float = 0.0
    hang: float = 0.0             # 0..1 scruff carry
    dangle: float = 0.0
    hang_sway: float = 0.0
    debug: bool = False           # skip the outline pass to inspect raw geometry


def chibi(p: Params) -> Canvas:
    W, H = 72, 68
    c = Canvas(W, H)
    X, Y = np.meshgrid(np.arange(W) + 0.5, np.arange(H) + 0.5)

    walk_amp = p.walk_amp
    walk_phase = p.walk_phase
    if walk_amp == 0.0 and p.gait != 0:
        walk_amp = 1.0
        walk_phase = math.pi * 0.5 if p.gait > 0 else math.pi * 1.5

    hang = max(0.0, min(1.0, p.hang))
    loaf = max(0.0, min(1.0, p.loaf))
    arch = max(0.0, min(1.0, p.arch))
    walk_bob = -abs(math.sin(walk_phase)) * 1.4 * walk_amp
    d = p.squash * 1.2 + walk_bob + loaf * 8.2

    ground = 64.2 + hang * 1.0 - p.dangle * 6.0
    sway_lo = p.hang_sway * (1.0 + 2.4 * hang)

    hx = 33.0 + p.head_dx - 1.5 * loaf - 0.6 * arch + p.hang_sway * 0.9
    hy = 24.5 + p.head_dy + p.squash * 1.4 + walk_bob * 0.7 + loaf * 9.5 - 3.0 * hang + 1.0 * arch
    hrx, hry = 15.5, 13.5

    # ---------------- tail (behind body) -----------------------------
    seg = 10
    sway = p.tail_swing
    pts, widths = [], []
    for i in range(seg + 1):
        t = i / seg
        if hang > 0.0:
            x = 49.0 + 3.0 * math.sin(t * 2.7) + p.hang_sway * (1.4 + 3.0 * t * t)
            y = 48.0 + 14.5 * t + 1.0 * t * t
            pts.append((x, y))
            widths.append(4.1 - 1.6 * t)
        elif loaf > 0.0:
            ang_sit = math.radians(88 - 96 * t)
            rad_sit = 12.0 + 5.0 * t
            xs_ = 48.0 + math.cos(ang_sit) * rad_sit * (0.85 + 0.30 * t) + sway * t * 7.0
            ys_ = 45.0 + math.sin(ang_sit) * rad_sit * 0.66 - sway * t * 3.0

            xl_ = 48.0 + 13.5 * math.sin(t * 1.9) + sway * t * 3.5
            yl_ = 55.0 + 6.5 * math.sin(t * 2.4) - 4.0 * (t ** 2) - sway * t * 1.8
            pts.append((xs_ * (1 - loaf) + xl_ * loaf, ys_ * (1 - loaf) + yl_ * loaf))
            widths.append(4.3 - 1.7 * t)
        else:
            ang = math.radians(88 - (96 + 22 * p.tail_lift + 18 * arch) * t)
            rad = 12.0 + (5.0 + 1.5 * p.tail_lift) * t
            x = 48.0 + math.cos(ang) * rad * (0.85 + 0.30 * t) + sway * t * 7.2
            y = 45.0 - 2.2 * arch + math.sin(ang) * rad * 0.66 - sway * t * 3.0 - p.tail_lift * t * 3.5
            pts.append((x, y))
            widths.append(4.4 + p.tail_puff * 1.1 - 1.8 * t)

    tail = taper_mask(W, H, pts, widths)
    paint_calico_tail(c, tail, pts)

    # ---------------- hind leg hint during walk ----------------------
    if walk_amp > 0.05 and hang == 0.0 and loaf < 0.3:
        hind_stride = math.sin(walk_phase + math.pi * 0.5)
        hx_leg = 47.0 - hind_stride * 3.2 * walk_amp
        hlift = max(0.0, math.sin(walk_phase + math.pi * 0.5 + 0.6)) * 2.8 * walk_amp
        draw_paw(c, W, H, hx_leg, ground - 2.4 - hlift, rx=4.0, ry=2.6, bright=False)

    # ---------------- body -------------------------------------------
    if hang > 0.0:
        body = blob_mask(W, H, [
            (40.0 + sway_lo * 0.6, 52.0 + 2.0 * hang, 11.0, 11.0),
            (34.0 + sway_lo * 0.8, 45.0 + 1.0 * hang, 10.5, 11.0),
            (33.0 + sway_lo * 0.4, 33.0, 11.5, 9.0),
        ])
    else:
        walk_lift = 1.8 * walk_amp
        body = blob_mask(W, H, [
            (44.0 + 2.5 * loaf - 0.8 * arch, 49.5 + d * 0.48 - 5.2 * arch - walk_lift * 0.6, 13.5 + 2.8 * loaf, 13.0 - 2.4 * loaf + 1.5 * arch),
            (33.0 + 1.0 * loaf,              51.0 + d * 0.46 - 2.8 * arch - walk_lift,       12.5 + 3.2 * loaf, 12.2 - 2.6 * loaf + 0.8 * arch),
            (35.0 + 0.5 * loaf,              41.5 + d * 0.58 - 1.8 * arch - walk_lift * 0.4, 13.0 + 1.4 * loaf, 11.0 - 1.6 * loaf + 0.8 * arch),
        ])
        body &= (Y <= ground)

    ellipse_face(c, body, "w", "W", "w", "w2", "w3")

    dy_patch = d * 0.45 - 2.4 * arch
    ginger = body & (((X - (46.0 + 1.5 * loaf)) / (15.0 + 1.5 * loaf)) ** 2 + ((Y - (44.0 + dy_patch)) / 13.0) ** 2 <= 1.0)
    for y, x in zip(*np.nonzero(ginger)):
        c.put(x, y, "O" if y < 41 + dy_patch else "o")
    ink = body & ((((X - (52.0 + 1.5 * loaf)) / 10.0) ** 2 + ((Y - (38.0 + dy_patch)) / 9.0) ** 2 <= 1.0)
                  | (((X - 27.0) / 7.5) ** 2 + ((Y - (37.0 + dy_patch)) / 7.0) ** 2 <= 1.0))
    for y, x in zip(*np.nonzero(ink)):
        c.put(x, y, "K" if y < 40 + dy_patch else "k")

    # ---------------- chest bib --------------------------------------
    bib = blob_mask(W, H, [
        (29.0 - 0.8 * loaf, 48.0 + d * 0.55, 8.6 + 1.2 * loaf, 9.4 - 1.4 * loaf),
        (31.0 - 0.8 * loaf, 38.0 + d * 0.60, 7.2 + 0.6 * loaf, 7.0 - 0.6 * loaf),
    ])
    if loaf > 0.05:
        bib &= (Y <= ground)
    ellipse_face(c, bib, "W", "W", "W", "w", "w2")

    # ---------------- front legs and paws ----------------------------
    if hang > 0.0:
        legs_cfg = [(27.0 + sway_lo * 0.8, "w2", 0.0, 0.0), (33.5 + sway_lo * 0.8, "w", 0.0, 0.0)]
    else:
        s0 = math.sin(walk_phase) * walk_amp
        s1 = -s0
        l0 = max(0.0, math.sin(walk_phase + 0.55)) * 3.5 * walk_amp
        l1 = max(0.0, math.sin(walk_phase + math.pi + 0.55)) * 3.5 * walk_amp
        r0 = p.reach_l * 7.5
        r1 = p.reach_r * 7.5
        x0 = 27.0 - s0 * 3.6 - r0 + loaf * 1.4
        x1 = 33.5 - s1 * 3.6 - r1 - loaf * 0.8
        legs_cfg = [(x0, "w2", l0, p.reach_l), (x1, "w", l1, p.reach_r)]

    for i, (lx, tone, lift, reach) in enumerate(legs_cfg):
        if i == 0 and p.paw_l_pos is not None:
            continue

        if loaf >= 0.72:
            draw_paw(c, W, H, lx - (0.8 if i == 0 else -0.4), ground - 2.3, rx=4.2, ry=2.6, bright=(i == 1))
            continue

        top_x = (27.5 if i == 0 else 33.5) + (sway_lo * 0.6 if hang > 0 else 0.0)
        top_y = (41.0 - 2.0 * hang) if hang > 0 else (43.0 + d * 0.52)
        bot_y = ground - lift
        legw = 3.2 if hang > 0 else (3.4 - 0.3 * reach)

        if reach > 0.05:
            leg = taper_mask(W, H, [(top_x, top_y), (lx - 1.0, bot_y - 3.4)], [3.4, 2.8])
        else:
            leg = taper_mask(W, H, [(top_x * 0.45 + lx * 0.55, top_y), (lx, bot_y - 3.6)], [legw, legw * 0.92])

        for y, x in zip(*np.nonzero(leg)):
            c.put(x, y, tone)
        leg_edge = leg & ~_erode(leg)
        for y, x in zip(*np.nonzero(leg_edge)):
            inner = 1 if i == 0 else -1
            if (x - lx) * inner > 0 and y < bot_y - 5:
                c.put(x, y, "w2" if i == 0 else "w")

        paw_x = lx - (1.4 if i == 0 else 0.0) - reach * 1.4
        paw_y = ground - 2.7 - lift + loaf * 0.3
        draw_paw(c, W, H, paw_x, paw_y, rx=4.4 + reach * 0.6, ry=2.8 - reach * 0.2, bright=(i == 1))

    if p.paw_l_pos is not None and not p.paw_l_in_front:
        px, py = p.paw_l_pos
        arm = taper_mask(W, H, [(26.5, 43.0 + d * 0.4), (px + 1.2, py + 2.5)], [3.5, 2.9])
        ellipse_face(c, arm, "w", "W", "w", "w2", "w3")
        draw_paw(c, W, H, px, py, rx=4.1, ry=3.4, bright=True, pad_dot=p.paw_l_pad, rim_sep=(px > 20.5))

    # ---------------- head -------------------------------------------
    draw_head(
        c, W, H, hx, hy,
        blink=p.blink,
        mood=p.mood,
        look=p.look,
        look_y=p.look_y,
        head_tilt=p.head_tilt,
        ear_flat=p.ear_flat,
        ear_twitch_l=p.ear_twitch_l,
        ear_twitch_r=p.ear_twitch_r,
        blush=p.blush,
        mouth=p.mouth,
        tongue_dx=p.tongue_dx,
        tongue_len=p.tongue_len,
        hrx=hrx, hry=hry,
    )

    if p.paw_l_pos is not None and p.paw_l_in_front:
        px, py = p.paw_l_pos
        arm = taper_mask(W, H, [(25.0, 46.0 + d * 0.4), (px + 1.2, py + 2.2)], [3.4, 2.8])
        ellipse_face(c, arm, "w", "W", "w", "w2", "w3")
        draw_paw(c, W, H, px, py, rx=4.0, ry=3.3, bright=True, pad_dot=p.paw_l_pad, rim_sep=True)

    # ---------------- outline + whiskers -----------------------------
    if not p.debug:
        c.outline("L")
    draw_whiskers(c, hx, hy, head_tilt=p.head_tilt, hrx=hrx, hry=hry)
    c.put(int(hx), int(ground + 1), ".")
    return finalize_canvas(c, pad=2, fit_box=(hang > 0.0), unify=(not p.debug))


# --------------------------------------------------------------------------
# Pose Mode 2: Cat-Bow Stretch (front paws outstretched low, rump high)
# --------------------------------------------------------------------------

def render_stretch(t: float, *, blink: int = 0, mood: str = "neutral", mouth: str = "closed",
                   tail_wave: float = 0.0, head_nod: float = 0.0) -> Canvas:
    """t in [0, 1]: smoothly interpolates from neutral sit (0) to full cat-bow stretch (1)."""
    if t <= 0.001:
        return chibi(Params(blink=blink, mood=mood, tail_swing=tail_wave))

    W, H = 72, 68
    c = Canvas(W, H)
    X, Y = np.meshgrid(np.arange(W) + 0.5, np.arange(H) + 0.5)
    ground = 64.2

    hx = 33.0 - 4.5 * t
    hy = 24.5 + 13.5 * t + head_nod
    hrx, hry = 15.5, 13.5

    seg = 10
    pts, widths = [], []
    for i in range(seg + 1):
        u = i / seg
        ang_s = math.radians(88 - 96 * u)
        rad_s = 12.0 + 5.0 * u
        xs = 48.0 + math.cos(ang_s) * rad_s * (0.85 + 0.30 * u)
        ys = 45.0 + math.sin(ang_s) * rad_s * 0.66

        xt = 54.0 + 8.5 * math.sin(u * 1.4) + tail_wave * u * 4.0
        yt = 37.0 - 20.0 * u + 2.5 * (u ** 2)
        pts.append((xs * (1 - t) + xt * t, ys * (1 - t) + yt * t))
        widths.append(4.3 - 1.7 * u)
    tail = taper_mask(W, H, pts, widths)
    paint_calico_tail(c, tail, pts)

    if t > 0.15:
        hind_leg = taper_mask(
            W, H,
            [(48.0 + 3.0 * t, 46.0 - 6.0 * t), (50.0 + 2.0 * t, ground - 3.6)],
            [5.8 - 0.8 * t, 3.4],
        )
        ellipse_face(c, hind_leg, "w", "W", "w", "w2", "w3")
        draw_paw(c, W, H, 49.0 + 2.0 * t, ground - 2.7, rx=4.3, ry=2.6, bright=False)

    body = blob_mask(W, H, [
        (44.0 + 6.5 * t, 50.0 - 9.0 * t, 13.5 - 1.0 * t, 13.0 - 1.5 * t),
        (33.0 + 6.0 * t, 51.5 - 1.5 * t, 12.5 - 1.2 * t, 12.5 - 2.5 * t),
        (35.0 - 2.5 * t, 42.0 + 9.0 * t, 13.0 - 1.0 * t, 11.0 - 1.2 * t),
    ])
    body &= (Y <= ground)
    ellipse_face(c, body, "w", "W", "w", "w2", "w3")

    gx = 46.0 + 4.0 * t
    gy = 44.0 - 6.0 * t
    ginger = body & (((X - gx) / 15.0) ** 2 + ((Y - gy) / 13.0) ** 2 <= 1.0)
    for y, x in zip(*np.nonzero(ginger)):
        c.put(x, y, "O" if y < gy - 3 else "o")
    ink = body & ((((X - (52.0 + 3.0 * t)) / 10.0) ** 2 + ((Y - (38.0 - 5.5 * t)) / 9.0) ** 2 <= 1.0)
                  | (((X - (27.0 - 1.0 * t)) / 7.5) ** 2 + ((Y - (37.0 + 6.0 * t)) / 7.0) ** 2 <= 1.0))
    for y, x in zip(*np.nonzero(ink)):
        c.put(x, y, "K" if y < 40 - 3 * t else "k")

    bib = blob_mask(W, H, [
        (29.0 - 2.5 * t, 48.0 + 7.5 * t, 8.4, 8.8 - 1.6 * t),
        (31.0 - 2.5 * t, 38.0 + 9.5 * t, 7.2, 6.8),
    ]) & (Y <= ground)
    ellipse_face(c, bib, "W", "W", "W", "w", "w2")

    for i, (base_x, reach_x, tone) in enumerate(((27.0, 12.0, "w2"), (33.5, 19.5, "w"))):
        sh_x = base_x - 1.5 * t
        sh_y = 43.0 + 13.0 * t
        px = base_x * (1 - t) + reach_x * t
        py = ground - 2.7
        leg = taper_mask(W, H, [(sh_x, sh_y), (px + 1.0, py - 0.5)], [3.4, 2.6])
        for y, x in zip(*np.nonzero(leg)):
            c.put(x, y, tone)
        draw_paw(c, W, H, px - (1.2 if i == 0 else 0.0), py, rx=4.5, ry=2.5, bright=(i == 1))

    draw_head(
        c, W, H, hx, hy,
        blink=blink,
        mood=mood,
        look=0.2 * t,
        look_y=-0.3 * t,
        head_tilt=-0.4 * t,
        ear_flat=0.22 * t,
        blush=(mood == "happy" and t > 0.5),
        mouth=mouth,
        hrx=hrx, hry=hry,
    )

    c.outline("L")
    draw_whiskers(c, hx, hy, head_tilt=-0.4 * t, hrx=hrx, hry=hry)
    c.put(int(hx), int(ground + 1), ".")
    return finalize_canvas(c, pad=2)


# --------------------------------------------------------------------------
# Pose Mode 3: Grounded Belly-Up Roll (no raster rotation)
# --------------------------------------------------------------------------

def render_belly_roll(roll_t: float, *, wiggle: float = 0.0, blink: int = 2,
                      mood: str = "happy", tail_tap: float = 0.0) -> Canvas:
    """Grounded side-lie to supine belly-up expose with four curled paws."""
    W, H = 72, 68
    c = Canvas(W, H)
    X, Y = np.meshgrid(np.arange(W) + 0.5, np.arange(H) + 0.5)
    ground = 64.2
    t = max(0.0, min(1.0, roll_t))

    hx = 31.5 - 8.5 * t
    hy = 34.0 + 10.5 * t + math.sin(wiggle) * 0.7
    hrx, hry = 15.2, 13.2

    seg = 10
    pts, widths = [], []
    for i in range(seg + 1):
        u = i / seg
        xl = 48.0 + 13.5 * math.sin(u * 1.9)
        yl = 55.0 + 6.5 * math.sin(u * 2.4) - 4.0 * (u ** 2)

        xr = 52.0 + 11.5 * u + math.sin(u * 2.5) * 2.0
        yr = 57.5 + 3.5 * math.sin(u * 2.6) - tail_tap * u * 5.0
        pts.append((xl * (1 - t) + xr * t, yl * (1 - t) + yr * t))
        widths.append(4.2 - 1.6 * u)
    tail = taper_mask(W, H, pts, widths)
    paint_calico_tail(c, tail, pts)

    body = blob_mask(W, H, [
        (46.5 + 2.0 * t, 53.5 + 1.8 * t, 15.8 - 1.2 * t, 10.6 - 0.8 * t),
        (34.5 + 5.5 * t, 54.5 + 1.5 * t, 15.2,           10.2 - 0.5 * t),
        (35.5 - 1.5 * t, 47.0 + 5.5 * t, 13.8,            9.8),
    ]) & (Y <= ground)
    ellipse_face(c, body, "w", "W", "w", "w2", "w3")

    back_y = 49.0 + 9.0 * t
    ginger = body & (((X - (47.0 - 2.0 * t)) / 16.0) ** 2 + ((Y - back_y) / (11.0 - 2.5 * t)) ** 2 <= 1.0)
    for y, x in zip(*np.nonzero(ginger)):
        c.put(x, y, "O" if y < back_y - 2 else "o")
    ink = body & (((X - (53.0 - 2.0 * t)) / 10.5) ** 2 + ((Y - (45.0 + 11.0 * t)) / 8.0) ** 2 <= 1.0)
    for y, x in zip(*np.nonzero(ink)):
        c.put(x, y, "K" if y < 52 else "k")

    if t > 0.15:
        belly = body & _ellipse_mask(W, H, 40.5, 48.0 + 1.0 * (1 - t), 13.5 * t, 7.6 * t)
        ellipse_face(c, belly, "W", "W", "W", "w", "w2")

    if t < 0.35:
        lift = t / 0.35
        draw_paw(c, W, H, 27.5 + 2.0 * lift, ground - 2.3 - 6.0 * lift, rx=4.1, ry=2.8, bright=False)
        draw_paw(c, W, H, 33.5 + 3.0 * lift, ground - 2.3 - 8.5 * lift, rx=4.1, ry=2.8, bright=True)
    else:
        u = (t - 0.35) / 0.65
        w_f = math.sin(wiggle) * 1.8
        w_b = math.sin(wiggle + 1.8) * 1.8
        p_fl = (34.0 + w_f * 0.5, 38.5 - 2.5 * u + w_f * 0.5)
        p_bl = (49.5 - w_b * 0.4, 41.0 - 2.2 * u - w_b * 0.5)
        p_fr = (39.5 - w_f * 0.4, 42.5 - 2.0 * u - w_f * 0.5)
        p_br = (53.5 + w_b * 0.5, 44.5 - 1.2 * u + w_b * 0.5)

        for (px, py, base_x, base_y, bright, show_pad) in (
            (p_fl[0], p_fl[1], 34.5, 48.0, False, False),
            (p_bl[0], p_bl[1], 50.0, 50.0, False, False),
            (p_fr[0], p_fr[1], 39.0, 52.0, True,  True),
            (p_br[0], p_br[1], 52.5, 52.5, True,  True),
        ):
            arm = taper_mask(W, H, [(base_x, base_y), (px, py + 1.5)], [3.4, 2.7])
            ellipse_face(c, arm, "w" if bright else "w2", "W" if bright else "w", "w", "w2", "w3")
            draw_paw(c, W, H, px, py, rx=3.9, ry=3.0, bright=bright, pad_dot=show_pad, rim_sep=bright)

    draw_head(
        c, W, H, hx, hy,
        blink=blink,
        mood=mood,
        head_tilt=-1.2 * t - math.sin(wiggle) * 0.25,
        ear_flat=0.35 * t,
        blush=(mood == "happy" and t > 0.4),
        mouth="smile" if mood == "happy" else "closed",
        hrx=hrx, hry=hry,
    )

    c.outline("L")
    draw_whiskers(c, hx, hy, head_tilt=-1.2 * t, hrx=hrx, hry=hry)
    c.put(int(hx), int(ground + 1), ".")
    return finalize_canvas(c, pad=2)
