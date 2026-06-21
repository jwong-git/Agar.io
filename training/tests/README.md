# Golden tests — keep the Python sim and the TS World in lockstep

Two parity surfaces (see `../../docs/v0.7-rl-bots-plan.md` → "The #1 risk"):

1. **Physics parity** — run `sim.py` and `world.ts` from the same seed with the same
   scripted action sequence; assert trajectories match within ε each step. The TS
   reference trajectory is produced by `../../server/world.determinism.ts`.

2. **Observation parity** — dump (state → observation) pairs from Python; assert the
   TS observation builder reproduces them. (Needed once the obs builder exists.)

A failure here means the bot would train on a different game than it plays. These run
before every training session and should run in CI.

_(Placeholder — tests land with `sim.py` in the next phase.)_
