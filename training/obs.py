"""Observation + action encoding — the bot's "eyes" and "hands".

This is the INTERFACE between the brain and the game, and it is versioned: its layout
is hashed into policy.json (the "interface hash"). If you change anything here — the
channels, ring/direction counts, the action shape — the hash changes and old brains are
rejected as incompatible (a HARD retrain). See docs/v0.7-rl-bots-plan.md.

v0.8.0 AFFORDANCE layout (egocentric, normalized by config so map-size changes stay soft).
We encode what a thing DOES to the ego (its affordance), not its concrete type — so a new
item type later maps onto an existing channel with NO hash bump. All spatial channels are
8-direction x 2-ring polar histograms unless noted.
  self (10)       : log-mass, cell-count, dist to L/R/T/B walls, + 4 buff-remaining scalars
                    (raged, speed, antiAging, magnet) — zeros until powerups are simulated
  resource (8x2)  : things to eat to grow, no risk — food (+ ejected blobs once ported)
  prey     (8x2)  : opponent cells I can eat
  threat   (8x2)  : opponent cells that can eat me (also the SAFETY signal for boost-pop)
  boostpop (8x2)  : viruses/mothers I'm eligible to POP for a mass boost (risk = fragmenting)
  hazard   (8x2)  : things that will eat/hurt me — a mother below my pop size (explosive later)
  pickup   (8x2)  : beneficial buff pickups (speedCell/antiAging/magnet) — zeros until ported
  reserved (8x1)  : zeros — hedge slot for a future, not-yet-imagined affordance class
  personality (4) : the reward weights, so the shared brain knows "who it is"
  --------------------------------------------------------------------
  total = 10 + 16 + 16 + 16 + 16 + 16 + 16 + 8 + 4 = 118

This phase (virus+mother) populates boostpop + hazard; resource/prey/threat/self/personality
carry the same info as the v0.7 food/smaller/bigger/self layout so behavior is recoverable.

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
BUFF_DIM = 4         # self-buff remaining scalars: raged, speed, antiAging, magnet
SELF_DIM = 6 + BUFF_DIM  # base self (6) + buff scalars (4)
AIM_DIST = 400.0     # how far ahead the chosen direction aims the cursor

# observation segment sizes, in order (AFFORDANCE channels — see module docstring)
_SEG = [
    ("self", SELF_DIM),
    ("resource", OBS_DIRS * OBS_RINGS),
    ("prey", OBS_DIRS * OBS_RINGS),
    ("threat", OBS_DIRS * OBS_RINGS),
    ("boostpop", OBS_DIRS * OBS_RINGS),
    ("hazard", OBS_DIRS * OBS_RINGS),
    ("pickup", OBS_DIRS * OBS_RINGS),
    ("reserved", OBS_DIRS * 1),
    ("personality", PERSONALITY_DIM),
]
OBS_DIM = sum(n for _, n in _SEG)
ACTION_NVEC = [N_DIRS, 2]

# module-level segment offsets (build_observation recomputes its own; these are for the
# mirror helpers + tests that need to index a channel without rebuilding the map).
_OFF = {}
_acc = 0
for _name, _n in _SEG:
    _OFF[_name] = _acc
    _acc += _n

_W = sim.CONFIG["world"]


# ---- symmetry augmentation (training-only; does NOT change the obs contract/hash) --------
# A horizontal world-flip (x -> -x) that lets us train on random mirror images so the policy
# cannot settle into a spurious left/right heading bias (E37 leftward drift). mirror is an
# involution; env.py flips the obs the policy sees and un-flips the action it returns, leaving
# sim.World untouched. Direction-bucket math is verified against a physically-mirrored world
# in tests/test_parity.py::test_mirror_obs_matches_flipped_world.
def mirror_action_dir(dir_idx: int) -> int:
    """Left-right mirror of an action movement bucket: dir=0 (right) <-> N_DIRS/2 (left)."""
    return (N_DIRS // 2 - int(dir_idx)) % N_DIRS


def mirror_observation(obs):
    """Horizontally-mirrored copy of an observation (as if x -> -x everywhere)."""
    m = obs.copy()
    m[2], m[3] = obs[3], obs[2]  # swap left/right wall distances; top/bottom/self unchanged
    # bucket d reflects across the y-axis to (OBS_DIRS//2 - 1 - d) mod OBS_DIRS. The -1 is not a
    # typo: with the _polar_add convention ang = atan2(dy,dx)+pi, the vertical axis lands so that
    # e.g. d4 (upper-right) -> d7 (upper-left), d1 -> d2. Verified in test_mirror_obs.
    k = OBS_DIRS // 2 - 1
    for name, n in _SEG:
        if name in ("self", "personality"):
            continue
        base = _OFF[name]
        for r in range(n // OBS_DIRS):  # 2 rings for the 16-wide channels, 1 for reserved
            rb = base + r * OBS_DIRS
            src = [obs[rb + d] for d in range(OBS_DIRS)]
            for d in range(OBS_DIRS):
                m[rb + d] = src[(k - d) % OBS_DIRS]
    return m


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

    # --- self segment (offset 0..9) ---
    obs[0] = math.log10(total + 1.0) / 4.0           # mass, log-compressed
    obs[1] = min(count / sim.CONFIG["player"]["maxCells"], 1.0)
    obs[2] = min(cx / VISION, 1.0)                    # dist to left wall
    obs[3] = min((_W["width"] - cx) / VISION, 1.0)    # right
    obs[4] = min(cy / VISION, 1.0)                    # top
    obs[5] = min((_W["height"] - cy) / VISION, 1.0)   # bottom
    # obs[6..9] = buff-remaining scalars (raged, speed, antiAging, magnet): zero until the
    # sim models powerups. Reserved now so enabling them later is a SOFT change.

    off = {name: 0 for name, _ in _SEG}
    acc = 0
    for name, n in _SEG:
        off[name] = acc
        acc += n

    eat_ratio = sim.CONFIG["player"]["eatRatio"]

    # --- resource histogram (food now; ejected blobs once ported) ---
    for f in world.food:
        _polar_add(obs, off["resource"], f.x - cx, f.y - cy, 1.0)

    # --- opponent histograms (prey = I can eat; threat = can eat me) ---
    for c in world.cells:
        if c.owner_id == ego_id:
            continue
        dx, dy = c.x - cx, c.y - cy
        if biggest >= c.mass * eat_ratio:
            _polar_add(obs, off["prey"], dx, dy, 1.0)
        elif c.mass >= biggest * eat_ratio:
            _polar_add(obs, off["threat"], dx, dy, 1.0)

    # --- boost-pop: viruses (and mothers, later) I'm big enough to POP for a mass boost ---
    # A virus only interacts with a cell whose mass >= popThreshold (world.ts skips smaller
    # cells), so it's invisible — neither boost nor hazard — until the ego can actually pop it.
    # The pop/avoid decision is left to the policy (mass-gain reward vs. fragmentation→death).
    virus_pop = sim.CONFIG["virus"]["popThreshold"]
    if biggest >= virus_pop:
        for v in world.viruses:
            _polar_add(obs, off["boostpop"], v.x - cx, v.y - cy, 1.0)

    # --- mothers: size-conditional BOOST (poppable) or HAZARD (eats me) ---
    # Same 3-regime split as world.ts eatMothers, evaluated against the ego's biggest cell:
    #   biggest >= pop_threshold_eff -> boostpop (I can pop it for its full effective mass);
    #   biggest <  consume_threshold -> hazard   (it will eat my cells below that mass -> death);
    #   in between                   -> harmless, shown in NEITHER channel (the middle regime).
    # Thresholds scale with the mother's effective mass (grows as it consumes cells). The
    # pop/eat/avoid decision is the policy's — no hardcoded rule (replaces the bot.ts E4 hack).
    mcfg = sim.CONFIG["mother"]
    m_base = mcfg["mass"]
    m_pop_ratio = mcfg["popThreshold"]
    m_consume_ratio = mcfg["consumeMassRatio"]
    for m in world.mothers:
        eff = world.mother_effective_mass(m)
        pop_thresh = m_pop_ratio * (eff / m_base)
        consume_thresh = m_consume_ratio * eff
        if biggest >= pop_thresh:
            _polar_add(obs, off["boostpop"], m.x - cx, m.y - cy, 1.0)
        elif biggest < consume_thresh:
            _polar_add(obs, off["hazard"], m.x - cx, m.y - cy, 1.0)

    # pickup / reserved channels stay zero until powerups are simulated.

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
