"""Export a trained SB3 PPO policy to ../server/policy.json — the ONLY artifact that
crosses back into the game. It contains the network as plain numbers plus the two
version fingerprints the live server checks (see docs/v0.7-rl-bots-plan.md):

  interfaceHash : obs layout + action shape. HARD — server rejects on mismatch.
  configHash    : the dynamics numbers. SOFT — server warns on mismatch.

The exported net is a plain MLP (PPO MlpPolicy with net_arch=[64,64]):
  obs(74) -> Linear+tanh(64) -> Linear+tanh(64) -> action_net Linear(18 logits)
Logits split into two heads: [0:16] move-direction argmax, [16:18] split argmax.
server/bot.ts reproduces this forward pass — no torch needed on the TS side.
"""
from __future__ import annotations

import json
from pathlib import Path

import torch
from stable_baselines3 import PPO

import obs as OBS

_CFG = json.loads((Path(__file__).with_name("config.generated.json")).read_text(encoding="utf-8"))


def _linear(layer: torch.nn.Linear, act: str) -> dict:
    return {
        "w": layer.weight.detach().cpu().numpy().tolist(),  # [out, in]
        "b": layer.bias.detach().cpu().numpy().tolist(),     # [out]
        "act": act,
    }


def export_policy(model_path: str, out_path: str) -> None:
    model = PPO.load(model_path, device="cpu")
    policy = model.policy

    layers = []
    # shared/policy MLP extractor: a Sequential of Linear/Tanh
    seq = policy.mlp_extractor.policy_net
    pending_linear = None
    for module in seq:
        cls = module.__class__.__name__
        if cls == "Linear":
            if pending_linear is not None:
                layers.append(_linear(pending_linear, "identity"))
            pending_linear = module
        elif cls in ("Tanh", "ReLU"):
            assert pending_linear is not None
            layers.append(_linear(pending_linear, "tanh" if cls == "Tanh" else "relu"))
            pending_linear = None
    if pending_linear is not None:
        layers.append(_linear(pending_linear, "identity"))
    # final action head (logits, no activation)
    layers.append(_linear(policy.action_net, "identity"))

    payload = {
        "format": "agar-mlp-v1",
        "interfaceHash": OBS.interface_hash(),
        "configHash": _CFG["__configHash"],
        "obsDim": OBS.OBS_DIM,
        "actionNvec": OBS.ACTION_NVEC,
        "nDirs": OBS.N_DIRS,
        "obsDirs": OBS.OBS_DIRS,
        "obsRings": OBS.OBS_RINGS,
        "vision": OBS.VISION,
        "aimDist": OBS.AIM_DIST,
        "personalityDim": OBS.PERSONALITY_DIM,
        "layers": layers,
    }

    # sanity: shapes line up end-to-end
    assert layers[0]["w"] and len(layers[0]["w"][0]) == OBS.OBS_DIM, "input dim mismatch"
    assert len(layers[-1]["w"]) == sum(OBS.ACTION_NVEC), "action dim mismatch"

    out = Path(out_path)
    out.write_text(json.dumps(payload), encoding="utf-8")
    print(f"wrote {out}")
    print(f"  interfaceHash={payload['interfaceHash']} configHash={payload['configHash']}")
    print(f"  layers={[len(l['w']) for l in layers]}  (obs {OBS.OBS_DIM} -> logits {sum(OBS.ACTION_NVEC)})")


if __name__ == "__main__":
    import sys

    model_path = sys.argv[1] if len(sys.argv) > 1 else "models/ppo_agar.zip"
    out_path = sys.argv[2] if len(sys.argv) > 2 else str(Path(__file__).resolve().parents[0] / ".." / "server" / "policy.json")
    export_policy(model_path, out_path)
