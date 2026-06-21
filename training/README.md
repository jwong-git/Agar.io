# training/ — v0.7 RL bots (Python side)

The entire Python stack for training the bot brain. Self-contained. The only thing
that ever crosses back into the game is `../server/policy.json` (the trained brain +
version hashes). See `../docs/v0.7-rl-bots-plan.md` for the full design.

## Status (2026-06-08)

| Piece | State |
|---|---|
| `../server/world.ts` | ✅ headless, seeded, deterministic engine (Phase 1) |
| `../server/world.determinism.ts` | ✅ proves same seed + inputs → identical trajectory |
| `export-config.ts` → `config.generated.json` | ✅ emits CONFIG + `configHash` |
| `sim.py` | ✅ pure-Python port of `world.ts` core (v0.7.0 scope) |
| `tests/test_parity.py` | ✅ **PASS** — sim.py reproduces world.ts 450/450 steps |
| `obs.py` | ✅ versioned obs/action contract (interface hash) |
| `env.py` | ✅ Gymnasium env (obs + action + personality reward + scripted opponents) |
| `train.py` | ✅ SB3 PPO, `SubprocVecEnv`, CPU — ⚠️ needs deps installed to run |
| `export.py` | ✅ trained brain → `../server/policy.json` (+ interface & config hashes) |
| `../server/scripted-bot.ts` | ✅ runtime fallback / bootstrap rule-based bot |
| `../server/bot.ts` (load policy.json into live game) | ⬜ step 5 — after first trained brain |

## Quickstart (run training)

```powershell
# 1. Make a Python 3.11 or 3.12 venv (torch/SB3 may not support 3.14 yet)
py -3.12 -m venv .venv
.venv\Scripts\activate

# 2. Install (CPU torch — no CUDA/ROCm needed)
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements.txt

# 3. Regenerate config + prove the sim matches the game (do this from the repo root)
npx tsx training/export-config.ts
python tests/test_parity.py            # must say ALL PARITY CHECKS PASSED

# 4. Tiny smoke run first (catches any runtime issues fast)
python train.py --steps 5000 --n-envs 2

# 5. Real run (overnight; ~hours on the 9800X3D)
python train.py --steps 2000000 --n-envs 8
# -> writes ../server/policy.json
```

## The contract that prevents "trained on a different game"

1. **Numbers come from one place.** `../shared/config.ts` is the single source of
   truth. `npx tsx training/export-config.ts` regenerates `config.generated.json`,
   which `sim.py` reads. Never hand-copy numbers into Python. Re-run the export after
   any `config.ts` change (a stale JSON = a bot trained on the wrong dynamics).

2. **Two version fingerprints** stamped into `policy.json`, checked by both `train.py`
   and the live server (`../server/bot.ts`):
   - **interface hash** (obs layout + action set) — 🔴 HARD: mismatch → server refuses
     the brain, falls back to the scripted bot; must retrain. *(Adding the v0.7.1
     powerups bumps this.)*
   - **config hash** (`configHash` above) — 🟡 SOFT: mismatch → brain still loads, logs
     a loud warning; retrain to recover quality. *(Map-size / number tweaks bump this.)*

3. **Golden tests** (`tests/`): same seed + same scripted actions → the numpy sim's
   trajectory must match `world.ts` within ε, and the Python observation builder must
   reproduce TS (state→obs) pairs. The TS-side anchor is `world.determinism.ts`.

## v0.7.0 scope

Bots perceive **food, opponents, viruses, mothers, walls** only — the four powerups
(`speedCell`, `explosive`, `antiAging`, `magnet`) are ignored to keep the first
observation/action small and the first training run fast. For training, set those
powerup `count`s to 0 in a training override (the live game keeps them).

## Hardware

CPU-only on the Ryzen 7 9800X3D: `n_envs=8` default (6 while using the PC, up to 12
AFK), `SubprocVecEnv`, and `OMP_NUM_THREADS=1` + `torch.set_num_threads(1)` per worker
to avoid BLAS thread oversubscription. The RX 9070 XT sits idle — don't install CUDA/ROCm.
