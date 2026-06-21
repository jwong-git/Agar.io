"""Train the bot brain with PPO, then export it to ../server/policy.json.

CPU-only (the policy is a tiny MLP over a vector obs; PPO is bottlenecked on the env
step, not the net — a GPU gives nothing here). Parallelism comes from running many
envs across cores with SubprocVecEnv.

Usage (from the training/ dir, inside a Python 3.11/3.12 venv with deps installed):
    python train.py                      # defaults: 2M steps, 8 envs
    python train.py --steps 500000 --n-envs 6
    python train.py --steps 5000 --n-envs 2   # tiny smoke run to confirm the loop works

Hardware notes for the Ryzen 7 9800X3D (8c/16t): n_envs=8 is the sweet spot (6 while
using the PC, up to 12 AFK). We pin torch to 1 thread so 8 env workers don't each spawn
a BLAS thread pool and oversubscribe the cores (the #1 SB3 perf bug).
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path

# MUST be set before torch imports / before workers fork. One compute thread per
# worker; parallelism is across envs, not within the tiny net.
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import torch  # noqa: E402
from stable_baselines3 import PPO  # noqa: E402
from stable_baselines3.common.callbacks import BaseCallback  # noqa: E402
from stable_baselines3.common.monitor import Monitor  # noqa: E402
from stable_baselines3.common.vec_env import SubprocVecEnv  # noqa: E402

import obs as OBS  # noqa: E402
from env import AgarEnv  # noqa: E402


class PlateauStop(BaseCallback):
    """Early-stop when the smoothed episode reward stops improving.

    Watches `ep_rew_mean` (the mean over the last ~100 episodes — already smoothed by the
    Monitor buffer) once per PPO update. Tracks the best value seen; if it doesn't improve
    by at least `min_delta` for `patience` consecutive updates, training stops. A
    `min_updates` warm-up prevents stopping during the noisy early phase before the policy
    has had a chance to climb.

    Rough scale: 1 update = n_steps x n_envs steps (e.g. 1024x8 = 8192). So patience=30 ~=
    245k steps of no improvement before we bail. The model is still saved/exported after.
    """

    def __init__(self, patience: int, min_delta: float, min_updates: int, verbose: int = 1):
        super().__init__(verbose)
        self.patience = patience
        self.min_delta = min_delta
        self.min_updates = min_updates
        self.best = -float("inf")
        self.bad = 0
        self.updates = 0
        self.stop = False

    def _on_step(self) -> bool:
        return not self.stop  # SB3 halts training the first time a callback returns False

    def _on_rollout_end(self) -> None:
        buf = self.model.ep_info_buffer
        if not buf:
            return
        self.updates += 1
        mean_r = sum(e["r"] for e in buf) / len(buf)
        if mean_r > self.best + self.min_delta:
            self.best = mean_r
            self.bad = 0
        elif self.updates > self.min_updates:
            self.bad += 1
            if self.bad >= self.patience:
                self.stop = True
                if self.verbose:
                    print(
                        f"\n[early-stop] ep_rew_mean flat: no >{self.min_delta} gain in "
                        f"{self.patience} updates (best={self.best:.3f}). Stopping at "
                        f"{self.num_timesteps:,} steps.",
                    )
        else:
            self.best = max(self.best, mean_r)


def _make_env(rank: int):
    def _thunk():
        env = AgarEnv()
        env.reset(seed=1000 + rank)
        # Monitor records per-episode reward/length so PPO logs rollout/ep_rew_mean
        # and rollout/ep_len_mean — the only metrics that show if the bot is learning
        # to PLAY (train/* only shows optimizer health). Without this we're blind.
        return Monitor(env)
    return _thunk


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--steps", type=int, default=2_000_000, help="total env steps")
    ap.add_argument("--n-envs", type=int, default=8, help="parallel envs (cores)")
    ap.add_argument("--out", type=str, default="models/ppo_agar")
    ap.add_argument("--no-export", action="store_true", help="skip writing policy.json")
    # curriculum transfer: resume weights from a previous phase's .zip instead of random
    # init. The obs/action interface is identical across phases (opponent channels were just
    # zeros in food-only), so the forager's weights carry straight over and continue learning.
    ap.add_argument("--warm-start", type=str, default=None,
                    help="path to a .zip to resume PPO weights from (curriculum transfer)")
    # early stop: bail when ep_rew_mean goes flat so a long run doesn't waste its back half.
    ap.add_argument("--no-early-stop", action="store_true", help="disable plateau early-stop")
    ap.add_argument("--patience", type=int, default=30, help="updates of no improvement before stopping")
    ap.add_argument("--min-delta", type=float, default=0.02, help="min ep_rew_mean gain that counts as improvement")
    ap.add_argument("--min-updates", type=int, default=40, help="warm-up updates before early-stop can fire")
    args = ap.parse_args()

    torch.set_num_threads(1)
    Path("models").mkdir(exist_ok=True)

    print(f"interface hash = {OBS.interface_hash()}  (obs dim {OBS.OBS_DIM}, action {OBS.ACTION_NVEC})")
    print(f"training: {args.steps:,} steps across {args.n_envs} envs on CPU")
    print("NOTE: if you edited shared/config.ts, regenerate config.generated.json first:")
    print("      npx tsx training/export-config.ts\n")

    vec = SubprocVecEnv([_make_env(i) for i in range(args.n_envs)])

    if args.warm_start:
        if not Path(args.warm_start).exists():
            raise SystemExit(f"--warm-start file not found: {args.warm_start}")
        print(f"warm-starting weights from {args.warm_start} (curriculum transfer)\n")
        # load the prior phase's net + optimizer + hyperparams, but bind the NEW env (now
        # with opponents). learn(reset_num_timesteps=True) then runs a fresh step budget.
        model = PPO.load(args.warm_start, env=vec, device="cpu")
    else:
        # n_steps * n_envs = rollout buffer per update. 1024*8 = 8192 transitions/update.
        model = PPO(
            "MlpPolicy",
            vec,
            n_steps=1024,
            batch_size=2048,
            gae_lambda=0.95,
            gamma=0.997,           # long horizon: growth pays off over many ticks
            ent_coef=0.006,        # 0.01 jiggled, 0.003 collapsed to one direction. 0.006 +
                                   # frame-skip (env ACTION_REPEAT) keeps it decisive but exploring
            learning_rate=3e-4,
            policy_kwargs=dict(net_arch=[64, 64]),  # fixed shape — export.py depends on it
            verbose=1,
            device="cpu",
        )
    callback = (
        None
        if args.no_early_stop
        else PlateauStop(args.patience, args.min_delta, args.min_updates)
    )
    if callback is None:
        print("early-stop: DISABLED (running the full step count)\n")
    else:
        print(
            f"early-stop: stop if ep_rew_mean gains <{args.min_delta} for {args.patience} "
            f"updates (after a {args.min_updates}-update warm-up)\n",
        )
    model.learn(total_timesteps=args.steps, progress_bar=True, callback=callback)
    model.save(args.out)
    print(f"saved {args.out}.zip at {model.num_timesteps:,} steps")

    vec.close()

    if not args.no_export:
        from export import export_policy

        policy_json = str(Path(__file__).resolve().parent.parent / "server" / "policy.json")
        export_policy(args.out + ".zip", policy_json)


if __name__ == "__main__":
    # required on Windows: SubprocVecEnv uses 'spawn', which re-imports this module.
    main()
