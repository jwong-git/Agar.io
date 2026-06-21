# Changelog

All notable changes to this project, grouped by build phase / session.

Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

---

## v0.7.2e — 2026-06-19 (wall-slide flee reflex + Phase 2d prep)

Live play of the Phase 2c brain (E18): hunting works, but fleeing bots run straight away from a
predator, hit a wall, keep pushing **into** it (wasting their perpendicular speed), stall, and
get caught — also why lured bots "freeze" in a corner. Two responses, on different layers.

### Added
- **`server/bot.ts` — wall-slide flee reflex** (deployment-only, like the mother-flee hack,
  E4): when a cell that can eat us is within range AND the bot is hugging a wall, redirect to
  run full-speed **along** the wall away from the threat (zero the into-wall velocity
  component; in a true corner, slide toward open space rather than freeze). Engages only at a
  wall with a live threat — open-space flee and all hunting stay with the brain. `WALL_SLIDE=0`
  disables it for A/B testing. Candidate for deletion if a future training pass internalizes it.
- **`server/bot.wallflee.ts`** — A/B diagnostic (bot pinned to the left wall, predator to its
  right so "flee" points into the wall). Result: reflex **OFF → 0/8** slide along the wall
  (pinned at x≈20); **ON → 6/8** slide (x≈85, full-speed parallel). Confirms the fix.
- **`training/env.py` — evasive prey (Phase 2d, opp2):** a third opponent role that flees at
  medium range and is only slightly slower than the ego, so a tail-chase can't close it — the
  ego must **split-lunge** to catch it. Teaches the offensive forward-split the live bots
  lacked (E18 P3); the smart predator already punishes bad splits, so this trains *controlled*
  aggression. Needs `N_OPPONENTS ≥ 3`. (Brain re-export pending the Phase 2d run.)
- **`server/bot.ts` — direction hysteresis (anti-jiggle, E18 P2):** decode the policy by
  keeping the current heading unless another direction's softmax probability beats it by a
  margin (`DIR_HYSTERESIS`, default 0.2, env-tunable via `DIR_HYST`). Near-ties no longer flip
  the heading every re-decide (= the twitch); sharp prey/predator peaks still switch instantly.
  NOT a reward penalty, so no freeze-collapse risk (unlike the old direction-change penalty,
  E2). Measured in `server/bot.jiggle.ts`: switch rate **50.6% → ~21%** of decisions with
  foraging intact (+14–17 mass) and flee/hunt unregressed (6/8, 4/8 at margin 0.25).
- **`server/bot.jiggle.ts`** — A/B diagnostic counting direction-switches per decision.

### Notes
- **Confirmed emergent (not a bug):** similar-size bots bump/jostle (eatRatio 1.25 blocks the
  eat) until one out-grows the other on food and consumes it. Correct agar dynamics — left as-is.
- **Phase 2d shelved, rolled back to 2c (E22):** the evasive-prey curriculum did NOT teach the
  offensive split — `server/bot.huntsplit.ts` shows **0/8 split** for both 2c and 2d (even with
  prey in split-range and no predator). Cause: 2c's predator was trained to *punish* splitting
  (anti-reckless), which is the direct inverse of the offensive split — the aversion is baked in
  and warm-starting can't overturn it. `policy.json` re-exported from `ppo_p2c.zip`; `ppo_p2d.zip`
  kept for record. Offensive split (P3) deferred to a deployment reflex or a context-separated
  Phase 2e (pending decision).
- **Added `server/bot.huntsplit.ts`** — offensive-split diagnostic (hunter vs a fleeing,
  split-only-catchable prey; tracks whether the bot splits and connects). `HS_*` env-tunable.

### Added (offensive-split reflex — E23)
- **`server/bot.ts` — offensive-split reflex** (deployment-only, the chosen fix for P3 after
  training failed, E22): split-lunge toward a catchable prey when, and only when, it's safe and
  pays off — prey within `radiusOf(biggest)+360`, `biggest ≥ 2.5×prey` (so a half-mass split
  cell can still eat it), and no bigger threat within 650; one split per `SPLIT_ATTACK_COMMIT`
  (30-tick) window. Gated after flee/wall-slide. `SPLIT_ATTACK=0` disables. A/B (`bot.huntsplit.ts`):
  fleeing-prey catch **0/8 split → 8/8 split, 2/8 ate → 6–8/8 ate**; bonus: static hunt
  **3/8 → 7/8**; flee unchanged (7/8 — it aborts near threats), jiggle ~20%. No regressions.
- **Net result:** all of E18's live complaints addressed — P1 wall-flee (E19), P2 jiggle (E21),
  P3 offensive split (E23). Live brain stays 2c; the three reflexes layer on top in `bot.ts`.

## v0.7.2d — 2026-06-19 (Phase 2c: teach offense + punish corners/reckless splits)

The E14 brain forages + flees well (verified in 20-min live play) but never **hunts**, flees
**into corners** (dead ends), and **splits recklessly** (E15). Phase 2c targets all three at
once via the environment + reward, not a fake potential-penalty. Detail in
`docs/v0.7-rl-experiment-log.md` (E15, D2, E16). Training-only changes — no `bot.ts`/wire/
interface change, so the deployed brain just gets re-exported once a Phase 2c run lands.

### Added (`training/env.py`)
- **Smart predator opponent (`predator_action`, opp0):** targets the **closest** ego cell
  (so a just-split ego loses a vulnerable piece → punishes reckless splitting) and
  **split-lunges from 2× range when the prey is pinned to a wall** (a cornered ego can't dodge
  → corners become lethal). A plain tail-chase never catches a faster small cell, which is
  exactly why corners/​splits went unpunished before.
- **Catchable prey opponent (`prey_action`, opp1):** the scripted brain on a short vision
  leash (350) so it flees late and never splits → a clean, catchable hunting target.
- **Ego mass randomization:** ~50% of episodes spawn the ego already grown (30–150) so
  catchable prey exist from step 0. The policy is size-relative, so it generalizes back to the
  mass-10 deploy start; the other 50% keep the from-scratch forage→grow curve.
- **Boosted kill reward** (`KILL_REWARD`) + **dense prey-approach shaping** (`NEARPREY_*`,
  gated on the KILL personality so only hunters chase) — mirrors the food shaping that made
  foraging work; same policy-invariant `gamma*phi'-phi` form (no loophole).
- Opponent masses are now **relative to the ego** (opp0 1.5–3×, opp1 0.3–0.7×) so the
  predator/prey roles hold even when the ego spawns grown.
- `server/bot.hunt.ts`: new **hunt diagnostic** (offense counterpart to `bot.flee.ts`) —
  grown HUNTER-personality bots vs. their own static prey, food cleared; `HUNT_STEPS` /
  `HUNT_START` / `HUNT_MASS` env-overridable. `BotController.setPersonality()` test hook.

### Changed
- `server/policy.json`: **re-exported from the 3M-step Phase 2c brain** (`models/ppo_p2c.zip`).
  Hunting went from categorically absent (E14: 0/8 eat, all bots *flee* a smaller prey) to a
  **~50% kill rate** on the static-prey test, with flee preserved (`bot.flee.ts` 7/8→6/8, still
  PASS) and training metrics up (`ep_rew 0.55→2.8`, `ep_len 170→279`). E14 saved as
  `server/policy.e14-backup.json` for instant rollback. Detail: E17 in the experiment log.
  *(Live server loads policy.json at BOOT — restart `npm run dev` to pick up the new brain.)*

### Known issues
- **Wall-drift:** ~half the hunt-test bots ignore the prey and drive to a wall/corner. Same
  bias as E15's corner-fleeing; next diagnosis target.

## v0.7.2c — 2026-06-18 (Phase 2b extended: 3M steps, no early-stop)

Extended Phase 2b — the partial flee at 573k was premature early-stop, not a plateau.
Detail in `docs/v0.7-rl-experiment-log.md` (E14). **Best brain to date.**

### Changed
- `server/policy.json`: re-exported from the 3M-step continuation (warm-started from the
  573k Phase 2b checkpoint, `--no-early-stop`). Flee 6/8(+158)→**7/8(+183)**, foraging
  recovered 35.4→**39.2**, training survival ep_len **+47%** (112→~170), ep_rew→0.555.

### Findings (E14)
- **For lethal/high-variance training phases, disable or loosen early-stop** — the plateau
  detector tuned for the calm food-only phase fired ~5× too soon under noisy death rewards.
  The asymmetry curriculum (E12→E14) is now a real flee+forage competitor, not just a forager.

