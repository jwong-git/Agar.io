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


if __name__ == "__main__":
    test_trajectory_parity()
    test_food_eat()
    print("\nALL PARITY CHECKS PASSED")
