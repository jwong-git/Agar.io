"""Pure-Python port of server/world.ts (v0.7.0 SCOPED core).

This is the "practice arena" the bot trains in. It must obey the SAME physics rules
as world.ts, or the bot learns a different game than it plays (the #1 risk — see
docs/v0.7-rl-bots-plan.md). To make staying in sync easy, this mirrors world.ts:
same function names, same per-tick order, same formulas.

Scope for v0.7.0 (matches the bot's perception): move, walls, eat food, eat
opponents, split, merge, decay. DISABLED here: viruses, mothers, eject/blobs, and
all four powerups. Re-enable later by porting the matching world.ts systems.

Numbers come from config.generated.json (emitted from shared/config.ts — the single
source of truth). Never hardcode tunables here.

Stdlib only: the per-worker env step in SB3 is a plain Python loop, so numpy buys
nothing here and pure Python lets us run + verify on any Python. (Optimize later if
the sim becomes the throughput bottleneck — it isn't yet.)
"""
from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

_CFG_PATH = Path(__file__).with_name("config.generated.json")


def load_config() -> dict:
    with open(_CFG_PATH, "r", encoding="utf-8") as fh:
        return json.load(fh)["config"]


CONFIG = load_config()
_P = CONFIG["player"]
_W = CONFIG["world"]
_FOOD = CONFIG["food"]
RADIUS_SCALE = CONFIG["radiusScale"]
TICK_RATE = CONFIG["tickRate"]


# ---- shared/math.ts equivalents ----------------------------------------------
def radius_of(mass: float) -> float:
    return math.sqrt(mass) * RADIUS_SCALE


def speed_of(mass: float) -> float:
    r = radius_of(mass)
    return _P["baseSpeed"] / math.sqrt(r)


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


@dataclass
class Cell:
    id: str
    owner_id: str
    x: float
    y: float
    mass: float
    vx: float = 0.0
    vy: float = 0.0
    merge_at: float = 0.0
    raged: bool = False


@dataclass
class Food:
    x: float
    y: float


@dataclass
class Player:
    id: str
    target_x: float = 0.0
    target_y: float = 0.0
    split_wanted: bool = False


