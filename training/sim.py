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
    # Mother-spawned food drifts then friction-settles and is TRANSIENT (removed when eaten, not
    # respawned). Base field food leaves these at their defaults (vx=vy=0 -> never drifts;
    # transient=False -> respawns in place). `source` is the minting Mother for counted pellets
    # (so its spawnedFood cap can be decremented on eat), None for uncounted bonus pellets.
    vx: float = 0.0
    vy: float = 0.0
    friction: float = 0.0
    transient: bool = False
    source: Optional["Mother"] = None


@dataclass
class Virus:
    """Static hazard/opportunity. A cell with mass >= virus.popThreshold that overlaps a
    virus POPS: it gains the virus's mass but shatters into many small (vulnerable) pieces.
    vx/vy exist for parity with world.ts (fed viruses shoot) but stay 0 here — the feeding
    mechanic needs ejected blobs, which aren't ported yet."""
    x: float
    y: float
    vx: float = 0.0
    vy: float = 0.0


@dataclass
class Mother:
    """Size-conditional hazard/opportunity, mirroring world.ts Mother. Three regimes for a
    cell of mass m whose CENTER is within the mother's (effective) radius:
      m >= popThreshold_eff  -> the cell POPS for the mother's FULL effective mass (a boost,
                                but it shatters into vulnerable pieces) and the mother respawns;
      m <  consumeThreshold  -> the mother EATS the cell (death), storing part of its mass;
      in between             -> the cell sits harmlessly.
    Both thresholds scale with the mother's effective mass (mass + consumedMass*factor), which
    grows as it eats cells and DRAINS as it mints bonus food (motherSpawnFood, now ported — E34 —
    so training reproduces the deploy food LURE that tempts foragers into the maw). spawn_timer
    counts down to the next food burst; spawned_food is the per-mother live-pellet count (capped).
    spawn_timer defaults to a FULL interval (matching spawn_mother / world.ts spawnMother) so a
    freshly-built mother doesn't mint on tick 1."""
    x: float
    y: float
    consumed_mass: float = 0.0
    spawn_timer: float = CONFIG["mother"]["spawnInterval"]
    spawned_food: int = 0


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
    viruses: list = field(default_factory=list)
    mothers: list = field(default_factory=list)
    bonus_food_count: int = 0  # live uncounted mother bonus pellets (mirrors world.ts bonusFoodCount)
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

    def spawn_virus(self) -> "Virus":
        """Mirror world.ts spawnVirus: random position inside a 150px margin."""
        margin = 150
        return Virus(
            margin + self._rng.random() * (_W["width"] - 2 * margin),
            margin + self._rng.random() * (_W["height"] - 2 * margin),
        )

    def spawn_virus_field(self, count: Optional[int] = None) -> None:
        n = CONFIG["virus"]["count"] if count is None else count
        for _ in range(n):
            self.viruses.append(self.spawn_virus())

    def spawn_mother(self) -> "Mother":
        """Mirror world.ts spawnMother: random position inside a 300px margin, empty pool."""
        margin = 300
        return Mother(
            margin + self._rng.random() * (_W["width"] - 2 * margin),
            margin + self._rng.random() * (_W["height"] - 2 * margin),
            consumed_mass=0.0,
            spawn_timer=CONFIG["mother"]["spawnInterval"],
            spawned_food=0,
        )

    def spawn_mother_field(self, count: Optional[int] = None) -> None:
        n = CONFIG["mother"]["count"] if count is None else count
        for _ in range(n):
            self.mothers.append(self.spawn_mother())

    def mother_effective_mass(self, m: "Mother") -> float:
        """Mirror world.ts motherEffectiveMass: size grows linearly with the consumed pool."""
        mcfg = CONFIG["mother"]
        return mcfg["mass"] + m.consumed_mass * mcfg["consumedSizeFactor"]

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

        # virus drift (mirrors world.ts: fed viruses shoot, then friction-settle). vx/vy are
        # 0 unless fed, and feeding needs ejected blobs (not ported) — so this is a no-op now
        # but kept in the right place so enabling blobs later is a localized change.
        vfric = CONFIG["virus"]["friction"]
        for v in self.viruses:
            v.x += v.vx * self._dt
            v.y += v.vy * self._dt
            v.vx *= vfric
            v.vy *= vfric
            if abs(v.vx) < 1:
                v.vx = 0.0
            if abs(v.vy) < 1:
                v.vy = 0.0
            v.x = _clamp(v.x, 0.0, _W["width"])
            v.y = _clamp(v.y, 0.0, _W["height"])

        # mother bonus-food economy (mirrors world.ts step: spawn-timer then drift). This is the
        # LURE — food minted at the mother, launched outward, friction-settling into a halo that
        # tempts foragers toward (and into) the deadly body. Ported so the policy can LEARN to
        # resist it (E33/E34); world.ts blob-feeding of viruses stays out of scope.
        mcfg = CONFIG["mother"]
        for m in self.mothers:
            m.spawn_timer -= self._tick_ms
            if m.spawn_timer <= 0:
                self._mother_spawn_food(m)
                m.spawn_timer = mcfg["spawnInterval"]

        # food drift + friction-settle (mirrors world.ts). Base field food has vx=vy=0 and is
        # skipped, so this is a no-op until a mother mints moving food.
        for f in self.food:
            if f.vx == 0.0 and f.vy == 0.0:
                continue
            f.x += f.vx * self._dt
            f.y += f.vy * self._dt
            f.vx *= f.friction
            f.vy *= f.friction
            if f.vx * f.vx + f.vy * f.vy < 100:
                f.vx = 0.0
                f.vy = 0.0
            if f.x <= 0:
                f.x = 0.0
                f.vx = 0.0
                f.vy = 0.0
            elif f.x >= _W["width"]:
                f.x = _W["width"]
                f.vx = 0.0
                f.vy = 0.0
            if f.y <= 0:
                f.y = 0.0
                f.vx = 0.0
                f.vy = 0.0
            elif f.y >= _W["height"]:
                f.y = _W["height"]
                f.vx = 0.0
                f.vy = 0.0

        # (blobs / virus blob-feeding / respawn queues / grids: still out of scope)

        self._repel_siblings(now)
        self._eat_food()
        self._eat_mothers(now, events)       # world.ts order: eatMothers before handleVirusCollisions
        self._handle_virus_collisions(now)   # world.ts order: after eat-food, before merge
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
        # base food respawns in place (matches world.ts non-transient path); TRANSIENT mother food
        # is removed instead (mirrors world.ts eatFood x=-1 + sweepEatenFood counter-decrement).
        # Base food keeps calling rng in eat order exactly as before, so the (mother-free) golden
        # trajectory is byte-identical; transient food makes no rng call.
        removed_transient = False
        for idx in eaten:
            f = self.food[idx]
            if f.transient:
                if f.source is not None:
                    f.source.spawned_food = max(0, f.source.spawned_food - 1)
                else:
                    self.bonus_food_count = max(0, self.bonus_food_count - 1)
                f.x = -1.0
                removed_transient = True
            else:
                f.x = self._rng.random() * w
                f.y = self._rng.random() * h
        if removed_transient:
            self.food = [f for f in self.food if f.x >= 0.0]

    def _random_food_friction(self) -> float:
        mcfg = CONFIG["mother"]
        lo = mcfg["foodFrictionMin"]
        hi = mcfg["foodFrictionMax"]
        return lo + self._rng.random() * (hi - lo)

    def _mint_mother_food(self, m: "Mother", speed: float, counted: bool) -> None:
        """Mirror world.ts mintMotherFood: a transient pellet launched from the mother at a random
        angle. `counted` pellets carry the mother as `source` (capped by maxSpawnedFood); bonus
        pellets are uncounted (capped globally by bonus_food_count). Color is not modelled (the sim
        has no color), so this makes one fewer rng call than world.ts — mother-food positions are
        deliberately NOT frame-parity with deploy (the golden trajectory has no mothers); only the
        LURE existing matters for training."""
        angle = self._rng.random() * math.pi * 2
        friction = self._random_food_friction()
        self.food.append(
            Food(
                m.x,
                m.y,
                math.cos(angle) * speed,
                math.sin(angle) * speed,
                friction,
                True,
                m if counted else None,
            )
        )
        if not counted:
            self.bonus_food_count += 1

    def _mother_spawn_food(self, m: "Mother") -> None:
        """Mirror world.ts motherSpawnFood: emit foodPerSpawn base pellets (capped per-mother) plus
        a consumedMass-driven burst of bonus pellets, draining the pool so the mother shrinks back."""
        mcfg = CONFIG["mother"]
        base_r = radius_of(mcfg["mass"])
        eff_r = radius_of(self.mother_effective_mass(m))
        speed = mcfg["foodInitialVelocity"] * (eff_r / base_r)
        for _ in range(mcfg["foodPerSpawn"]):
            if m.spawned_food >= mcfg["maxSpawnedFood"]:
                break
            self._mint_mother_food(m, speed, True)
            m.spawned_food += 1
        bonus = int(m.consumed_mass * mcfg["foodPerConsumedMass"])  # int() == Math.floor for >=0
        if bonus < 1 and m.consumed_mass > 0:
            bonus = 1
        if bonus > 0:
            m.consumed_mass = max(0.0, m.consumed_mass - bonus * mcfg["foodMassCost"])
            for _ in range(bonus):
                if self.bonus_food_count >= mcfg["maxTotalBonusFood"]:
                    break
                self._mint_mother_food(m, speed, False)

    def _eat_mothers(self, now: float, events: list) -> None:
        """Mirror world.ts eatMothers. For each mother, scan cells whose CENTER is inside the
        mother's effective radius:
          mass >= popThreshold_eff  -> _pop_cell(+effMass) boost, the mother respawns, stop;
          mass <  consumeThreshold  -> the mother eats the cell (death), consumedMass grows;
          in between                -> harmless, left in place.
        Thresholds scale with the effective mass. No new reward term: a pop is +effMass mass and
        a consume is a death, so existing delta_mass / death rewards drive the pop/eat/avoid
        conditional (it must EMERGE — see E25/E29)."""
        mcfg = CONFIG["mother"]
        base_mass = mcfg["mass"]
        pop_ratio = mcfg["popThreshold"]
        consume_ratio = mcfg["consumeMassRatio"]
        convert_rate = mcfg["consumeConvertRate"]
        # iterate mothers backwards to mirror world.ts (a pop replaces the mother in place)
        for mi in range(len(self.mothers) - 1, -1, -1):
            m = self.mothers[mi]
            eff_mass = self.mother_effective_mass(m)
            mr = radius_of(eff_mass)
            mr_sq = mr * mr
            consume_threshold = consume_ratio * eff_mass
            pop_threshold = pop_ratio * (eff_mass / base_mass)
            # iterate cells backwards: _pop_cell appends, a consume removes (splice-safety)
            for ci in range(len(self.cells) - 1, -1, -1):
                c = self.cells[ci]
                dx = c.x - m.x
                dy = c.y - m.y
                if dx * dx + dy * dy > mr_sq:
                    continue
                if c.mass >= pop_threshold:
                    self._pop_cell(c, eff_mass, now)
                    self.mothers[mi] = self.spawn_mother()
                    break
                elif c.mass < consume_threshold:
                    m.consumed_mass += c.mass * convert_rate
                    self.cells.pop(ci)
                    self._check_death(c.owner_id, "Mother", events)

    def _handle_virus_collisions(self, now: float) -> None:
        """Mirror world.ts handleVirusCollisions: a cell with mass >= popThreshold whose body
        engulfs a virus pops (gains virus.mass, shatters) and the virus respawns elsewhere."""
        vcfg = CONFIG["virus"]
        pop_threshold = vcfg["popThreshold"]
        virus_mass = vcfg["mass"]
        vr = radius_of(virus_mass)
        # iterate cells backwards (pop_cell appends new cells; don't re-scan them this tick)
        for i in range(len(self.cells) - 1, -1, -1):
            c = self.cells[i]
            if c.mass < pop_threshold:
                continue
            cr = radius_of(c.mass)
            limit = cr - vr * 0.5
            if limit <= 0:
                continue
            limit_sq = limit * limit
            hit_idx = -1
            for vi, v in enumerate(self.viruses):
                dx = c.x - v.x
                dy = c.y - v.y
                if dx * dx + dy * dy <= limit_sq:
                    hit_idx = vi
                    break
            if hit_idx >= 0:
                self._pop_cell(c, virus_mass, now)
                self.viruses.pop(hit_idx)
                self.viruses.append(self.spawn_virus())

    def _pop_cell(self, c: Cell, added_mass: float, now: float) -> None:
        """Mirror world.ts popCell: split c (plus the absorbed mass) into up to 8 equal pieces
        flung outward. If the owner is already at the cell cap, just absorb the mass."""
        own_count = sum(1 for x in self.cells if x.owner_id == c.owner_id)
        free_slots = _P["maxCells"] - own_count
        if free_slots <= 0:
            c.mass += added_mass
            return
        pieces = min(free_slots + 1, 8)
        piece_mass = (c.mass + added_mass) / pieces
        c.mass = piece_mass
        c.merge_at = now + _P["mergeCooldownBase"]
        for i in range(1, pieces):
            angle = (i / pieces) * math.pi * 2
            self.cells.append(
                Cell(
                    self._new_cell_id(),
                    c.owner_id,
                    c.x,
                    c.y,
                    piece_mass,
                    math.cos(angle) * 800,   # literal mirrors world.ts popCell (not a config knob)
                    math.sin(angle) * 800,
                    now + _P["mergeCooldownBase"],
                    c.raged,
                )
            )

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
