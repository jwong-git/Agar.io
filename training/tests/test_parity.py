"""Golden parity test: sim.py must reproduce world.ts.

Loads training/tests/golden_trajectory.json (dumped by server/world.golden.ts via the
REAL engine), replays the identical initial state + inputs through sim.py, and asserts
the per-step cell trajectories match. A failure means the bot would train on different
physics than it plays.

Run (regenerate the golden file first if world.ts changed):
    npx tsx server/world.golden.ts
    python training/tests/test_parity.py
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

# import sim.py from the parent training/ dir
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import sim  # noqa: E402

GOLDEN = Path(__file__).with_name("golden_trajectory.json")
EPS = 2e-4  # golden file is rounded to 4 decimals; allow last-ULP JS/Python drift


def snap(world: sim.World):
    rows = [
        (c.owner_id, round(c.x, 4), round(c.y, 4), round(c.mass, 4)) for c in world.cells
    ]
    # same sort key as world.golden.ts: ownerId asc, mass desc, x asc, y asc
    rows.sort(key=lambda r: (r[0], -r[3], r[1], r[2]))
    return rows


def test_trajectory_parity() -> None:
    data = json.loads(GOLDEN.read_text())
    steps = data["steps"]
    initial = data["initial"]
    actions = data["actions"]
    expected = data["trajectory"]

    world = sim.World(seed=123)
    # recreate the exact initial state (no food in this scenario).
    for init in initial:
        world.add_player(init["ownerId"])
        world.spawn_player_cells(init["ownerId"])
    for init in initial:
        cell = next(c for c in world.cells if c.owner_id == init["ownerId"])
        cell.x = init["x"]
        cell.y = init["y"]
        cell.mass = init["mass"]

    mismatches = 0
    first_bad = None
    for t in range(steps):
        act = actions[t]
        for pid, cmd in act.items():
            if pid not in world.players:
                continue
            world.set_input(pid, cmd["tx"], cmd["ty"])
            if cmd["split"]:
                world.request_split(pid)
        world.step()

        got = snap(world)
        want = [(r["ownerId"], r["x"], r["y"], r["mass"]) for r in expected[t]]

        ok = len(got) == len(want) and all(
            g[0] == w[0]
            and abs(g[1] - w[1]) < EPS
            and abs(g[2] - w[2]) < EPS
            and abs(g[3] - w[3]) < EPS
            for g, w in zip(got, want)
        )
        if not ok:
            mismatches += 1
            if first_bad is None:
                first_bad = (t, got, want)

    if mismatches:
        t, got, want = first_bad
        print(f"FAIL trajectory parity: {mismatches}/{steps} steps mismatched")
        print(f"  first mismatch at step {t}")
        print(f"    sim.py    : {got}")
        print(f"    world.ts  : {want}")
        sys.exit(1)
    print(f"PASS trajectory parity: {steps}/{steps} steps identical "
          f"(within {EPS}) — move/split/merge/repel/eat-opponent/decay/walls")


def test_food_eat() -> None:
    """Isolated check of the food-eat mechanic (excluded from the trajectory test
    because its respawn uses RNG). A cell sitting on a pellet should gain food.mass
    then decay one tick."""
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = 50.0
    world.set_input("P", 2500, 2500)  # aim at self → no movement
    world.food.append(sim.Food(2500.0, 2500.0))
    world.step()
    m = next(c for c in world.cells if c.owner_id == "P").mass
    food_mass = sim.CONFIG["food"]["mass"]
    # gained food_mass, then one tick of decay
    if not (50.0 + food_mass - 0.1 < m <= 50.0 + food_mass):
        print(f"FAIL food eat: mass {m}, expected ~{50.0 + food_mass}")
        sys.exit(1)
    print(f"PASS food eat: 50 -> {round(m, 4)} (+{food_mass} then decay)")


def test_virus_pop() -> None:
    """Isolated check of the virus pop mechanic (excluded from the golden trajectory because
    spawn uses RNG). A cell >= popThreshold sitting on a virus should shatter into 8 pieces
    whose total mass ≈ cell + virus.mass (minus one tick of decay), and the virus respawns
    (count unchanged)."""
    vcfg = sim.CONFIG["virus"]
    pcfg = sim.CONFIG["player"]
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = vcfg["popThreshold"] + 70.0  # safely above the pop threshold
    world.set_input("P", 2500, 2500)          # aim at self → no movement
    world.viruses.append(sim.Virus(2500.0, 2500.0))
    before_mass = cell.mass
    world.step()

    pieces = [c for c in world.cells if c.owner_id == "P"]
    expected_pieces = min((pcfg["maxCells"] - 1) + 1, 8)
    total = sum(c.mass for c in pieces)
    want_total = before_mass + vcfg["mass"]
    if len(pieces) != expected_pieces:
        print(f"FAIL virus pop: {len(pieces)} pieces, expected {expected_pieces}")
        sys.exit(1)
    # total mass = (cell+virus) minus exactly one tick of decay applied to each piece
    decayed = want_total * (1 - pcfg["decayRate"] * (1.0 / sim.TICK_RATE))
    if not (abs(total - decayed) < 1e-6):
        print(f"FAIL virus pop: total mass {total}, expected ~{decayed}")
        sys.exit(1)
    if len(world.viruses) != 1:
        print(f"FAIL virus pop: {len(world.viruses)} viruses, expected 1 (respawned)")
        sys.exit(1)
    print(f"PASS virus pop: 1 cell ({round(before_mass,1)}) on a virus -> {len(pieces)} pieces, "
          f"total {round(total,2)} (~{round(want_total,1)} pre-decay); virus respawned")


def test_virus_ignored_when_small() -> None:
    """A cell below popThreshold must NOT pop on a virus (world.ts skips it)."""
    vcfg = sim.CONFIG["virus"]
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = vcfg["popThreshold"] - 20.0   # below threshold
    world.set_input("P", 2500, 2500)
    world.viruses.append(sim.Virus(2500.0, 2500.0))
    world.step()
    n = len([c for c in world.cells if c.owner_id == "P"])
    if n != 1:
        print(f"FAIL virus-ignored: cell popped ({n} pieces) below popThreshold")
        sys.exit(1)
    print("PASS virus ignored when small: sub-threshold cell does not pop")


def test_mother_pop() -> None:
    """A cell >= the mother's effective pop threshold (400 at base) sitting on the mother
    should POP: shatter into pieces gaining the mother's full effective mass, and the mother
    respawns (count unchanged). Mirrors world.ts eatMothers -> popCell."""
    mcfg = sim.CONFIG["mother"]
    pcfg = sim.CONFIG["player"]
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = mcfg["popThreshold"] + 70.0   # base effMass=300 -> pop threshold 400; use 470
    world.set_input("P", 2500, 2500)           # aim at self → no movement
    world.mothers.append(sim.Mother(2500.0, 2500.0))
    before_mass = cell.mass
    eff_mass = mcfg["mass"]  # consumedMass 0 → effective mass = base
    world.step()

    pieces = [c for c in world.cells if c.owner_id == "P"]
    expected_pieces = min((pcfg["maxCells"] - 1) + 1, 8)
    total = sum(c.mass for c in pieces)
    want_total = before_mass + eff_mass
    decayed = want_total * (1 - pcfg["decayRate"] * (1.0 / sim.TICK_RATE))
    if len(pieces) != expected_pieces:
        print(f"FAIL mother pop: {len(pieces)} pieces, expected {expected_pieces}")
        sys.exit(1)
    if not (abs(total - decayed) < 1e-6):
        print(f"FAIL mother pop: total mass {total}, expected ~{decayed}")
        sys.exit(1)
    if len(world.mothers) != 1:
        print(f"FAIL mother pop: {len(world.mothers)} mothers, expected 1 (respawned)")
        sys.exit(1)
    print(f"PASS mother pop: 1 cell ({round(before_mass,1)}) on a mother -> {len(pieces)} pieces, "
          f"total {round(total,2)} (~{round(want_total,1)} pre-decay); mother respawned")


def test_mother_consume() -> None:
    """A cell below the mother's consume threshold (0.8*effMass = 240 at base) sitting on the
    mother should be EATEN: removed, a death event emitted, and the mother's consumedMass grows
    by mass*consumeConvertRate. Mirrors world.ts eatMothers consume branch."""
    mcfg = sim.CONFIG["mother"]
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = 100.0                          # below consume threshold 240
    world.set_input("P", 2500, 2500)
    m = sim.Mother(2500.0, 2500.0)
    world.mothers.append(m)
    events = world.step()

    survivors = [c for c in world.cells if c.owner_id == "P"]
    deaths = [e for e in events if e["type"] == "death" and e["playerId"] == "P"]
    want_consumed = 100.0 * mcfg["consumeConvertRate"]
    if survivors:
        print(f"FAIL mother consume: {len(survivors)} cells survived, expected 0 (eaten)")
        sys.exit(1)
    if not deaths or deaths[0]["killedBy"] != "Mother":
        print(f"FAIL mother consume: expected a death killedBy 'Mother', got {deaths}")
        sys.exit(1)
    if not (abs(m.consumed_mass - want_consumed) < 1e-6):
        print(f"FAIL mother consume: consumedMass {m.consumed_mass}, expected {want_consumed}")
        sys.exit(1)
    print(f"PASS mother consume: 100-mass cell eaten -> death (killedBy Mother), "
          f"consumedMass +{round(want_consumed,1)}")


def test_mother_sits_harmless() -> None:
    """A cell in the MIDDLE regime (consume threshold <= mass < pop threshold; 240..400 at base)
    must neither pop nor be eaten — it sits on the mother harmlessly."""
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = 320.0                          # between 240 (consume) and 400 (pop)
    world.set_input("P", 2500, 2500)
    m = sim.Mother(2500.0, 2500.0)
    world.mothers.append(m)
    events = world.step()

    survivors = [c for c in world.cells if c.owner_id == "P"]
    deaths = [e for e in events if e["type"] == "death" and e["playerId"] == "P"]
    if len(survivors) != 1:
        print(f"FAIL mother sits: {len(survivors)} cells, expected 1 (unchanged)")
        sys.exit(1)
    if deaths or m.consumed_mass != 0.0:
        print(f"FAIL mother sits: unexpected death/consume (deaths={deaths}, "
              f"consumed={m.consumed_mass})")
        sys.exit(1)
    print("PASS mother sits harmless: middle-regime cell neither pops nor is eaten")


def test_mother_food_spawn() -> None:
    """The mother mints its bonus-food LURE: foodPerSpawn base pellets + a consumedMass-driven
    burst, draining the pool. Pellets are transient and launched from the mother (near it after one
    tick). Mirrors world.ts motherSpawnFood/mintMotherFood (E34 — the temptation the policy must
    learn to resist)."""
    mcfg = sim.CONFIG["mother"]
    world = sim.World(seed=1)
    # spawn_timer 0 -> mints on the next step; consumed_mass 50 -> a bonus burst too.
    m = sim.Mother(2500.0, 2500.0, consumed_mass=50.0, spawn_timer=0.0)
    world.mothers.append(m)
    world.step()  # no cells, so nothing eats the minted food

    minted = world.food
    want_base = mcfg["foodPerSpawn"]
    want_bonus = max(1, int(50.0 * mcfg["foodPerConsumedMass"]))
    if len(minted) != want_base + want_bonus:
        print(f"FAIL mother food spawn: {len(minted)} pellets, expected {want_base + want_bonus}")
        sys.exit(1)
    if m.spawned_food != want_base or world.bonus_food_count != want_bonus:
        print(f"FAIL mother food spawn: spawnedFood {m.spawned_food}/{want_base}, "
              f"bonusFoodCount {world.bonus_food_count}/{want_bonus}")
        sys.exit(1)
    want_consumed = 50.0 - want_bonus * mcfg["foodMassCost"]
    if abs(m.consumed_mass - want_consumed) > 1e-9:
        print(f"FAIL mother food spawn: consumedMass {m.consumed_mass}, expected {want_consumed}")
        sys.exit(1)
    if not all(f.transient for f in minted):
        print("FAIL mother food spawn: some minted food is not transient")
        sys.exit(1)
    if not all(math.hypot(f.x - 2500.0, f.y - 2500.0) < 100.0 for f in minted):
        print("FAIL mother food spawn: minted food not near the mother after one tick")
        sys.exit(1)
    print(f"PASS mother food spawn: {want_base} base + {want_bonus} bonus pellets minted near the "
          f"mother, consumedMass 50->{round(want_consumed,1)}, all transient")


def test_mother_food_transient_eat() -> None:
    """Eating mother (transient) food REMOVES it and decrements the source's spawnedFood, while base
    food respawns in place. Mirrors world.ts eatFood + sweepEatenFood."""
    world = sim.World(seed=1)
    world.add_player("P")
    world.spawn_player_cells("P", 2500, 2500)
    cell = next(c for c in world.cells if c.owner_id == "P")
    cell.mass = 200.0
    world.set_input("P", 2500, 2500)  # aim at self -> no movement
    m = sim.Mother(2500.0, 2500.0)  # a source for the counted transient pellet (not in world.mothers)
    m.spawned_food = 1
    world.food.append(sim.Food(2500.0, 2500.0, transient=True, source=m))  # mother pellet on the cell
    world.food.append(sim.Food(2500.0, 2500.0))                            # base pellet on the cell
    world.step()

    transients = [f for f in world.food if f.transient]
    if transients:
        print(f"FAIL mother food eat: {len(transients)} transient pellets left, expected 0 (removed)")
        sys.exit(1)
    if len(world.food) != 1:
        print(f"FAIL mother food eat: {len(world.food)} food left, expected 1 (base respawned)")
        sys.exit(1)
    if m.spawned_food != 0:
        print(f"FAIL mother food eat: spawnedFood {m.spawned_food}, expected 0 (decremented on eat)")
        sys.exit(1)
    print("PASS mother food eat: transient pellet removed + spawnedFood decremented; base respawned")


def test_mirror_obs_matches_flipped_world() -> None:
    """mirror_observation(obs of a world) must equal the obs of the PHYSICALLY x-flipped world.
    This is the correctness guard for the E37 symmetry-augmentation retrain: if the index math
    is wrong, training on flips corrupts the obs instead of cancelling the left/right bias."""
    import numpy as np
    import obs as OBS

    W = sim.CONFIG["world"]["width"]
    world = sim.World(seed=7)
    world.add_player("ego")
    world.spawn_player_cells("ego", x=1500.0, y=2500.0)  # off-center -> asymmetric walls
    world.cells[-1].mass = 300.0                          # big: sees viruses / can pop a mother
    world.food.append(sim.Food(200.0, 2400.0))
    world.food.append(sim.Food(2600.0, 2700.0))
    world.add_player("opp")
    world.spawn_player_cells("opp", x=1900.0, y=2550.0)
    world.cells[-1].mass = 100.0                          # prey (ego can eat it)
    world.viruses.append(sim.Virus(1200.0, 2000.0))
    world.mothers.append(sim.Mother(1000.0, 3000.0, consumed_mass=0.0))

    pers = np.array([0.6, 0.5, 0.5, 0.5], dtype=np.float32)
    obs_a = OBS.build_observation(world, "ego", pers)

    for coll in (world.cells, world.food, world.viruses, world.mothers):
        for e in coll:
            e.x = W - e.x                                 # physically mirror the whole world
    obs_b = OBS.build_observation(world, "ego", pers)

    mirrored = OBS.mirror_observation(obs_a)
    max_diff = float(np.abs(mirrored - obs_b).max())
    assert np.allclose(mirrored, obs_b, atol=1e-5), f"mirror mismatch: max diff {max_diff}"
    assert not np.allclose(obs_a, obs_b), "world flip was a no-op — test isn't exercising the mirror"
    # action mirror is an involution and swaps right(0)<->left(N/2)
    assert OBS.mirror_action_dir(0) == OBS.N_DIRS // 2
    assert OBS.mirror_action_dir(OBS.mirror_action_dir(5)) == 5
    print("test_mirror_obs_matches_flipped_world OK")


if __name__ == "__main__":
    test_trajectory_parity()
    test_food_eat()
    test_virus_pop()
    test_virus_ignored_when_small()
    test_mother_pop()
    test_mother_consume()
    test_mother_sits_harmless()
    test_mother_food_spawn()
    test_mother_food_transient_eat()
    test_mirror_obs_matches_flipped_world()
    print("\nALL PARITY CHECKS PASSED")
