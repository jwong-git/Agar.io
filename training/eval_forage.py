"""Mirror of server/bot.forage.ts in Python: does the SAME brain drift left in the
training sim? Isolates brain-bias (training) from a world.ts<->sim.py physics drift (TS).
    .venv/Scripts/python.exe eval_forage.py models/ppo_p3d_mother.zip
"""
import sys
import numpy as np
from stable_baselines3 import PPO
import sim
import obs as OBS

model = PPO.load(sys.argv[1] if len(sys.argv) > 1 else "models/ppo_p3d_mother.zip", device="cpu")
W = sim.CONFIG["world"]["width"]
import os
DET = os.environ.get("DET", "1") == "1"  # DET=0 -> stochastic sampling (like training)
print(f"[{'ARGMAX/deterministic' if DET else 'SAMPLED/stochastic'}]")

for seed in (777, 1, 42, 2024, 9999):
    world = sim.World(seed)
    world.spawn_food_field()
    ids = []
    for i in range(6):
        pid = f"bot{i}"
        world.add_player(pid)
        world.spawn_player_cells(pid)
        ids.append(pid)
    pers = {pid: np.array([0.6, 0.5, 0.5, 0.5], dtype=np.float32) for pid in ids}

    start = sum(c.mass for c in world.cells)
    ACTION_REPEAT = 6
    held = {pid: 0 for pid in ids}
    for step in range(600):
        if step % ACTION_REPEAT == 0:
            for pid in ids:
                o = OBS.build_observation(world, pid, pers[pid])
                a, _ = model.predict(o, deterministic=DET)
                held[pid] = int(a[0])
        for pid in ids:
            summ = OBS._ego_summary(world, pid)
            if summ is None:
                continue
            cx, cy = summ[0], summ[1]
            ang = (held[pid] / OBS.N_DIRS) * 2 * np.pi
            world.set_input(pid, cx + np.cos(ang) * OBS.AIM_DIST, cy + np.sin(ang) * OBS.AIM_DIST)
        world.step()

    cent, endmass = {}, 0.0
    for c in world.cells:
        endmass += c.mass
        e = cent.setdefault(c.owner_id, [0.0, 0.0, 0])
        e[0] += c.x; e[1] += c.y; e[2] += 1
    xs = [e[0] / e[2] for e in cent.values()]
    left = sum(1 for x in xs if x < W * 0.15)
    meanx = sum(xs) / len(xs) if xs else -1
    print(f"seed {seed}: mass {start:.0f}->{endmass:.0f} | mean centroid x = {meanx:.0f} "
          f"(center {W//2}) | {left}/{len(xs)} bots pinned LEFT")
