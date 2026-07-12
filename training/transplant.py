"""Surgically transplant a 74-dim brain (ppo_p2c) into the 118-dim affordance schema.

Why: the obs redesign (E25) changed the obs dim 74->118, so SB3 can't `--warm-start` the old
brain (it rejects the obs-space mismatch). But the new layout is a SUPERSET — every channel that
carried signal in the old 74-dim brain exists in the new 118, just renamed/repositioned, and the
genuinely new channels (boostpop/hazard/pickup/reserved + the 4 self buff scalars) are zeros in
the obs until their mechanics are simulated. So we can copy the old weights into a 118-dim shell,
remapping only the FIRST linear layer's input columns and zero-initing the new channels. The
result is BEHAVIORALLY IDENTICAL to ppo_p2c on any current observation (new cols are zero * zero
weight = 0), then can be fine-tuned with viruses on a competent base instead of a food-only one.

Verify after running: export this to policy.json and run bot.wallflee/huntsplit/smoke — they must
reproduce ppo_p2c's numbers. If they don't, the transplant is wrong; do NOT train on it.

    python transplant.py models/ppo_p2c.zip models/ppo_p3_transplant
"""
from __future__ import annotations

import sys

import numpy as np
import torch
from stable_baselines3 import PPO

from env import AgarEnv
import obs as OBS

# --- OLD 74-dim layout (before E25); offsets are [start, end) per segment -------------
OLD = {
    "self": (0, 6),
    "food": (6, 22),
    "smaller": (22, 38),
    "bigger": (38, 54),
    "virus": (54, 62),    # was zeros
    "mother": (62, 70),   # was zeros
    "personality": (70, 74),
}
OLD_DIM = 74


def _new_offsets() -> dict:
    off = {}
    acc = 0
    for name, n in OBS._SEG:
        off[name] = (acc, acc + n)
        acc += n
    return off


def build_column_map() -> list:
    """new_col -> old_col (or -1 to zero-init). Maps the signal-carrying channels into their
    renamed new positions; everything genuinely new (and the old all-zero virus/mother) is -1."""
    new = _new_offsets()
    col = [-1] * OBS.OBS_DIM
    # self: first 6 base dims carry over; new self[6:10] (buff scalars) stay zero
    for k in range(6):
        col[new["self"][0] + k] = OLD["self"][0] + k
    # renamed spatial channels (same 16-dim 8x2 histograms, identical encoder)
    for old_seg, new_seg in (("food", "resource"), ("smaller", "prey"), ("bigger", "threat")):
        o0, o1 = OLD[old_seg]
        n0, _ = new[new_seg]
        for k in range(o1 - o0):
            col[n0 + k] = o0 + k
    # personality tail
    o0, o1 = OLD["personality"]
    n0, _ = new["personality"]
    for k in range(o1 - o0):
        col[n0 + k] = o0 + k
    # boostpop/hazard/pickup/reserved: genuinely new -> remain -1 (zero-init)
    return col


def remap_first_layer(old_w: torch.Tensor, col_map: list) -> torch.Tensor:
    """old_w: [out, OLD_DIM] -> new_w: [out, NEW_DIM], columns gathered per col_map (-1 -> 0)."""
    out_dim = old_w.shape[0]
    new_w = torch.zeros((out_dim, OBS.OBS_DIM), dtype=old_w.dtype)
    for new_c, old_c in enumerate(col_map):
        if old_c >= 0:
            new_w[:, new_c] = old_w[:, old_c]
    return new_w


def main() -> None:
    old_path = sys.argv[1] if len(sys.argv) > 1 else "models/ppo_p2c.zip"
    out_path = sys.argv[2] if len(sys.argv) > 2 else "models/ppo_p3_transplant"

    old = PPO.load(old_path, device="cpu")
    old_sd = old.policy.state_dict()
    old_in = old_sd["mlp_extractor.policy_net.0.weight"].shape[1]
    assert old_in == OLD_DIM, f"expected old obs dim {OLD_DIM}, got {old_in}"

    # fresh 118-dim shell with the SAME architecture/hyperparams as the training recipe
    env = AgarEnv()
    new = PPO(
        "MlpPolicy", env,
        n_steps=1024, batch_size=2048, gae_lambda=0.95, gamma=0.997,
        ent_coef=0.006, learning_rate=3e-4,
        policy_kwargs=dict(net_arch=[64, 64]), device="cpu",
    )
    new_sd = new.policy.state_dict()

    col_map = build_column_map()
    mapped = sum(1 for c in col_map if c >= 0)
    print(f"column map: {mapped}/{OBS.OBS_DIM} new dims sourced from old, {OBS.OBS_DIM - mapped} zero-init")

    first_layers = {"mlp_extractor.policy_net.0.weight", "mlp_extractor.value_net.0.weight"}
    copied, remapped, skipped = 0, 0, 0
    for key, new_tensor in new_sd.items():
        if key in old_sd and key in first_layers:
            new_sd[key] = remap_first_layer(old_sd[key], col_map)
            remapped += 1
        elif key in old_sd and old_sd[key].shape == new_tensor.shape:
            new_sd[key] = old_sd[key].clone()
            copied += 1
        else:
            # e.g. the .0.bias of the first layer copies directly (shape [64] unchanged)
            if key in old_sd and old_sd[key].shape == new_tensor.shape:
                new_sd[key] = old_sd[key].clone()
                copied += 1
            else:
                skipped += 1
                print(f"  SKIP (no source / shape mismatch): {key} {tuple(new_tensor.shape)}")
    new.policy.load_state_dict(new_sd)
    print(f"params: {remapped} first-layer remapped, {copied} copied direct, {skipped} left fresh")

    new.save(out_path)
    print(f"saved {out_path}.zip (118-dim, weights from {old_path})")

    # quick numeric self-check: with new channels zeroed, a transplanted obs that matches an old
    # obs in the carried channels must give the SAME action logits. We can't reconstruct an old
    # obs here, but we CAN assert the new-channel weights are exactly zero.
    w = new.policy.state_dict()["mlp_extractor.policy_net.0.weight"].numpy()
    new_off = _new_offsets()
    for seg in ("boostpop", "hazard", "pickup", "reserved"):
        a, b = new_off[seg]
        assert np.allclose(w[:, a:b], 0.0), f"{seg} weights not zero!"
    # self buff scalars [6:10] must be zero too
    assert np.allclose(w[:, 6:10], 0.0), "self buff-scalar weights not zero!"
    print("self-check OK: all new-channel input weights are exactly zero (no-op until populated)")


if __name__ == "__main__":
    main()
