"""Low-frequency natural poses built directly from the structured pose engine.

Every frame stays on the 76x68 native raster, uses the exact 22-colour palette,
and shares the single exterior-only outline pass (`unify_outer_outline`).
"""

from __future__ import annotations

from chibi_hd import Params, chibi, render_belly_roll, render_stretch
from pixel import Canvas


def natural_anims() -> dict[str, tuple[str, float, bool, list[Canvas]]]:
    # 1. stretch: 12f @ 7.0fps -- cat-bow stretch (low chest, outstretched paws, high rump)
    stretch = [
        render_stretch(0.00),
        render_stretch(0.28, blink=1),
        render_stretch(0.58, blink=1, mood="happy"),
        render_stretch(0.84, blink=2, mood="happy"),
        render_stretch(1.00, blink=2, mood="happy", mouth="yawn", tail_wave=0.25),
        render_stretch(1.00, blink=2, mood="happy", mouth="yawn", tail_wave=0.50, head_nod=0.5),
        render_stretch(1.00, blink=2, mood="happy", mouth="smile", tail_wave=0.15),
        render_stretch(0.82, blink=2, mood="happy", tail_wave=-0.10),
        render_stretch(0.54, blink=1),
        render_stretch(0.28, blink=0),
        render_stretch(0.10, blink=1),
        render_stretch(0.00),
    ]

    # 2. groom: 12f @ 7.0fps -- grounded paw raise -> lick paw -> wash ear/cheek -> lower paw
    groom = [
        chibi(Params()),
        chibi(Params(paw_l_pos=(24.5, 48.0), paw_l_in_front=True, head_dy=0.8, head_tilt=-0.20, look=-0.4, look_y=0.5)),
        chibi(Params(paw_l_pos=(26.0, 38.5), paw_l_in_front=True, blink=1, head_dy=1.4, head_tilt=-0.38, mouth="lick", tongue_dx=-2.0, tongue_len=1.4)),
        chibi(Params(paw_l_pos=(26.5, 36.8), paw_l_in_front=True, blink=2, mood="happy", head_dy=1.8, head_tilt=-0.45, mouth="lick", tongue_dx=-2.8, tongue_len=2.1)),
        chibi(Params(paw_l_pos=(25.8, 37.8), paw_l_in_front=True, blink=2, mood="happy", head_dy=1.4, head_tilt=-0.38, mouth="lick", tongue_dx=-2.0, tongue_len=1.4)),
        chibi(Params(paw_l_pos=(19.5, 23.5), paw_l_in_front=True, blink=2, mood="happy", head_dy=1.0, head_tilt=-0.65, ear_flat=0.30, tail_swing=0.15)),
        chibi(Params(paw_l_pos=(21.5, 33.5), paw_l_in_front=True, blink=2, mood="happy", head_dy=2.0, head_tilt=-0.40, ear_flat=0.15, tail_swing=0.25)),
        chibi(Params(paw_l_pos=(19.0, 22.0), paw_l_in_front=True, blink=2, mood="happy", head_dy=0.8, head_tilt=-0.70, ear_flat=0.34, tail_swing=0.20)),
        chibi(Params(paw_l_pos=(22.0, 35.0), paw_l_in_front=True, blink=1, head_dy=1.6, head_tilt=-0.35, tail_swing=0.10)),
        chibi(Params(paw_l_pos=(24.0, 48.0), paw_l_in_front=True, blink=0, head_dy=0.6, head_tilt=-0.15)),
        chibi(Params(blink=1, tail_swing=0.05)),
        chibi(Params()),
    ]

    # 3. scratch: 10f @ 8.5fps -- focused forward lean + alternating front-paw floor claw rakes
    scratch = [
        chibi(Params(look=-0.3, look_y=0.5, head_dy=1.0)),
        chibi(Params(reach_l=0.95, reach_r=0.05, head_dx=-1.5, head_dy=3.0, squash=0.6, look=-0.6, look_y=0.9, tail_swing=0.30, tail_lift=0.25)),
        chibi(Params(reach_l=0.25, reach_r=0.35, head_dx=-1.2, head_dy=3.6, squash=1.0, look=-0.4, look_y=0.9, tail_swing=0.10, tail_lift=0.20)),
        chibi(Params(reach_l=0.05, reach_r=0.95, head_dx=-1.5, head_dy=3.0, squash=0.6, look=-0.6, look_y=0.9, tail_swing=-0.25, tail_lift=0.25)),
        chibi(Params(reach_l=0.35, reach_r=0.25, head_dx=-1.2, head_dy=3.6, squash=1.0, look=-0.4, look_y=0.9, tail_swing=-0.05, tail_lift=0.20)),
        chibi(Params(reach_l=1.00, reach_r=0.05, head_dx=-1.6, head_dy=3.0, squash=0.6, look=-0.6, look_y=0.9, tail_swing=0.32, tail_lift=0.25)),
        chibi(Params(reach_l=0.20, reach_r=0.30, head_dx=-1.0, head_dy=3.2, squash=0.8, look=-0.3, look_y=0.8, tail_swing=0.10, tail_lift=0.15)),
        chibi(Params(reach_l=0.05, reach_r=0.75, head_dx=-1.2, head_dy=2.6, squash=0.5, look=-0.4, look_y=0.7, tail_swing=-0.15, tail_lift=0.15)),
        chibi(Params(head_dy=1.0, blink=1, tail_swing=0.05)),
        chibi(Params()),
    ]

    # 4. lieDown: 10f @ 5.5fps -- tucked-paw loaf settle + comfy pause + smooth rise to sit
    lie_down = [
        chibi(Params()),
        chibi(Params(loaf=0.30, blink=1, tail_swing=0.10)),
        chibi(Params(loaf=0.65, blink=1, mood="sleepy", ear_flat=0.12)),
        chibi(Params(loaf=0.92, blink=2, mood="sleepy", ear_flat=0.18)),
        chibi(Params(loaf=1.00, blink=2, mood="sleepy", ear_flat=0.20, squash=0.4, tail_swing=0.12)),
        chibi(Params(loaf=1.00, blink=2, mood="sleepy", ear_flat=0.20, squash=0.6, tail_swing=-0.08)),
        chibi(Params(loaf=0.95, blink=1, mood="sleepy", ear_flat=0.15)),
        chibi(Params(loaf=0.62, blink=1)),
        chibi(Params(loaf=0.28, blink=0)),
        chibi(Params()),
    ]

    # 5. roll: 16f @ 6.5fps -- sit -> loaf -> grounded belly-up wiggle with 4 paws -> loaf -> sit
    roll = [
        chibi(Params()),
        chibi(Params(loaf=0.45, blink=1, head_tilt=-0.2)),
        chibi(Params(loaf=0.90, blink=2, mood="happy", head_tilt=-0.35)),
        render_belly_roll(0.22, wiggle=0.0, blink=2, mood="happy"),
        render_belly_roll(0.55, wiggle=0.3, blink=2, mood="happy", tail_tap=0.2),
        render_belly_roll(0.85, wiggle=0.8, blink=2, mood="happy", tail_tap=0.5),
        render_belly_roll(1.00, wiggle=1.5, blink=2, mood="happy", tail_tap=0.8),
        render_belly_roll(1.00, wiggle=2.8, blink=2, mood="happy", tail_tap=0.2),
        render_belly_roll(1.00, wiggle=4.1, blink=2, mood="happy", tail_tap=0.9),
        render_belly_roll(1.00, wiggle=5.2, blink=2, mood="happy", tail_tap=0.3),
        render_belly_roll(0.85, wiggle=5.8, blink=2, mood="happy", tail_tap=0.1),
        render_belly_roll(0.55, wiggle=6.1, blink=2, mood="happy"),
        render_belly_roll(0.22, wiggle=0.0, blink=1, mood="neutral"),
        chibi(Params(loaf=0.85, blink=1)),
        chibi(Params(loaf=0.40, blink=0)),
        chibi(Params()),
    ]

    # 6. greet: 9f @ 7.0fps -- perk up -> lift left paw with pink pad and wave twice -> sit
    greet = [
        chibi(Params()),
        chibi(Params(paw_l_pos=(22.5, 48.0), paw_l_pad=True, head_dy=-0.8, head_tilt=0.25, tail_swing=0.35, tail_lift=0.35)),
        chibi(Params(paw_l_pos=(17.5, 38.0), paw_l_pad=True, head_dy=-1.2, head_tilt=0.45, mouth="smile", blush=True, tail_swing=0.80, tail_lift=0.55)),
        chibi(Params(paw_l_pos=(14.5, 34.5), paw_l_pad=True, blink=2, mood="happy", head_dy=-1.2, head_tilt=0.55, mouth="smile", blush=True, tail_swing=1.00, tail_lift=0.65)),
        chibi(Params(paw_l_pos=(19.5, 36.5), paw_l_pad=True, blink=0, head_dy=-1.0, head_tilt=0.30, mouth="smile", blush=True, tail_swing=0.55, tail_lift=0.55)),
        chibi(Params(paw_l_pos=(14.5, 34.5), paw_l_pad=True, blink=2, mood="happy", head_dy=-1.2, head_tilt=0.55, mouth="smile", blush=True, tail_swing=0.95, tail_lift=0.60)),
        chibi(Params(paw_l_pos=(19.0, 41.0), paw_l_pad=True, blink=0, head_dy=-0.6, head_tilt=0.25, mouth="smile", tail_swing=0.45, tail_lift=0.35)),
        chibi(Params(paw_l_pos=(23.5, 51.0), paw_l_pad=True, head_dy=-0.2, tail_swing=0.20, tail_lift=0.15)),
        chibi(Params()),
    ]

    # 7. wakeUp: 12f @ 6.5fps -- cozy sleep -> blink awake and twitch ear -> rise -> short stretch -> sit
    wake_up = [
        chibi(Params(loaf=1.0, blink=2, mood="sleepy", ear_flat=0.22)),
        chibi(Params(loaf=1.0, blink=1, mood="sleepy", ear_flat=0.16, ear_twitch_l=0.35)),
        chibi(Params(loaf=0.72, blink=1, mood="sleepy", ear_flat=0.08)),
        chibi(Params(loaf=0.35, blink=0, ear_twitch_r=0.30)),
        render_stretch(0.18, blink=0),
        render_stretch(0.52, blink=1, mood="happy"),
        render_stretch(0.84, blink=2, mood="happy", mouth="yawn", tail_wave=0.25),
        render_stretch(0.92, blink=2, mood="happy", mouth="yawn", tail_wave=0.40),
        render_stretch(0.60, blink=1, mood="happy"),
        render_stretch(0.28, blink=0),
        chibi(Params(blink=1, tail_swing=0.15)),
        chibi(Params()),
    ]

    return {
        "stretch": ("伸懒腰",   7.0, False, stretch),
        "groom":   ("舔毛",     7.0, False, groom),
        "scratch": ("磨爪",     8.5, False, scratch),
        "lieDown": ("趴下",     5.5, False, lie_down),
        "roll":    ("翻肚",     6.5, False, roll),
        "greet":   ("启动迎接", 7.0, False, greet),
        "wakeUp":  ("睡醒叫醒", 6.5, False, wake_up),
    }


NATURAL_ANIMS = natural_anims()