@dataclass
class World:
    """Deterministic given (seed, config, input). Mirrors world.ts step order."""

    seed: int = 0
    players: dict = field(default_factory=dict)
    cells: list = field(default_factory=list)
    food: list = field(default_factory=list)
    now: float = 0.0

    def __post_init__(self) -> None:
        self._rng = random.Random(self.seed)
        self._tick_ms = 1000.0 / TICK_RATE
        self._dt = 1.0 / TICK_RATE
        self._next_cell_id = 1

    # ---- setup ---------------------------------------------------------------
    def spawn_food_field(self, count: Optional[int] = None) -> None:
        n = _FOOD["count"] if count is None else count
        for _ in range(n):
            self.food.append(Food(self._rng.random() * _W["width"], self._rng.random() * _W["height"]))

    def _new_cell_id(self) -> str:
        cid = f"c{self._next_cell_id}"
        self._next_cell_id += 1
        return cid

    def add_player(self, pid: str) -> Player:
        p = self.players.get(pid)
        if p is None:
            p = Player(pid)
            self.players[pid] = p
        return p

    def remove_player(self, pid: str) -> None:
        self.cells = [c for c in self.cells if c.owner_id != pid]
        self.players.pop(pid, None)

    def spawn_player_cells(self, pid: str, x: Optional[float] = None, y: Optional[float] = None) -> None:
        p = self.players.get(pid)
        if p is None:
            return
        self.cells = [c for c in self.cells if c.owner_id != pid]
        margin = 200
        px = (margin + self._rng.random() * (_W["width"] - 2 * margin)) if x is None else x
        py = (margin + self._rng.random() * (_W["height"] - 2 * margin)) if y is None else y
        self.cells.append(Cell(self._new_cell_id(), pid, px, py, _P["startMass"]))
        p.target_x = px
        p.target_y = py

    def set_input(self, pid: str, target_x: float, target_y: float) -> None:
        p = self.players.get(pid)
        if p:
            p.target_x = target_x
            p.target_y = target_y

    def request_split(self, pid: str) -> None:
        p = self.players.get(pid)
        if p:
            p.split_wanted = True

    # ---- the tick (enabled systems only, in world.ts order) ------------------
    def step(self) -> list:
        events: list = []
        self.now += self._tick_ms
        now = self.now

        for p in self.players.values():
            if p.split_wanted:
                self._do_split(p, now)
                p.split_wanted = False
            # eject disabled in v0.7.0 scope

        for c in self.cells:
            self._move_cell(c, now)

        # (blobs / viruses / mothers / food-movement / respawn queues / grids:
        #  disabled — empty in this scope)

        self._repel_siblings(now)
        self._eat_food()
        self._merge_siblings(now)
        events.extend(self._eat_opponents())

        rate = _P["decayRate"]
        for c in self.cells:
            c.mass *= 1 - rate * self._dt
            if c.mass < _P["minMass"]:
                c.mass = _P["minMass"]

        return events

    def _check_death(self, owner_id: str, killed_by: Optional[str], events: list) -> None:
        if not any(c.owner_id == owner_id for c in self.cells):
            events.append({"type": "death", "playerId": owner_id, "killedBy": killed_by})

    def _move_cell(self, c: Cell, now: float) -> None:
        c.x += c.vx * self._dt
        c.y += c.vy * self._dt
        c.vx *= _P["splitFriction"]
        c.vy *= _P["splitFriction"]
        if abs(c.vx) < 1:
            c.vx = 0.0
        if abs(c.vy) < 1:
            c.vy = 0.0

        owner = self.players.get(c.owner_id)
        if owner is None:
            return
        dx = owner.target_x - c.x
        dy = owner.target_y - c.y
        dist = math.hypot(dx, dy)
        if dist > 1:
            speed = speed_of(c.mass)
            step = min(speed * self._dt, dist)
            c.x += (dx / dist) * step
            c.y += (dy / dist) * step

        r = radius_of(c.mass)
        c.x = _clamp(c.x, r, _W["width"] - r)
        c.y = _clamp(c.y, r, _W["height"] - r)

    def _repel_siblings(self, now: float) -> None:
        by_owner: dict = {}
        for c in self.cells:
            by_owner.setdefault(c.owner_id, []).append(c)
        for own in by_owner.values():
            for i in range(len(own)):
                a = own[i]
                ar = radius_of(a.mass)
                for j in range(i + 1, len(own)):
                    b = own[j]
                    either_raged = a.raged or b.raged
                    if not either_raged and now >= a.merge_at and now >= b.merge_at:
                        continue
                    br = radius_of(b.mass)
                    dx = b.x - a.x
                    dy = b.y - a.y
                    d = math.hypot(dx, dy)
                    min_d = ar + br
                    if d >= min_d:
                        continue
                    overlap = min_d - d
                    ux = dx / d if d > 0 else 1.0
                    uy = dy / d if d > 0 else 0.0
                    total = a.mass + b.mass
                    push_a = (b.mass / total) * overlap
                    push_b = (a.mass / total) * overlap
                    a.x -= ux * push_a
                    a.y -= uy * push_a
                    b.x += ux * push_b
                    b.y += uy * push_b

    def _eat_food(self) -> None:
        food_mass = _FOOD["mass"]
        w = _W["width"]
        h = _W["height"]
        # world.ts rebuilds the food grid once per tick, so a pellet eaten (and
        # respawned) by cell A is NOT re-findable by cell B in the same tick. We
        # mirror that: a pellet is eaten at most once per tick, respawned after.
        eaten: list = []
        eaten_set: set = set()
        for c in self.cells:
            r = radius_of(c.mass)
            r_sq = r * r
            for idx, f in enumerate(self.food):
                if idx in eaten_set:
                    continue
                dx = f.x - c.x
                dy = f.y - c.y
                if dx * dx + dy * dy <= r_sq:
                    c.mass += food_mass
                    eaten_set.add(idx)
                    eaten.append(idx)
        # base food respawns in place (matches world.ts non-transient path).
        for idx in eaten:
            self.food[idx].x = self._rng.random() * w
            self.food[idx].y = self._rng.random() * h

    def _do_split(self, player: Player, now: float) -> None:
        own = [c for c in self.cells if c.owner_id == player.id]
        if not own or len(own) >= _P["maxCells"]:
            return
        own.sort(key=lambda c: c.mass, reverse=True)
        total = len(own)
        for c in own:
            if total >= _P["maxCells"]:
                break
            if c.mass < _P["splitMinMass"]:
                continue
            dx = player.target_x - c.x
            dy = player.target_y - c.y
            dist = math.hypot(dx, dy) or 1.0
            ux = dx / dist
            uy = dy / dist
            new_mass = c.mass / 2
            c.mass = new_mass
            cooldown = _P["mergeCooldownBase"] + new_mass * _P["mergeCooldownPerMass"]
            c.merge_at = now + cooldown
            self.cells.append(
                Cell(
                    self._new_cell_id(),
                    c.owner_id,
                    c.x,
                    c.y,
                    new_mass,
                    ux * _P["splitVelocity"],
                    uy * _P["splitVelocity"],
                    now + cooldown,
                    c.raged,
                )
            )
            total += 1

    def _merge_siblings(self, now: float) -> None:
        changed = True
        while changed:
            changed = False
            for i in range(len(self.cells)):
                a = self.cells[i]
                if now < a.merge_at or a.raged:
                    continue
                for j in range(i + 1, len(self.cells)):
                    b = self.cells[j]
                    if b.owner_id != a.owner_id or now < b.merge_at or b.raged:
                        continue
                    ar = radius_of(a.mass)
                    br = radius_of(b.mass)
                    dx = a.x - b.x
                    dy = a.y - b.y
                    limit = max(ar, br)
                    if dx * dx + dy * dy < limit * limit:
                        survivor_idx = i if a.mass >= b.mass else j
                        victim_idx = j if a.mass >= b.mass else i
                        self.cells[survivor_idx].mass += self.cells[victim_idx].mass
                        self.cells.pop(victim_idx)
                        changed = True
                        break
                if changed:
                    break

    def _eat_opponents(self) -> list:
        events: list = []
        eat_ratio = _P["eatRatio"]
        i = len(self.cells) - 1
        while i >= 0:
            victim = self.cells[i]
            for predator in self.cells:
                if predator is victim or predator.owner_id == victim.owner_id:
                    continue
                if predator.mass < victim.mass * eat_ratio:
                    continue
                pr = radius_of(predator.mass)
                dx = predator.x - victim.x
                dy = predator.y - victim.y
                if dx * dx + dy * dy < pr * pr:
                    predator.mass += victim.mass
                    self.cells.pop(i)
                    self._check_death(victim.owner_id, predator.owner_id, events)
                    break
            i -= 1
        return events
