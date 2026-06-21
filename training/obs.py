"""Observation + action encoding — the bot's "eyes" and "hands".

This is the INTERFACE between the brain and the game, and it is versioned: its layout
is hashed into policy.json (the "interface hash"). If you change anything here — the
channels, ring/direction counts, the action shape — the hash changes and old brains are
rejected as incompatible (a HARD retrain). See docs/v0.7-rl-bots-plan.md.

v0.7.0 layout (egocentric, normalized by config so map-size changes stay soft):
  self (6)        : log-mass, cell-count, dist to L/R/T/B walls
  food     (8x2)  : polar histogram, 8 directions x 2 distance rings
  smaller  (8x2)  : opponents I can eat
  bigger   (8x2)  : opponents that can eat me
  virus    (8x1)  : RESERVED, zeros in v0.7.0 (kept so enabling viruses is a SOFT change)
  mother   (8x1)  : RESERVED, zeros in v0.7.0
  personality (4) : the reward weights, so the shared brain knows "who it is"
  --------------------------------------------------------------------
  total = 6 + 16 + 16 + 16 + 8 + 8 + 4 = 74

Action: MultiDiscrete([16, 2]) = (move direction bucket, split yes/no).
"""
from __future__ import annotations

import hashlib
import math

import numpy as np

import sim

N_DIRS = 16          # action movement directions
OBS_DIRS = 8         # polar histogram directions
OBS_RINGS = 2        # near / far
VISION = 1200.0      # how far the bot perceives (world units)
RING_EDGE = VISION / OBS_RINGS
PERSONALITY_DIM = 4  # [w_mass, w_kill, w_death, w_survive]
AIM_DIST = 400.0     # how far ahead the chosen direction aims the cursor

# observation segment sizes, in order
_SEG = [
    ("self", 6),
    ("food", OBS_DIRS * OBS_RINGS),
    ("smaller", OBS_DIRS * OBS_RINGS),
    ("bigger", OBS_DIRS * OBS_RINGS),
    ("virus", OBS_DIRS * 1),
    ("mother", OBS_DIRS * 1),
    ("personality", PERSONALITY_DIM),
]
OBS_DIM = sum(n for _, n in _SEG)
ACTION_NVEC = [N_DIRS, 2]

_W = sim.CONFIG["world"]


def interface_hash() -> str:
    """Fingerprint of the obs/action contract. Mismatch with policy.json => HARD
    incompatible (must retrain). Bump trivially by changing any constant above."""
    spec = {
        "obs_dim": OBS_DIM,
        "segments": _SEG,
        "n_dirs": N_DIRS,
        "obs_dirs": OBS_DIRS,
        "obs_rings": OBS_RINGS,
        "vision": VISION,
        "action_nvec": ACTION_NVEC,
        "personality_dim": PERSONALITY_DIM,
    }
    return hashlib.sha256(repr(spec).encode()).hexdigest()[:16]


def _ego_summary(world: "sim.World", ego_id: str):
    """centroid, total mass, biggest mass, cell count for the ego player."""
    cx = cy = total = biggest = 0.0
    count = 0
    for c in world.cells:
        if c.owner_id != ego_id:
            continue
        cx += c.x
        cy += c.y
        total += c.mass
        biggest = max(biggest, c.mass)
        count += 1
    if count == 0:
        return None
    return cx / count, cy / count, total, biggest, count


def _polar_add(buf: np.ndarray, base: int, dx: float, dy: float, weight: float) -> None:
    """Accumulate a proximity weight into the right (direction, ring) bucket."""
    dist = math.hypot(dx, dy)
    if dist >= VISION:
        return
    ang = math.atan2(dy, dx) + math.pi  # [0, 2pi)
    d = int(ang / (2 * math.pi) * OBS_DIRS) % OBS_DIRS
    ring = min(OBS_RINGS - 1, int(dist / RING_EDGE))
    prox = 1.0 - dist / VISION
    buf[base + ring * OBS_DIRS + d] += weight * prox


def build_observation(world: "sim.World", ego_id: str, personality: np.ndarray) -> np.ndarray:
    obs = np.zeros(OBS_DIM, dtype=np.float32)
    summ = _ego_summary(world, ego_id)
    if summ is None:
        # dead: return zeros except personality (kept so the vector stays well-formed)
        obs[OBS_DIM - PERSONALITY_DIM:] = personality
        return obs
    cx, cy, total, biggest, count = summ

    # --- self segment (offset 0..5) ---
    obs[0] = math.log10(total + 1.0) / 4.0           # mass, log-compressed
    obs[1] = min(count / sim.CONFIG["player"]["maxCells"], 1.0)
    obs[2] = min(cx / VISION, 1.0)                    # dist to left wall
    obs[3] = min((_W["width"] - cx) / VISION, 1.0)    # right
    obs[4] = min(cy / VISION, 1.0)                    # top
    obs[5] = min((_W["height"] - cy) / VISION, 1.0)   # bottom

    off = {name: 0 for name, _ in _SEG}
    acc = 0
    for name, n in _SEG:
        off[name] = acc
        acc += n

    eat_ratio = sim.CONFIG["player"]["eatRatio"]

    # --- food histogram ---
    for f in world.food:
        _polar_add(obs, off["food"], f.x - cx, f.y - cy, 1.0)

    # --- opponent histograms (smaller = I can eat; bigger = can eat me) ---
    for c in world.cells:
        if c.owner_id == ego_id:
            continue
        dx, dy = c.x - cx, c.y - cy
        if biggest >= c.mass * eat_ratio:
            _polar_add(obs, off["smaller"], dx, dy, 1.0)
        elif c.mass >= biggest * eat_ratio:
            _polar_add(obs, off["bigger"], dx, dy, 1.0)

    # virus / mother channels stay zero in v0.7.0 (reserved).

    # --- personality (tail) ---
    obs[off["personality"]: off["personality"] + PERSONALITY_DIM] = personality
    return obs


def action_to_input(world: "sim.World", ego_id: str, action) -> None:
    """Apply a MultiDiscrete action: aim the cursor in the chosen direction and
    optionally request a split. Mirrors how a human's mouse+spacebar drive a cell."""
    summ = _ego_summary(world, ego_id)
    if summ is None:
        return
    cx, cy, _total, _biggest, _count = summ
    dir_idx = int(action[0])
    do_split = int(action[1]) == 1
    ang = (dir_idx / N_DIRS) * 2 * math.pi
    world.set_input(ego_id, cx + math.cos(ang) * AIM_DIST, cy + math.sin(ang) * AIM_DIST)
    if do_split:
        world.request_split(ego_id)