## v0.7.2b — 2026-06-17 (Phase 2b: predator/prey via mass asymmetry)

Phase 2 added opponents but they were all the same size, so nobody could eat anybody
(eatRatio 1.25) → the hunt/flee rewards never fired and the bot stayed a forager that
ignored its peers (E12: live bots hugged walls, clumped, never fled). Phase 2b manufactures
real predator/prey dynamics. Detail in `docs/v0.7-rl-experiment-log.md` (E12 finding, E13).

### Added
- `training/env.py`: **opponent mass asymmetry** — opponents spawn across a mass spectrum
  (guaranteed predator + prey spread) instead of all at startMass, so threats/prey exist
  from t=0 and the kill/death rewards actually fire. Ego still starts at 10 (deploy-matched).
- `training/env.py`: **`TRAIN_WORLD` env var** — shrinks the in-process sim world for training
  (2500² vs the 5000² deploy) → ~4× more opponent encounters + ~3× faster sim. Food rescaled
  to preserve LIVE pellet density (count ∝ area, 1500→375), so foraging/​shaping are unchanged.
  Training-only; the server reads config.ts unchanged and policy.json's configHash is still
  taken from on-disk config.generated.json → no version mismatch, no `bot.ts`/interface change.

- `server/bot.flee.ts`: new flee diagnostic (big static predator + brain-bots on a ring;
  measures outward movement) — smoke/diag can't show flee since they're all equal-size.

### Verified
- Random-policy ego deaths 0→5/5 episodes (predators now reachable); fps 656→2153.
- Phase 2b brain: flee 5/8 (+73) → 6/8 (+158), ≈2× stronger, 0 eaten; foraging retained
  (growth ~35, all grew). PARTIAL: training ep_len never climbed (~125), 2/8 still approached
  the predator — learned to *prefer* fleeing, not reliably *escape*. Next: looser early-stop
  or an easier predator-difficulty rung. (policy.json loads at server BOOT — restart to deploy.)

## v0.7.2 — 2026-06-17 (Phase 2: warm-start + opponents)

Curriculum step 2: transferred the Phase 1c forager into a world with opponents so it learns
hunting/fleeing/contesting. Detail in `docs/v0.7-rl-experiment-log.md` (E10 observation, E11).

### Added
- `training/train.py`: **`--warm-start <zip>`** flag — resumes PPO weights + optimizer from a
  prior phase instead of random init (the obs/action interface is identical across phases, so
  the forager's weights transfer directly). Backed up the 1c brain to `models/ppo_p1c_forager.zip`.

### Changed
- `server/policy.json`: re-exported from the Phase 2 brain (warm-started, 573k steps,
  early-stopped). Foraging retained (growth ~38, 0 deaths), jiggle 1.90→1.62 flips/s with a
  larger benign-wobble share (17%→37%), steering more varied (9→12/16 buckets).
- `shared/config.ts`: `bots.count` 5→10 — the 5000² map needs more bots for real opponent
  density (wall-hugging only resolves under interaction pressure; 5 bots almost never meet).

### Findings (E10 / E11)
- Wall-hugging + aimless splitting are *unpunished artifacts* of a too-flat world, not policy
  bugs — opponents add the consequence that resolves them, but only with **density** (sparse
  deploy = little pressure). Warm-start curriculum works: skill retained + smoother steering.

## v0.7.1c-watch — 2026-06-17 (temp: food-only live world for bot observation)

### Changed
- `shared/config.ts`: zeroed all special-cell spawners (`virus`, `mother`, `speedCell`,
  `explosive`, `antiAging`, `magnet` → `count: 0`) so the live world is **food + bots only**,
  matching the bots' food-only training so their raw learned behavior can be observed without
  the `bot.ts` mother-flee hack triggering. Original counts kept in trailing comments for a
  one-keystroke revert. **Temporary observation setting — revert before normal play.**

## v0.7.1c — 2026-06-17 (Phase 1c retrain: food-distance reward shaping)

Densified the sparse eat reward with potential-based food-distance shaping. Detail in the
lab notebook `docs/v0.7-rl-experiment-log.md` (E9). **Best forager so far.**

### Added
- `training/env.py`: **potential-based food-distance shaping** — `w_mass * NEARFOOD_COEF *
  (gamma**AR * phi' - phi)`, `phi = -dist_to_nearest_food/1000`, `NEARFOOD_COEF=0.5`.
  Rewards *closing distance* to the nearest pellet so the bot has a direction to prefer
  between eats (kills the "move, then jiggle when the patch empties" dither). Potential-based
  form is policy-invariant — no hover-the-food loophole. Training-only (no `bot.ts` mirror).

### Changed
- `server/policy.json`: re-exported from the Phase 1c brain (2.03M steps, early-stopped).

### Findings (see experiment log E9)
- Growth **avg ~20→~37.6**, and the **bimodal stalls eliminated** (min 11.8→26.0, all bots
  26–43, 0 deaths). best ep_rew 1.43→2.42; trained 3.5× longer before plateau (573k→2.03M).
- Jiggle magnitude ~flat (1.82→1.90 flips/s) but its *character* shifted to fine aiming
  wobble (adjacent share 2%→17%); erratic big-jump dither mostly gone. Decisive, not
  collapsed (9/16 buckets, entropy −1.78).
- Rejected raising the eat reward (would amplify variance, not teach navigation).

## v0.7.1b — 2026-06-17 (Phase 1b retrain: live food density)

Re-ran the food-only forager with training food matched to the live game. Detail in the
lab notebook `docs/v0.7-rl-experiment-log.md` (E8 + decision D1).

### Changed
- `training/env.py`: `food_count` now reads `sim.CONFIG["food"]["count"]` (=1500, the live
  value) instead of a hardcoded 400 — closes a train/deploy mismatch (training was ~4×
  sparser than deployment). First mass milestone lowered 50→25 so the high-score bonus
  actually fires at the bot's real scale.
- `server/policy.json`: re-exported from the Phase 1b brain (573k steps, early-stopped).

### Findings (see experiment log E8 / D1)
- Live food density improved every axis: best ep_rew 0.905→1.43, jiggle 2.14→1.82 flips/s,
  direction concentration 52%→39%, peak growth 26→28; the 25-milestone bonus now fires.
- Remaining weakness is **growth variance**, not jiggle: same brain yields ~28 (snowballed)
  or ~12 (stalled) depending on early-game food momentum.
- **D1 — algorithm decision:** stay on PPO, not evolutionary "spawn-50-keep-top-5" (ES/GA
  is ~10–100× less sample-efficient; our bottleneck is env-step throughput). `--n-envs 8`
  is one shared brain across 8 worlds, not a population. Population idea parked as PBT
  (hyperparam tuning) / self-play (Phase 2 opponents) layered ON PPO.

## v0.7.1 — 2026-06-15 (bot retrain: curriculum + jiggle investigation)

Rebuilding the brain properly. Full plan in `docs/v0.7-rl-bots-plan.md` (§v0.7.1); every
experiment + finding is logged in `docs/v0.7-rl-experiment-log.md` (the "lab notebook").

### Changed
- `training/env.py`: **curriculum knob** `N_OPPONENTS` env var (Phase 1 = 0 → food-only
  forager; Phase 2 = >0 → add sparring partners, warm-started). **High-score milestone
  reward** — one-time bonus per mass tier reached (50/100/200/400/800), scaled by `w_mass`,
  kept modest to avoid PPO variance blow-up. `ACTION_REPEAT` 3→6.
- `server/bot.ts`: `ACTION_REPEAT` 3→6 (mirror); sticky mother-flee (commit + arc).
- `server/bot.diag.ts`: added a **jiggle metric** (direction changes/bot/s + adjacency).

### Findings (see experiment log for detail)
- A direction-change **penalty collapsed** the policy (one fixed direction → corner) — never
  reward-penalize action change.
- The "everywhere" jiggle is an **undertrained/unstable policy**, not a discrete-action
  granularity problem (96% of flips are large jumps). Frame-skip 3→6 is **cosmetic** (6.8→4.0
  flips/s but the *proportion* of decisions changing rose) → the real lever is **more training**.
  Continuous action parked.

## v0.7 — 2026-06-15 (Phase 3 — first trained brain in the live game)

Goal: the "wow" — watch the learned policy drive opponents in the actual game. The
training pipeline ran end-to-end for the first time and `server/bot.ts` (step 5) loads
the result into the live server.

### Added
- **`server/bot.ts`** — `BotController` that loads + version-checks `server/policy.json`,
  reproduces `training/obs.py`'s 74-dim observation + `MultiDiscrete([16,2])` action in
  pure TS (the second drift surface, after world.ts↔sim.py), runs the MLP forward pass
  (no torch on the server), and falls back to `scripted-bot.ts` when the brain is
  missing/incompatible. Two-hash safeguard: HARD interface check (field-by-field vs the
  encoder constants) refuses an incompatible brain; SOFT config check (vs
  `training/config.generated.json`) only warns.
- **`CONFIG.bots.count`** (default 5) + `BOT_COUNT` env override — how many AI opponents
  spawn at boot. Bots are socket-less `World` players, so `sendSnapshots` skips them
  automatically; they appear in the human's AOI + leaderboard.
- **`server/bot.smoke.ts`** — headless check: 4 brain-driven bots over 1500 steps. Result:
  **4/4 grew** (10 → up to ~55 mass), 0 deaths. Confirms the policy eats/survives.
- **`training/train.py`**: wrap each env in SB3 `Monitor` so `rollout/ep_rew_mean` +
  `ep_len_mean` are logged (without it the first 2M run was blind on actual performance).
- **`training/requirements.txt`**: add `tqdm` + `rich` (SB3 `progress_bar=True` needs them).

### Changed
- **`server/index.ts`**: instantiate `BotController`, spawn bots at boot, call
  `botController.act()` before `world.step()` and `respawnDead()` after.

### Fixed
- **`training/export.py`**: read/write `config.generated.json` + `policy.json` with
  explicit `encoding="utf-8"` — the default Windows codepage (cp950) choked on the
  em-dash in the JSON and crashed the export at the end of training.

### Notes
- First 2M-step PPO run (~6.5 min on the 9800X3D, ~5200 fps): `ep_len_mean` ~280 → ~970
  and `ep_rew_mean` crossed from −0.30 to ~+0.10 early, then plateaued/oscillated around
  0. So the brain learned **basic** food-seeking + survival but is not yet competitive —
  a longer run + reward/entropy tuning is the next lever. Good enough to *watch*.

### Changed (brain tuning, same day — 3 iterations)
- Reward shaping in `env.py`: mass reward ×5 (0.01→0.05), survival halved (0.001→0.0005),
  `w_mass` personality floored to [0.3,1] (mirrored in `bot.ts`) so no bot is indifferent
  to growth. Fixed slow/lazy growth.
- **Anti-jiggle via frame-skip**, not a penalty. A per-tick direction-change *penalty*
  (tried first) collapsed the policy: it learned one constant direction to dodge the
  penalty and all bots drove into a corner. Replaced with `ACTION_REPEAT=3` (one decision
  held for 3 sim ticks) in `env.py`, mirrored in `bot.ts` (re-decide every 3rd tick) —
  smooth motion with no freeze incentive. This is a THIRD py↔ts drift surface.
- `ent_coef`: 0.01 (jiggled) → 0.003 (collapsed) → **0.006** (decisive + exploring).
- Result (3M steps, frame-skip): `ep_rew_mean` climbed −0.48→+0.13 **still rising at 3M**
  (no plateau), entropy −3.37→−2.33 (decisive, not collapsed). Diagnostic `bot.diag.ts`:
  14/16 direction buckets used, no corner-collapse. Growth still modest (undertrained —
  curve was rising) and bots die blind to mothers/viruses (out of v0.7.0 obs scope).
- Added `server/bot.diag.ts` (collapse/steering diagnostic).
- **Spectator "god view" + sim fast-forward** (dev tool to watch bots without playing). New
  `ClientMessage`s `spectate` / `setSpeed`; `state` now carries `simSpeed`. Server tracks a
  `spectators` set, feeds them a whole-world snapshot each tick (snapshot builder extracted
  to a shared `build(aoi)` helper), and `setSimSpeed` reschedules the tick timer (1–10×, also
  seedable via `SIM_SPEED` env). Virtual clock still advances a fixed dt/step, so only
  wall-clock pacing changes — game logic is identical. Client: **Watch Bots** button →
  cell-less spectate; god-view camera auto-frames all cells (smoothed) with mouse-wheel zoom;
  a bottom bar with 1×/2×/4×/8× speed buttons + Exit. Verified end-to-end over a real WS
  connection. Wired through every layer per the project rule (protocol → server → network.ts
  → main.ts → index.html).
- **Sticky mother avoidance** replacing the binary flee: a bot oscillated on the avoidance
  boundary (policy pulls toward the mother's bonus food, flee pushes out → jiggle). Now a
  triggered flee COMMITS for `MOTHER_FLEE_COMMIT` ticks on a tangential arc (`MOTHER_FLEE_ARC`)
  so the bot clears the area decisively instead of vibrating.
- **Mother-avoidance safety net** in `bot.ts` (`updateMotherFlee`): the v0.7.0 obs is blind
  to mothers, so bots drove into them chasing the bonus food they spawn and got eaten (a
  mother eats any cell below ~0.8× its effective mass). A deployment-only rule (NOT trained)
  steers a vulnerable bot directly away from a nearby dangerous mother, overriding the
  policy. Dropped smoke-test deaths from 8 → 0 in 50s. Pure scaffolding until mothers enter
  the observation (v0.7.1 retrain). Bots large enough to *pop* on a mother are left to the
  policy. `MOTHER_AVOID_BUFFER` tunes the clearance.

---

## v0.7 — 2026-06-08 (Phase 2 — training pipeline: sim + env + PPO, parity-verified)

Goal: everything needed to start training, with the anti-drift guard proven. The TS
side + Python sim + parity test are fully verified here; the SB3 training scripts are
written and syntax-clean but await a Python 3.11/3.12 venv with deps to run end-to-end.

### Added
- **`server/scripted-bot.ts`** — rule-based bot (flee > pop-dodge > attack > eat >
  wander), reads `World` + `CONFIG`. Runtime fallback when `policy.json` is missing/
  invalid; a Python twin in `env.py` is the training bootstrap opponent. Smoke test
  (`server/scripted-bot.smoke.ts`): bot grows 10 → 73 mass by seeking food. **NOT** the
  shipped AI.
- **`training/sim.py`** — pure-Python (stdlib only) port of `world.ts`'s v0.7.0 core:
  move, walls, eat food, eat opponents, split, merge, decay. Mirrors `world.ts` order +
  formulas so they stay in sync. Viruses/mothers/eject/powerups intentionally absent.
- **`server/world.golden.ts`** + **`training/tests/test_parity.py`** — the golden test.
  Dumps a fixed food-free trajectory from the REAL `world.ts`, replays identical state +
  inputs through `sim.py`, asserts cells match. **PASS: 450/450 steps identical** (move/
  split/merge/repel/eat-opponent/decay/walls) + a food-eat micro-check. This is the gate
  that proves the bot trains on the same physics it plays.
- **`training/obs.py`** — versioned obs/action contract (the "interface hash"). 74-dim
  egocentric vector: self(6) + polar food/smaller/bigger(16 each) + reserved zero virus/
  mother channels(8 each) + personality(4). Action `MultiDiscrete([16, 2])` (direction,
  split). Reserved channels mean enabling viruses/mothers later is a SOFT change.
- **`training/env.py`** — Gymnasium env: one learner vs scripted opponents, per-episode
  personality vector fed into obs and weighting the reward (Δmass / kill / death /
  survive) → one shared brain, many behaviors.
- **`training/train.py`** — SB3 PPO, `SubprocVecEnv`, CPU, `--n-envs` (default 8),
  `torch.set_num_threads(1)` + `OMP_NUM_THREADS=1` to avoid BLAS oversubscription.
- **`training/export.py`** — trained PPO MLP → `server/policy.json` as plain matrices +
  `interfaceHash` + `configHash` (the two-tier version safeguard). `bot.ts` will run this
  forward pass in TS (no torch needed) — that wiring is the remaining step 5.

### Notes
- Python pipeline is UNVERIFIED end-to-end (deps not installed; local Python is 3.14,
  which torch/SB3 may not support yet — recommend a 3.11/3.12 venv). First `python
  train.py --steps 5000 --n-envs 2` smoke run is where runtime issues get shaken out.

---

## v0.7 — 2026-06-07 (Phase 1 — headless deterministic World + training scaffold)

Goal: extract the game logic into a graphics-free, network-free, **seeded
deterministic** engine — the keystone everything else in v0.7 hangs off (the trainer
will wrap the same logic in Python). No gameplay change; the live game behaves as before.

### Added
- **`server/world.ts`** — all physics/game logic as a `World` class. Three trainable
  properties vs the old `index.ts`: (1) state is **owned by the instance** (no module
  globals → many worlds per process for parallel rollouts), (2) randomness comes from a
  **seeded PRNG** (mulberry32) not `Math.random()`, (3) time is a **virtual clock**
  (`this.now`, advanced by `step()`) not `Date.now()`. `step()` returns `events[]`
  (deaths) instead of touching sockets.
- **`server/world.determinism.ts`** — sanity harness: same seed + same scripted inputs
  → identical trajectory; different seed → different. Doubles as the TS-side anchor for
  the future Python golden test. Run: `npx tsx server/world.determinism.ts`. (PASS.)
- **`training/`** scaffold — `export-config.ts` (emits `config.generated.json` +
  `configHash` from `shared/config.ts`, the single source of truth), `requirements.txt`
  (CPU torch + SB3 + gymnasium), `README.md` (the anti-drift contract + two-hash
  safeguard + v0.7.0 scope), `tests/` (golden-test placeholder), `.gitignore`.

### Changed
- **`server/index.ts`** is now a thin **network wrapper** around `World`: serves
  client + WS, maps sockets↔player ids, turns client messages into `World` input, and
  each tick steps the world, delivers death events to sockets, builds the leaderboard,
  and builds per-viewer AOI snapshots from `World` state. It computes **no** authoritative
  game state. Wire format unchanged (`shared/protocol.ts` untouched). `sendSnapshots`
  now skips world players with no socket (forward-compat for bots).

### Notes
- Behavior-neutral cleanup folded in: explosive respawn timing now uses the virtual
  clock like every other timer (was the lone `Date.now()` in `eatExplosives`).
- Scope locked for v0.7.0: bots will ignore the 4 powerups (faster first training run);
  scripted rule-based bot returns as training scaffolding + runtime fallback (not the
  shipped AI). See `docs/v0.7-rl-bots-plan.md`.

---

## v0.7 — 2026-05-31 (AI players — planning)

### Added
- **`docs/v0.7-rl-bots-plan.md`** — agreed design for CPU players via Reinforcement
  Learning (max 10 bots; PyTorch + Stable-Baselines3; one shared brain conditioned on a
  personality vector; headless deterministic `World` extraction as the keystone; TS↔Python
  drift guarded by golden tests). No code yet — planning only.

---

## v0.6.8 — 2026-05-31 (Server load reduction)

Goal: cut per-tick CPU + allocation so TPS stops collapsing after ~1 min. The
slow-mo is global (one Node process, one 30 Hz tick, shared state): when a tick
exceeds 33 ms, `setInterval` just runs late, so effective TPS = 1000/tick_ms and
*every* client — including fresh joiners — drops into slow-mo together.

### Fixed
- **Food over-serialization** (`server/index.ts` `sendSnapshots`). Was pushing the
  live `ServerFood` into the snapshot, so `JSON.stringify` emitted `vx/vy/friction/
  transient` **and the whole `source` Mother object** for every pellet — 3-4× bloat
  on the largest array, per viewer, 30×/s. Now pushes a minimal `{x, y, color}`.

### Changed
- **`food.count` 4000 → 1500** (`shared/config.ts`). Snapshots are effectively
  whole-map (see AOI note), so snapshot build + JSON cost + the per-tick food grid
  rebuild all scale with this. Biggest single lever.
- **`aoiHalfExtent` trimmed 1200/800 → 1100/700** (`shared/math.ts`). The render
  buffer is capped at 1920×1080, so the old constants over-estimated the visible
  area; ~20% smaller AOI with no visible pop-in.
- **`player.startMass` 1000 → 10** (`shared/config.ts`). Players now start at the
  mass floor (`minMass`) and grow from scratch. Beyond the gameplay change, this is
  the bigger AOI lever: a small cell zooms in (higher zoom), so its per-viewer AOI —
  and thus snapshot size — shrinks from ~whole-map to a local neighborhood, which
  also improves scalability as entity/agent counts grow.

### Added
- **`CONFIG.virus.maxCount = 60`** + cap check in `feedViruses`. Viruses were only
  ever added (never removed), so they accumulated over a session and grew tick +
  snapshot cost. At the cap, a fed virus no longer shoots a new one.
- **Effective-TPS metric + in-game HUD readout.** The server now tracks an EMA of
  the *real wall-clock interval between tick starts* (not just tick compute time),
  which is the only thing that reveals CPU throttling/steal — a descheduled process
  still computes a tick in <1 ms but fires it late, so duration looks fine while TPS
  collapses. This `tps` is sent in every `state` snapshot and logged in the `[tick]`
  line. The client renders a bottom-right `#netstat` readout `Server N TPS · Net N/s`,
  color-coded (green ≥25 / amber ≥15 / red <15). `Net` is the client-measured
  snapshot receive rate. Reading them together localizes lag: low Server = CPU
  throttle; Server fine + low Net = network. Wired through `protocol.ts` (`state.tps`)
  → `server/index.ts` → `network.ts` (`Snapshot.tps`, `Network.recvHz`) → `main.ts`
  → `index.html`. Version label bumped to v0.6.8.

### Outcome
- **Resolved.** Deployed to Fly (`shared-cpu-1x`, region `sin`) and confirmed over
  multiple play sessions via the new HUD + `[tick]` logs: Server TPS holds ~30 with
  no slow-mo and entity counts stay flat. No CPU bump needed — stayed on
  `shared-cpu-1x`.
- Scaled the app to **a single machine** (`fly scale count 1`). Game state is
  in-memory per machine, so multiple machines would mean multiple disconnected
  worlds; one machine keeps a single shared world.

### Validating in future
- Watch the in-game `Server N TPS · Net N/s` readout, or `fly logs` `[tick]` lines.
  Green / ~30 = healthy. If Server TPS drops with flat entity counts under load it's
  the CPU floor — cheapest next step is `fly scale vm shared-cpu-2x --memory 1024`
  (~2× price; not the ~5× of `performance-1x`).

---

## v0.6.7 — 2026-05-25 (Tick instrumentation)

### Added
- **Per-tick duration logging** (`server/index.ts`). Every 90 ticks (~3s at 30 Hz) the server logs a line to stdout (visible via `fly logs`) with:
  - average and max tick duration in ms over the window,
  - `players`, `cells`, `food`, `bonusFood`, `viruses`, `blobs`, `mothers` counts.

### Why
- After v0.6.6's bonus-food cap, TPS still degraded after ~6 minutes of play. Need actual numbers to distinguish CPU contention (tick climbs while counts stay flat) from state-growth (counts climb in lockstep with tick). This is read-only diagnostic output — no behavior change.

### How to read it
- Healthy 30Hz: `avg ~33ms or less`, counts roughly stable.
- CPU-starved: `avg` climbs, `max` spikes, entity counts essentially unchanged.
- State-growth: `avg` climbs alongside one of the entity counts (most likely `viruses` — see `feedViruses` adds new viruses without removing originals).

---

## v0.6.6 — 2026-05-25 (Cap unbounded bonus food)

### Added
- **`CONFIG.mother.maxTotalBonusFood = 1000`** — world-wide cap on live BONUS mother food (the uncapped, consumedMass-driven pellets). When total bonus food across all mothers reaches this, new bonus pellets are **skipped** (consumedMass still drains, so engorged mothers still shrink back to base size). Natural mother food (the base `foodPerSpawn` pellets) is still per-mother capped by `maxSpawnedFood` and unchanged.

### Changed
- **`server/index.ts`** now maintains a `bonusFoodCount` counter, incremented in `mintMotherFood` (when `counted=false`) and decremented in `sweepEatenFood` (when a transient pellet with no `source` is removed — that's the unique signature of bonus food). `motherSpawnFood`'s bonus loop checks the world cap before each push.

### Why
- Symptom: server tick started at ~normal then dropped to ~4 TPS over a few minutes ("slow-motion gameplay"). Diagnostic profile of unbounded data growth. Bonus food never expired by design ("food won't be removed"), so over a session the food array grew, the food spatial grid rebuild grew, the per-viewer snapshot JSON grew, and tick CPU climbed past the 33ms budget — especially painful on Fly's `shared-cpu-1x` (1/16 core).
- This cap stops the unbounded growth without changing gameplay meaningfully: a player feeding a mother still gets a long stream of bonus food, just not literally infinite. The mother's effective mass still drains to 0 over time.

### Notes
- Even with this cap, `shared-cpu-1x` is a thin slice (1/16 of a CPU core) for a 30Hz real-time server. If TPS still degrades under heavy play after this fix, bumping VM class to `shared-cpu-2x` or `performance-1x` is the next move (`fly scale vm <kind> --memory 1024`).

---

## v0.6.5 — 2026-05-25 (Server stability take 2: more RAM, fewer allocs)

### Changed
- **VM memory 512 → 1024 MB** (`fly.toml`). After v0.6.4 disabled `permessage-deflate`, OOMs moved from V8 heap to **process-out-of-memory on `ArrayBuffer::NewBackingStore`** — native memory (Buffers, socket send queues) was getting starved at 512 MB. 1024 MB gives both the JS heap and native allocations comfortable room.
- **Removed `NODE_OPTIONS=--max-old-space-size=400`** from the `Dockerfile`. That explicit cap was the right call on a 512 MB VM but counterproductive on 1024 MB — Node auto-sizes the heap sensibly on 1 GB+ and leaves native memory enough room. The explicit override at 400 MB was actively contributing to native-side OOM.
- **Tick rate 60 → 30 Hz** (`shared/config.ts CONFIG.tickRate`, CLAUDE.md updated). Halves snapshot allocations and outgoing bandwidth per second. Adds ~16 ms back to the worst-case input → reaction time; the 50 ms interpolation buffer plus the Singapore region's low ping keep perceived lag well below the v0.5.x baseline.

### Notes
- Cost: ~$2–4 / month extra on Fly for the bigger VM. Cheap insurance against player-visible crashes.
- If OOMs still appear under heavy play, the next layer to address is **option C** (cap unbounded mother bonus food, since uneaten food accumulates indefinitely per the "food won't be removed" design and inflates snapshot size over a long session).
- The v0.6.4 disconnect banner stays — even with a stable server, the banner is a clear UX signal whenever connectivity does drop.

### Changed
- **`perMessageDeflate` disabled** (`server/index.ts`). The `ws` library docs warn that WebSocket compression can consume large amounts of memory under sustained high-volume traffic; on Fly with 60 Hz snapshots and 512 MB, Node was V8-heap-OOMing every 3–7 minutes (`FATAL ERROR: Reached heap limit`). Disabling compression has stopped the leak in testing. Snapshots are larger on the wire but bandwidth was not the constraint.
- **Explicit V8 heap limit in `Dockerfile`**: `ENV NODE_OPTIONS="--max-old-space-size=400"`. Without this, Node auto-derives a smaller heap from VM memory (~280 MB on a 512 MB container), throwing heap-limit errors before the OS would OOM-kill. Pinning it to 400 MB uses most of the available RAM as heap and prevents the artificial undersize.

### Added
- **Disconnect detection in the client** (`src/main.ts`, `index.html`). If no server snapshot has arrived in **2 seconds**, the client:
  - shows a red **"Lost connection to server — reconnecting…"** banner near the top of the screen, and
  - **pauses MVP prediction** so the local cell freezes at its last known position instead of drifting off (which used to look like the cell was "moving but doing nothing" — confusing because the server was actually dead).
  This makes server failures legible to players instead of looking like the client itself broke.

### Notes
- v0.6.3's client-side prediction was not the cause of the apparent regressions earlier; the underlying server OOMs were repeatedly killing the WebSocket, and the local prediction kept moving the player's cell after disconnect, masquerading as "prediction bug". With (A) the compression off, (B) the heap fixed, and (D) the disconnect indicator in place, the failure mode is both *less likely* and *visible when it happens*.

---

## v0.6.3 — 2026-05-22 (Client-side prediction MVP)

### Added
- **Client-side prediction of your own cells (movement-only).** The render path now keeps a `predictedSelf` map per cell and advances each cell toward the current mouse target using the same `speedOf(mass)` math the server runs. Each frame: reconcile predicted vs server interpolated state (snap if diverged > 150px, otherwise gentle lerp factor 0.05 to bleed off drift), then advance by `dt`. Buffs (speed, rage) mirrored using the existing `CellSnapshot.speedBuffRemainingMs` / `raged` fields. World-bound clamping mirrors the server.

### Notes
- Removes ~RTT + interpolation buffer of perceived input lag from **your** cell — movement should feel instant. Other players' cells, eating, splits, decay, virus/mother pops, and sibling repulsion remain server-authoritative (~RTT old, as before — that's the cost of cheat-proof authority).
- Movement-only by design: we don't predict eating, splits, ejects, pops, or repulsion. On any discontinuous event the predicted position will diverge from server; the snap-on-large-divergence rule handles it (splits trigger a snap because new cell IDs appear seeded from server, and old cell positions snap when their launch travel exceeds 150px).
- Touched files: `src/main.ts` only (~80 LOC). No server changes, no protocol changes.

### Tuning knobs
- `PREDICT_SNAP_DIST_SQ` in `src/main.ts` (default 150² px²): bigger ⇒ more tolerance before snapping. Lower if you see warps on near-edge play; raise if you see snap-back jitter during normal motion.
- `PREDICT_DRIFT_LERP` (default 0.05): bigger ⇒ stronger pull toward server each frame. Raise if cells drift forward of server too aggressively; lower if movement feels dragged-back.

---

## v0.6.2 — 2026-05-22 (Latency quick-wins)

### Changed
- **Tick rate 30 → 60 Hz** (`shared/config.ts CONFIG.tickRate`). Halves the per-tick wait (≈33ms → ≈17ms) and doubles snapshot frequency. Server CPU and outbound bandwidth roughly double — fine for a Fly.io small machine and a handful of players. CLAUDE.md architecture invariant updated to match.
- **Client interpolation buffer 100 → 50 ms** (`RENDER_DELAY_MS` in `src/main.ts`). Cuts ~50ms off perceived input lag. Trade-off: more visible motion jitter if a snapshot is late (mitigated by the higher tick rate; snapshots now arrive every ~17ms).
- **WebSocket `permessage-deflate` enabled** (`server/index.ts`, `WebSocketServer({ perMessageDeflate: true })`). Snapshots are JSON-heavy with lots of repeated keys/colors; typical compression ratio is 3–5×, which translates to lower latency on slow uplinks (less to push). Modest CPU cost.

### Notes
- These are the "quick wins" before considering client-side prediction. Combined they should shave roughly **~65 ms** off perceived input lag and feel smoother on a modest connection. If lag still feels bad, the next step is client-side prediction of the local cells (movement only, no interaction prediction), which removes ~RTT from the feel of your own movement at the cost of meaningful code complexity.

---

## v0.6.1 — 2026-05-22 (Fly.io deployment)

### Added
- **`Dockerfile`** — single-stage Alpine Node 22 image that runs `npm ci`, `npm run build`, then `npm start`. Reads `PORT` from the env so Fly.io can pick the port.
- **`.dockerignore`** — excludes `node_modules/`, `dist/`, `.git/`, `*.md`, etc. from the build context for a smaller, safer image.
- **`DEPLOY.md`** rewritten as a focused Fly.io guide (install `flyctl` → `fly launch` → `fly deploy`, with `fly.toml` recommendations and cost expectations).

### Removed
- Previous `DEPLOY.md` (port-forward + DuckDNS walkthrough) — that route is no longer the deployment target. Single-origin server code remains in place (host-agnostic and required by Fly.io anyway).

### Changed
- **Game title renamed** from "Agar Clone" to **"Agar.io Retro"** — both the browser tab `<title>` and the `<h1>` on the start/death overlay.

---

## v0.6.0 — 2026-05-21 (Single-origin deploy)

### Changed
- **The game server now serves the built client *and* the WebSocket on one port.** Previously the client (Vite, :5173) and the ws server (:8080) were separate origins, which can't be exposed through a single tunnel/host and breaks `wss` on an `https` page. `server/index.ts` now wraps the ws server in a Node `http.createServer`: static requests are served from `dist/` via `sirv` (SPA fallback), and only `Upgrade` requests to `/ws` are handed to the `WebSocketServer` (`noServer` + manual `handleUpgrade`). Listens on `process.env.PORT || CONFIG.port` for PaaS portability.
- **Client connects to its own origin.** `src/main.ts` now derives the socket URL as `` `${wss|ws}://${location.host}/ws` `` instead of the hardcoded `ws://host:8080`, so it works behind TLS/tunnels automatically.
- **Vite dev proxy** forwards `/ws` → `ws://localhost:CONFIG.port` (`vite.config.ts`), so the dev flow (`npm run dev`) uses the identical single-origin connection path as production.

### Added
- **`npm start`** script (`tsx server/index.ts`) — runs the production server serving `dist/` + `/ws`.
- **`sirv`** dependency for static file serving.
- `.claude/settings.local.json` added to `.gitignore` (machine-local, no longer tracked).

### Notes
- Build + run for a public deploy: `npm run build` → `npm start` → expose port `8080`. The single-origin server serves both client and `wss` on the same port.

---

## v0.5.18 — 2026-05-21 (HUD Update)

### Added
- **"Leaderboard" title** above the leaderboard list (uppercase header with a divider).
- **Self-highlight in the leaderboard:** your own entry renders in red/bold. `LeaderboardEntry` now carries the owner `id` so the client can match it against `net.myId` (name-matching would collide on duplicate names).
- **Drop-down animation** on the start/death overlay: the panel slides in from the top each time the overlay appears.
- **Death dimming:** when you die, the overlay background darkens (a `dead` class on the overlay) to push focus to the death message; cleared on respawn.
- **Scrollable special-cell guide** on the start screen, replacing the plain-text blurb. Lists every special cell (virus, mother, speed, anti-aging, explosive, magnet) with a colour swatch and a one-line description of what it does.

---

## v0.5.17 — 2026-05-21 (Tune mother mint cap; decouple drain from cap)

### Added
- **Version number** in the bottom-right corner of the start/death overlay.

### Changed
- **`mother.maxSpawnedFood` 800 → 250.** Now that the cap is per-mother (v0.5.16), 800 × 20 mothers could mint up to 16k pellets. 250 caps the world at ~5k minted (250 × 20) on top of the 5k base field.
- **`consumedMass` now drains every spawn regardless of the mint cap.** Previously the drain happened per-pellet inside the mint loop, so when a mother hit `maxSpawnedFood` (e.g. its food wasn't being eaten) it stopped minting *and* stopped draining — staying engorged forever. The intended bonus-pellet drain is now applied up front, before minting, so the mother always shrinks back to base size over time even if the cap blocks the actual pellets.

### Fixed
- **An engorged mother that hit its food cap never spawned food again.** The per-mother cap (`maxSpawnedFood`) was applied to *all* minted food, so once a mother's pellets weren't being eaten fast enough it stalled at the cap and stopped producing — even while engorged from eating players. Mother food is now split into two streams:
  - **Natural food** (the base `foodPerSpawn` pellets) — still subject to the per-mother cap (counts toward `spawnedFood`, freed when eaten).
  - **Bonus food** (converted from `consumedMass` after eating player cells) — **ignores the cap** and is minted every spawn until `consumedMass` drains to 0, so a mother that grinds up players keeps pumping out food no matter how much is already on the field. Bonus pellets are uncounted (`source = null`) so they never block natural food.
  - No mother food is expired/removed except by being eaten — accepted that heavy player-grinding can grow the field's total food (rare in practice).

---

## v0.5.16 — 2026-05-21 (Mother food cap is per-mother)

### Fixed
- **Mothers stopped producing food once the global mint cap was hit.** `maxSpawnedFood` was a single world-wide counter (`transientFoodCount`), so whichever mothers were processed first in the tick used up the whole budget and the rest minted nothing. The cap is now **per-mother**: each `Mother` tracks its own live minted food (`spawnedFood`), incremented on mint and decremented when that pellet is eaten (each `ServerFood` records its `source` mother). Total minted food across the world can now reach `count × maxSpawnedFood`.

---

## v0.5.15 — 2026-05-21 (Mother food no longer drains the map)

### Fixed
- **Mothers no longer drain the field of food.** `motherSpawnFood` used to recycle pellets from the fixed 5000-food pool — relocating them to the mother — so many/engorged mothers vacuumed the whole map's food into clusters. It now **mints new transient food** instead, leaving the 5000 field pellets untouched.

### Added
- **Transient (mother-minted) food:** marked `transient` on `ServerFood`; removed when eaten (via `sweepEatenFood`) rather than respawning, so it doesn't permanently inflate the field. Total minted food is capped at `mother.maxSpawnedFood` (800) so it can't grow unbounded if uneaten. Base field food is unaffected and still respawns on eat.

---

## v0.5.14 — 2026-05-21 (Mother eats small cells and engorges)

### Added
- **The mother now eats player cells** with `mass < consumeMassRatio × effectiveMass` — the threshold scales with the mother's current (engorged) size, starting at 0.8 × 300 = **240** and growing as it eats. The eaten cell is removed (its owner dies if it was their last cell, killedBy "Mother").
- **`Mother.consumedMass` pool:** eating a cell banks **90%** of its mass (`consumeConvertRate`). This pool drives three things:
  - **Size:** effective mass = `mass + consumedMass × consumedSizeFactor` (linear, factor 1) → bigger collision radius (`motherEffectiveMass`) and bigger render (snapshot now sends effective mass).
  - **Food spawn rate:** each spawn emits `foodPerSpawn` base pellets plus `floor(consumedMass × foodPerConsumedMass)` bonus pellets.
  - **Drain:** each bonus pellet subtracts `foodMassCost` from `consumedMass` (always ≥1 bonus while >0), so size and spawn rate ramp back to normal as the pool empties to 0.
- **Food launch speed scales with the mother's radius** (`foodInitialVelocity × effR/baseR`) so pellets still clear the body when the mother is engorged instead of hiding under it.
- **`popThreshold` also scales** with effective mass (`popThreshold × effectiveMass/mass`), so a bigger mother needs a bigger cell to pop it. Popping now yields the mother's **full effective mass** (`300 + consumedMass`) instead of just the base 300.

### Notes
- The three coefficients (`consumedSizeFactor`, `foodPerConsumedMass`, `foodMassCost`) are placeholder values — the size/rate equations are easy to retune in `config.ts`.
- Both thresholds scale together, so the harmless band between consume (`0.8×eff`) and pop (`1.33×eff`) holds its proportion as the mother grows.

---

## v0.5.13 — 2026-05-21 (Mother is now virus-style + magnet glow tuning)

### Changed
- **Magnet glow tuning:** glow opacity 0.2 → **0.45**, glow radius now matches the pull range exactly (`r × magnet.pullRadiusMultiplier` = 1.6×, was a fixed 1.45×), and the pull-range indicator ring opacity ~0.1 → **0.5** (still gently pulsed).
- **Mother is no longer eaten by small cells.** The old rule let any cell with `mass < mother.mass` (300) consume it. Now the mother behaves like a virus: only cells with `mass >= mother.popThreshold` (**400**) interact, popping into pieces and gaining the mother's mass; smaller cells pass by harmlessly. Added `mother.popThreshold: 400`; `eatMothers` gate changed from `c.mass >= mother.mass` to `c.mass < mother.popThreshold`.

---

## v0.5.12 — 2026-05-21 (Magnet: visible gradual pull + dimmer glow)

### Changed
- **Magnet pull range 1.25× → 1.6×** cell radius (`magnet.pullRadiusMultiplier`), and **`pullLerp` 0.3 → 0.12**. The old range barely exceeded the eat radius and the high lerp closed that gap in ~1 tick, so food appeared to be consumed the instant it entered range. The wider range + gentler easing make food visibly stream across the gap and only get eaten when it actually reaches the cell body (`eatFood`, radius `r`).
- **Magnet cell glow dimmed** (alpha 0.45 → 0.2).

---

## v0.5.11 — 2026-05-21 (Magnet tuning: nearest-cell pull + range indicator)

### Changed
- **Magnet pull range 1.15× → 1.25×** cell radius (`magnet.pullRadiusMultiplier`).
- **Food is now pulled toward the nearest covering buffed cell** instead of every in-range cell at once. `applyMagnet` collects all buffed cells, and each food defers to any closer buffed cell that also covers it — so it streams toward one cell rather than being tugged between several.

### Added
- **Faint pull-range indicator** drawn around magnet-buffed cells: a low-alpha dashed purple ring at the pull radius, gently animated (marching dash + subtle alpha pulse) to hint at the suction. Purely cosmetic, time-driven by `performance.now()`.

---

## v0.5.10 — 2026-05-21 (Magnet cell + pickup hitbox & pop-cap bug fixes)

### Added
- **Magnet cell** — a new player-wide buff pickup, drawn as a **purple circle with a red horseshoe-magnet logo** (`drawMagnet`). While active (30s), food within `cell radius × magnet.pullRadiusMultiplier` (1.15) of any of the player's cells is eased toward that cell each tick (`magnet.pullLerp`) and consumed by the normal eat pass — implemented in `applyMagnet` (runs before `eatFood`). Buffed cells get a purple glow + a `🧲` buff-HUD entry. Sizing mirrors the explosive (`mass: 80`, `count: 5`, `consumableMinMass: 1`, `respawnInterval: 2500`). Wired through every layer (config, `MagnetSnapshot` + `magnetBuffRemainingMs`, server entity/grid/respawn/`eatMagnets`/`magnetUntil`, network, render, main).

### Fixed
- **Large cells could not consume explosive / anti-aging (and speed) pickups even while sitting on top of them.** The eat test compared distance against the *pickup* radius from the cell's center, so once a cell's radius exceeded the pickup's, its center never got close enough. Now the consume radius is `max(cellRadius, pickupRadius)`, so a big cell covering a pickup consumes it. Applied to `eatSpeedCells`, `eatExplosives`, `eatAntiAgings`, `eatMagnets`.
- **Virus/mother pops could push a player's cell count over `player.maxCells`.** `popCell` forced a minimum of 2 pieces, so popping while at the cap added a cell. Now: if the owner is at the cap (no free slots) the cell just **absorbs the mass** (no split); otherwise it splits into at most `freeSlots + 1` pieces (capped at 8) so the total stays within `maxCells`, with mass divided evenly across the pieces.

---

## v0.5.9 — 2026-05-21 (bottle tuning + open consumption + random food friction)

### Changed
- **Bottle shapes are now proportion-driven** via a `BottleShape` preset per pickup (`EXPLOSIVE_BOTTLE`, `ANTIAGING_BOTTLE`) instead of hardcoded fractions in `bottlePath`.
  - Explosive: **shorter neck** (taller body).
  - Anti-Aging: **shorter, wider triangle body**, shorter neck, smaller mouth.
- **Anti-Aging bottle now has an hourglass icon** in its body (`drawHourglass`).
- **`explosive.consumableMinMass` 105 → 1** and **`antiAging.consumableMinMass` 330 → 1** — any cell can now consume either. **`antiAging.mass` 200 → 80** (explosive stays 80).
- **Mother food friction is now randomized per shot** in `[0.85, 0.9]`. Replaced `mother.foodFriction` with `foodFrictionMin` / `foodFrictionMax`; added a `friction` field to `ServerFood` set by `randomFoodFriction()` on each mother shot and applied in the food-movement loop.

---

## v0.5.8 — 2026-05-21 (bottle pickups + Anti-Aging cell)

### Added
- **Anti-Aging cell** — a new player-wide buff pickup. Eating one cuts mass decay by 50% (`antiAging.decayMultiplier: 0.5`) for 30s. Rendered as an **orange triangle (flask) bottle** with an orange glow on buffed cells and an `⏳` entry in the buff HUD. Only big cells can take it (`consumableMinMass: 330`); `mass: 200`, `count: 5`, `respawnInterval: 2500`. Wired through every layer: `antiAging` config block, `AntiAgingSnapshot` + `antiAgingBuffRemainingMs` on `CellSnapshot`, server entity/grid/respawn-queue/`eatAntiAgings`/`antiAgingUntil` on the player + decay-loop multiplier, `network.ts` Snapshot, `render.ts` draw + glow, `main.ts` state passing + buff HUD.
- `bottlePath()` render helper traces a bottle outline (wide mouth, thin neck, `rect` or `triangle` body) inscribed in the cell's radius — purely cosmetic, collision stays a circle. `drawBurst()` draws the explosive starburst icon.

### Changed
- **Explosive cell restyled** from a dark-red square-with-X to a **rectangular bottle with a red outline** and a yellow explosive-burst icon in the body. Hitbox is unchanged (circle of `radiusOf(80)`, eater's center must enter).
- **`explosive.count` 8 → 5.**
- **`mother.foodFriction` 0.86 → 0.875** (centered in the 0.85–0.9 range).

---

## v0.5.7 — 2026-05-20 (mother food friction + render cap)

### Changed
- **Mother-shot food now slows down and settles near the mother** instead of flying at constant speed to the world edge. Replaced `mother.foodSpeed` with `mother.foodInitialVelocity: 500` + `mother.foodFriction: 0.86`. Food is launched fast enough to clear the mother's body, then friction (applied per tick in the food-movement loop) bleeds off speed until it snaps to rest, forming a loose ring of pellets around the mother. The boundary clamp still applies as a fallback.
- **Render buffer is now capped at `maxRenderWidth: 1920 × maxRenderHeight: 1080`.** Previously a larger OS window enlarged the canvas drawing buffer, letting you see (and navigate) more of the map — effectively a zoom-out exploit on big monitors. Now `resize()` scales the buffer down to fit within the cap while CSS still stretches the canvas to 100vw/100vh, so oversized windows **zoom in** rather than revealing more world. Same scale on both axes preserves aspect ratio. Mouse input converts display px → buffer px so aiming stays accurate when the buffer is scaled.

### Removed
- `mother.foodSpeed` (replaced by `foodInitialVelocity` + `foodFriction`).

---

## v0.5.6 — 2026-05-20 (mother shoots + mother-pop)

### Changed
- **Mother no longer clusters food in a ring around itself.** Instead it shoots food from its origin at a random angle, constant speed (`mother.foodSpeed: 150 px/sec`). Food keeps moving at constant speed (no friction) until it reaches the world boundary, where it stops and becomes a regular static pellet. Removed `mother.foodRadius`. Added `vx`/`vy` to `ServerFood` and a movement loop in tick (skipped for stationary food, so the 5000-pellet loop is still cheap).
- **Eating a mother now pops the cell like a virus.** Unified `popCellOnVirus` into a generic `popCell(c, addedMass, now)` helper. `eatMothers` calls `popCell(c, CONFIG.mother.mass, now)`; `handleVirusCollisions` calls `popCell(c, CONFIG.virus.mass, now)`. Net effect: small cells (mass < 300) that touch a mother now fragment into up to 8 pieces with total mass = `cell.mass + 300`, same shape as virus pop. No more "free +300 mass with no downside".

---

## v0.5.5 — 2026-05-20 (bug fix: NaN blob crash + eject spam)

### Fixed
- **Server crash on eject from very small cells.** When a cell ejected with `mass < eject.costMass`, `c.mass -= costMass` went negative, `radiusOf(negative) = NaN`, blob inherited `x: NaN` / `y: NaN`, and next tick's `blobGrid.rebuild` crashed on `buckets[NaN].push`. Fix: compute radius from pre-subtract mass.
- **Eject spam at minimum size.** With `eject.minCellMass: 10` and `costMass: 16`, a player at the `minMass: 10` floor could spam W and produce free blobs (the clamp introduced in the NaN fix made the exploit silent rather than crashing). Now `doEject` requires `cell.mass >= max(eject.minCellMass, player.minMass + eject.costMass)` — effectively 26 mass with current values. The config-level `eject.minCellMass: 10` stays as the user-facing intent; the additional check enforces mass conservation.

---

## v0.5.4 — 2026-05-20 (minMass independent of startMass)

### Added
- **`player.minMass: 10`** — new config value separating the spawn mass (`startMass`) from the absolute floor any cell can shrink to.

### Changed
- Decay-floor clamp in server tick now uses `CONFIG.player.minMass` instead of `CONFIG.player.startMass`.
- `fragmentCell` piece-mass clamp now uses `minMass`.
- Cells spawn at `startMass`, decay toward `minMass`, and stop there. With production `startMass: 10` the behavior is unchanged from before; with testing `startMass: 100` cells correctly shrink down to 10 instead of being held at 100.

---

## v0.5.3 — 2026-05-20 (eject threshold)

### Changed
- **`eject.minCellMass: 35 → 10`** and removed the startMass-coupled safety check in `doEject`. The threshold is now a flat 10 regardless of `startMass`. With production `startMass: 10`, ejecting at 10 mass still triggers a small mass-creation effect via the decay floor — intentional, as it enables small-cell ejection for feeding/feeding-viruses gameplay.

---

## v0.5.2 — 2026-05-20 (rage rework + speed-buff player-wide)

### Changed
- **Speed buff is now player-wide, not per-cell.** Eating a speed cell sets `ServerPlayer.speedBuffUntil`; all of that player's cells (current and future) move at +20% for 30s. Removed `Cell.speedBuffUntil` and all the inheritance/merge propagation logic — much cleaner.
- **Rage struck cell loses 20% mass before fragmenting.** When a raged cell touches an opponent: `victim.mass *= 0.8`, then `fragmentCell(victim)`. The raged cell itself still fragments at full mass. Net effect: each rage contact is a small mass tax on the victim plus the chaos of fragmentation.
- **Raged cells repel siblings.** Previously raged cells skipped both merging (correct) and repulsion (bug — they'd pass through their own siblings). `repelSiblings` now keeps repulsion active whenever either cell is `raged`, regardless of merge cooldown.
- **`explosive.consumableMaxMass: 105` → `consumableMinMass: 105`.** Semantic flip: only cells with `mass >= 105` can eat the explosive. Big players take the risk now, not small ones. Updated server check accordingly.

---

## v0.5.1 — 2026-05-20 (follow-up tweaks)

### Changed
- **Speed cell**: visual size reduced from mass 150 → **60** (small powerup pellet feel). Removed `consumableMaxMass` field — any cell can now consume a speed cell regardless of mass.
- **Raged cells refuse to merge**: `mergeSiblings` now skips any pair where either cell is `raged`. Rage prevents recombination until the rage state ends (i.e., until contact triggers explosion).
- **Rage-contact behavior**: instead of instantly removing the opponent's cell, both the victim AND the raged cell now **fragment into 6 random-size pieces** (mass conserved per cell, capped by `maxCells`). Unified the logic into a shared `fragmentCell(c, now)` helper. Net effect: rage now causes chaos rather than instant kills — a small attacker can be effectively neutralized for a while, while the raged player also loses their consolidated mass.

### Naming note
Kept `popThreshold` for viruses (trap activates when `cell.mass >= threshold`) distinct from `consumableMaxMass` for mother/explosive (only cells where `cell.mass < max` can eat). They serve opposite semantic purposes; a single name would mislead. Speed cell now has no restriction so the field was simply removed.

---

## v0.5 — 2026-05-20

### Added
- **Speed cells** (`shared/config.ts:speedCell`, server arrays + grid): light-blue cells of mass 150, consumable by cells with mass < 200. Eating grants a 30s **+20% speed buff** on the eating cell. Max 5 in field; eaten ones respawn after 1200ms. New `SpeedCellSnapshot` in protocol; rendered as light-blue circles with a white lightning bolt.
- **Explosive virus** (`shared/config.ts:explosive`): dark-red rectangle of mass 80, consumable by cells with mass < 105. Eating triggers **RAGE** on that specific cell — speed ×2, dark-red glow, kills any opposing cell it contacts. On contact the raged cell **explodes into 6 random-size pieces** (mass conserved). Max 8 in field; respawn after 2500ms. Rendered as dark-red square with a red X.
- **Per-cell buff fields** in `Cell` (server) and `CellSnapshot` (wire): `speedBuffUntil` / `speedBuffRemainingMs`, `raged`. Children inherit buffs on split; survivors take max-of on merge.
- **Buff bar HUD** (`#buffs` in index.html, `renderBuffs` in src/main.ts): bottom-left, above instructions. Shows ⚡ Speed bar draining over 30s and 💥 RAGED indicator. Only visible when a buff is active; stacks vertically.
- **Theme switch** (`themeToggle` button on start screen): toggles a `.theme-light` class on body. Canvas reads colors from `THEMES` table in render.ts via `setRenderTheme`. Persisted in localStorage.
- **Contrast border for extreme cell colors**: cells whose hex color is near-white get a black outline; near-black get a white outline. Prevents "hiding" against the background.

### Changed
- **Mother count** reduced from 5 → 2; **`foodPerSpawn`** from 3 → 2 (less food cluttering each mother).
- **Mother color** changed from dark red → **dark orange** (`#cc6e1f`) so it visually contrasts with the new dark-red explosive virus.
- **Mother no longer grants the split boost.** Eating a mother now only gives +300 mass. Removed `player.boostedSplitMinMass`, `boostedSplitVelocity`, `boostEndsBelowTotal` from config; removed `ServerPlayer.boosted`; removed `CellSnapshot.boosted`; removed gold glow path from `drawCells`. The mother is now purely a food spike with a size restriction.
- **Cell mass label**: now rendered **only on your own cells**. Other players show name but not mass. Server still sends mass for everyone (rendering decides what to display).
- Theme-aware `bg`/`grid`/`worldBorder`/`nameStroke`/`nameFill` for the canvas; HUD/overlay use CSS variables.
- Idle demo loop background also respects the theme via `getBackgroundColor()`.

### Removed
- Boost-related config keys, server state, and rendering paths (see Changed above).

---

## v0.4 — 2026-05-20

### Added
- **Spatial grid** (`server/spatial-grid.ts`): uniform-grid broad-phase for food, blob, virus, and mother lookups. Rebuilt each tick; `forEachInRange` replaces full-array scans.
- **Virus feeding**: ejected blobs absorbed by viruses increment `fedCount`; at 7 feeds, virus shoots a new virus in the last-fed direction (`feedThreshold`, `shootVelocity` in config).
- **Mother cells**: 5 dark-red cells (mass 300) seeded at startup. Each spawns 3 food in a 70px ring every 1.5s. Cells with `mass < 300` eat them; the player gets a **split boost** (lower `splitMinMass: 35 → 15`, higher `splitVelocity: 1200 → 1800`) that ends when total mass falls below 30.
- **Custom cell color**: `<input type="color">` on start screen, sent in `join` message; server validates with hex regex; persisted to localStorage.
- **High-score HUD**: persistent localStorage high score in the top-left, gradient styled.
- **Per-cell mass label**: current mass renders under the owner name in smaller font.
- **Consume / death animation**: cells that disappear from the snapshot while on-screen spawn a shrink + expanding-ring fade (~380ms).
- **Idle demo loop**: drifting colored cells render behind the start overlay before connecting.
- **Unified start / death screen**: removed the separate dead overlay. On death the start screen reappears with a red banner message; name input is auto-focused and selected for one-Enter respawn.
- **Project docs**: `README.md`, `CLAUDE.md`, and this `CHANGELOG.md`.

### Changed
- Snapshot now carries `cells`, `food`, `blobs`, `viruses`, **`mothers`**, `leaderboard`.
- `VirusSnapshot` gained `fedCount`.
- `CellSnapshot` gained optional `boosted` flag for boost glow rendering.
- `ClientMessage` `join` accepts optional `color`.
- Snapshot food and mother filtering now uses spatial grid range query.

---

## v0.3 — Splitting, ejecting, viruses

### Added
- **Splitting** (Space): each cell ≥ 35 mass halves; one piece launches in cursor direction with `splitVelocity`. Cap of 16 cells per player.
- **Merge cooldown**: split pieces have `mergeAt = now + 10s + 25ms × mass`; until then they repel each other; after, they merge on overlap.
- **Ejecting mass** (W): each cell ≥ 35 mass loses 16 mass and emits a 12-mass blob flying toward cursor.
- **Viruses**: green spiky obstacles (20). Cells ≥ 133 mass touching one explode into pieces; smaller cells pass through harmlessly.
- **Multi-cell camera**: weighted centroid + min(mass-zoom, fit-bbox-zoom) so split cells stay framed.

### Changed
- Data model: `PlayerSnapshot` → `CellSnapshot` (cells become first-class with `ownerId`).
- Player "dead" event now fires only when **all** of their cells are eaten.
- Per-cell physics: velocity, friction, target-steering.

---

## v0.2 — Multiplayer

### Added
- Node.js + `ws` WebSocket server at `server/index.ts`, launched via `tsx watch`.
- Server-authoritative game state with 30Hz tick.
- Per-viewer **Area-of-Interest** snapshots so each client only receives nearby entities.
- **Snapshot interpolation**: client renders 100ms behind latest snapshot, lerping between two for smooth 60Hz visuals over 30Hz network.
- Names rendered on cells, leaderboard top-right.
- Death + respawn flow.
- `concurrently` runs client + server with one `npm run dev`.

### Changed
- Game logic moved from browser to server. Client became a thin renderer + input sender.
- Shared `config.ts`, `math.ts`, `protocol.ts` in `shared/` imported by both sides.

---

## v0.1 — Single-player MVP

### Added
- Project scaffolded with Vite + TypeScript.
- HTML5 Canvas full-screen game.
- Player cell follows mouse, eats food pellets, grows, mass decay.
- Mass-based zoom + camera follow.
- 800 food pellets respawning to keep total constant.
