"""Gymnasium environment — lets Stable-Baselines3 "play" sim.py.

Single learner ("ego") trains against scripted opponents (the bootstrap sparring
partners). Each episode samples a PERSONALITY vector (reward weights), feeds it into
the observation, and weights the reward by it — so one shared brain yields many
behaviors (farmer/hunter/coward/...). True self-play (opponents driven by the live
policy) is a later upgrade; scripted opponents get the first "wow" fastest.

Reward (per sim tick), weighted by the episode's personality w = [mass, kill, death, survive]:
    w_mass    * delta_mass * 0.05     grow  (dominant signal — was 0.01)
    w_kill    * kills * KILL_REWARD   eat an opponent (Phase 2c: bonus boosted for salience)
    w_death   * (-1 if ego died)      dying is bad
    w_survive * 0.0005                staying alive ticks up (halved so survival
                                      doesn't outweigh hunting -> lazy bots)
  plus two dense potential-based shaping terms (policy-invariant, can't create loopholes):
    w_mass * NEARFOOD_COEF * (gamma*phi_food' - phi_food)   approach nearest food
    w_kill * NEARPREY_COEF * (gamma*phi_prey' - phi_prey)   approach nearest huntable cell

Phase 2c (2026-06-19): the E14 brain forages + flees well but never hunts and treats corners
as safe (E15). Fixes — a smart PREDATOR opponent (opp0) that split-lunges at cornered/just-
split prey so corners & reckless splits become lethal; a catchable PREY opponent (opp1); ego
sometimes spawns already-grown so hunting opportunities exist; boosted kill reward + dense
prey-approach shaping. Warm-started from E14, mass asymmetry kept, early-stop off.

ACTION REPEAT (frame-skip): one policy decision is applied for ACTION_REPEAT sim ticks
before the next is taken. This is the anti-jiggle mechanism — the bot can't twitch
faster than every few ticks — and unlike a direction-change *penalty* it creates NO
incentive to freeze. server/bot.ts MUST mirror ACTION_REPEAT (re-decide on the same
cadence) or the deployed bot won't match training. (This is a third drift surface,
alongside world.ts<->sim.py and obs.py<->bot.ts.)

Tuning history (2026-06-15):
  - 2M brain: loitered + twitched (survival reward dominated, lazy personalities, high
    entropy -> near-tied direction logits).
  - 5M brain w/ a per-tick direction-change PENALTY: collapsed — the policy learned to
    pick ONE constant direction and ignore the observation (freezing dodges the penalty).
    Bots all drove into a corner. Lesson: never reward-penalize action change; use
    frame-skip instead. Penalty removed; ACTION_REPEAT added; ent_coef raised 0.003->0.006.
"""
from __future__ import annotations

import math
import os

import gymnasium as gym
import numpy as np
from gymnasium import spaces

import sim
import obs as OBS

# one policy decision is held for this many sim ticks (frame-skip). Mirrored in
# server/bot.ts — keep the two in sync. (E6: 3->6 = cosmetic smoothing only; real jiggle
# lever is more training. Kept at 6 since it didn't hurt growth.)
ACTION_REPEAT = 6

# high-score milestone bonus (Phase 1+): a one-time reward each time the bot first reaches
# a new mass tier this episode. Gives an explicit pull toward BIG play, not just nibbling.
# Scaled by w_mass and kept MODEST on purpose — large sparse rewards spike PPO's return
# variance and can destabilize the value function (see plan's calibration caveat).
# first tier lowered 50->25 so the bonus actually fires at the bot's current scale (in E7
# it never reached 50, so the high-score reward was inert).
MASS_MILESTONES = (25.0, 50.0, 100.0, 200.0, 400.0)
MILESTONE_BONUS = 0.5

# Potential-based food-distance shaping (E9): reward REDUCING distance to the nearest food
# each step. Converts the otherwise-sparse eat reward (which only pays at the instant mass
# jumps) into a DENSE navigation gradient, so the bot always has a direction to prefer even
# when no pellet is adjacent. Targets the "move a while, then jiggle once the local patch is
# eaten out" dithering. Form is gamma*phi' - phi with phi = -dist/scale: this is provably
# policy-invariant (Ng et al. 1999) — it CANNOT create a hover-next-to-food loophole or
# change the optimal policy, only make it easier to learn. Weighted by w_mass like the other
# growth signals, and kept small so it's a tiebreaker, not a competing objective.
# Training-only — server/bot.ts does NOT compute reward, so this adds NO drift surface.
NEARFOOD_COEF = 0.5
NEARFOOD_SCALE = 1000.0
GAMMA = 0.997           # must match train.py's PPO gamma for the potential form to be exact

# Phase 2c — make OFFENSE salient (E15: flee was learned, hunting was not, because the kill
# reward was small + rare + drowned out by the dominant food/mass signal). Two levers:
#   1. KILL_REWARD: a flat bonus per kill ON TOP of the mass eaten (a genuine objective
#      change, not policy-invariant). Kept modest — large sparse rewards spike PPO variance.
#   2. Dense "approach huntable prey" shaping (NEARPREY_*): the real fix. Mirrors the food
#      shaping that made foraging work — a potential-based gradient toward the nearest cell
#      the ego can eat, so hunting has a per-step signal instead of a sparse kill spike. It's
#      gamma*phi'-phi with phi=-dist/scale (policy-invariant: cannot create a hover loophole),
#      and weighted by w_KILL so only hunter-personality bots are pulled toward prey — farmers
#      keep farming. Phi=0 when no prey is in range. Training-only; no server/bot.ts mirror.
KILL_REWARD = 1.0
NEARPREY_COEF = 0.5
NEARPREY_SCALE = 1000.0
NEARPREY_RANGE = 1200.0  # only shape toward prey within this radius (bounds the potential)

# capture the LIVE (deploy) world + food density from config BEFORE any override below
_LIVE_W = int(sim.CONFIG["world"]["width"])
_LIVE_H = int(sim.CONFIG["world"]["height"])
_LIVE_FOOD = int(sim.CONFIG["food"]["count"])
_LIVE_FOOD_DENSITY = _LIVE_FOOD / (_LIVE_W * _LIVE_H)

# Phase 2b: optional smaller TRAINING world (env var TRAIN_WORLD, 0 = use deploy size). A
# smaller world = far more opponent encounters + faster sim, so predator/prey events (and
# the hunt/flee rewards) actually fire often. Must stay > VISION(1200) or the bot trains
# seeing the whole map (it only sees a 1200 patch at the 5000² deploy) — 2500 keeps a local
# view. We mutate sim's in-process world dims ONLY (this is the training process; the server
# reads config.ts unchanged, and policy.json's configHash still comes from the on-disk
# config.generated.json, so no version mismatch). Food is rescaled below to hold live density.
TRAIN_WORLD = int(os.environ.get("TRAIN_WORLD", "0"))
if TRAIN_WORLD > 0:
    sim._W["width"] = TRAIN_WORLD
    sim._W["height"] = TRAIN_WORLD


class TrainConfig:
    # Curriculum knob: N_OPPONENTS env var picks the phase. Phase 1 = 0 (food-only, learn
    # to navigate + forage); Phase 2 = e.g. 4 (add sparring partners), warm-started from P1.
    n_opponents = int(os.environ.get("N_OPPONENTS", "0"))
    # match the LIVE game's food DENSITY exactly — config.ts is the single source of truth.
    # When TRAIN_WORLD shrinks the world, scale count ∝ area so pellet density (and thus
    # foraging dynamics + the nearest-food shaping) stays identical to deploy.
    food_count = (round(_LIVE_FOOD_DENSITY * TRAIN_WORLD * TRAIN_WORLD)
                  if TRAIN_WORLD > 0 else _LIVE_FOOD)
    max_steps = 334         # env steps; x ACTION_REPEAT(6) ~= 2000 sim ticks (~66s)
    opponent_vision = 900.0
    # Phase 3: viruses in the training arena. Deploy `virus.count` is temporarily 0 (food-only
    # observation), so we inject them here via TRAIN_VIRUS. Default 12 is an absolute count
    # (not density-scaled) — pick it together with TRAIN_WORLD at launch so a GROWN bot (only a
    # cell >= virus.popThreshold=133 interacts with a virus) meets them often enough to learn
    # the pop/avoid decision. 0 disables (reduces to the food/opponent baseline).
    virus_count = int(os.environ.get("TRAIN_VIRUS", "12"))
    # Phase 3 (mother): same idea as TRAIN_VIRUS — deploy `mother.count` is 0 while the obs is
    # being built up, so inject mothers here via TRAIN_MOTHER. Defaults to 0 so a bare run keeps
    # the virus scenario reproducible; the mother phase sets it explicitly (recommend ~6 for a
    # 2500px world). A mother is only poppable at mass >= 400 (vs a virus's 133), so a GROWN ego
    # is needed to meet the pop affordance — see the widened safe/grown mass ranges in reset().
    mother_count = int(os.environ.get("TRAIN_MOTHER", "0"))
    # Phase 3 context-separation (applies E22's lesson). The predator is normally ALWAYS
    # present, so a pop — which fragments the ego into vulnerable pieces — is almost always
    # punished, and the bot would just learn "never pop" instead of the CONDITIONAL "pop when
    # safe." So in a fraction of episodes (only when viruses + opponents are both on) we spawn
    # NO opponents and start the ego already in pop-range, giving clean "safe boost" practice.
    # The empty vs populated threat channel is what lets the policy learn the conditional.
    safe_episode_prob = float(os.environ.get("SAFE_EP_PROB", "0.35"))
    # Phase 3 (mother hazard, E34): the mother's food LURE tempts a small ego into the deadly body.
    # E33 found pure-learned avoidance was only ~5/16 because the OLD training mother had no lure —
    # so the policy never experienced "lured onto a mother -> eaten." Now the lure is ported
    # (sim.py), and in a fraction of episodes we spawn a SMALL ego right next to a heavily-baited
    # mother so that lethal-temptation experience is frequent and the death penalty can teach
    # avoidance (mirrors the engineered dangerous-pop episodes, E29).
    # E36 recalibration: the E35 retrain at prob 0.25 with NO opponents over-taught timidity —
    # avoidance rose (3->11/16) but hunt/forage/safe-pop all regressed, because in those episodes
    # nothing rewarded APPROACHING anything, so "avoid the lure" generalized to "avoid everything."
    # Fix: drop the frequency (garnish, not main dish) AND keep opponents + the normal food field
    # present, so hunt/flee/forage rewards stay live while the mother is just an added lethal lure.
    hazard_episode_prob = float(os.environ.get("HAZARD_EP_PROB", "0.10"))
    # Phase 2c/2d roles (need N_OPPONENTS >= 3 for all three to exist):
    #   opp0 = PREDATOR      — sees far (hunts the ego, split-lunges, corners it).
    #   opp1 = EASY PREY     — sees little, flees LATE → catchable by plain approach.
    #   opp2 = EVASIVE PREY  — flees at medium range and is only slightly slower than the ego,
    #                          so a tail-chase can't close it: the ego must SPLIT-LUNGE to
    #                          catch it (Phase 2d — teaches the offensive forward-split the
    #                          live bots lacked, E18 P3). opp3+ = spread sparring partners.
    predator_vision = 1200.0
    prey_vision = 350.0
    evasive_prey_vision = 700.0


def _summary(world, pid):
    cx = cy = total = biggest = 0.0
    count = 0
    for c in world.cells:
        if c.owner_id != pid:
            continue
        cx += c.x
        cy += c.y
        total += c.mass
        biggest = max(biggest, c.mass)
        count += 1
    if count == 0:
        return None
    return cx / count, cy / count, total, biggest, count


def scripted_action(world, pid, vision):
    """Python twin of server/scripted-bot.ts (flee > attack > eat > wander).
    Allowed to drift from the TS version — it's only a sparring partner."""
    s = _summary(world, pid)
    if s is None:
        return None
    cx, cy, _total, my_max, count = s
    eat_ratio = sim.CONFIG["player"]["eatRatio"]
    vsq = vision * vision

    threat = prey = None
    threat_d = prey_d = float("inf")
    for c in world.cells:
        if c.owner_id == pid:
            continue
        dsq = (c.x - cx) ** 2 + (c.y - cy) ** 2
        if dsq > vsq:
            continue
        if c.mass >= my_max * eat_ratio:
            if dsq < threat_d:
                threat_d, threat = dsq, c
        elif my_max >= c.mass * eat_ratio:
            if dsq < prey_d:
                prey_d, prey = dsq, c

    if threat is not None:
        return (2 * cx - threat.x, 2 * cy - threat.y, False)
    if prey is not None:
        can_split = (
            my_max >= sim.CONFIG["player"]["splitMinMass"]
            and count < sim.CONFIG["player"]["maxCells"]
            and prey_d < (sim.radius_of(my_max) * 4) ** 2
        )
        return (prey.x, prey.y, can_split)

    nearest = None
    nd = vsq
    for f in world.food:
        dsq = (f.x - cx) ** 2 + (f.y - cy) ** 2
        if dsq < nd:
            nd, nearest = dsq, f
    if nearest is not None:
        return (nearest.x, nearest.y, False)
    return (sim.CONFIG["world"]["width"] / 2, sim.CONFIG["world"]["height"] / 2, False)


def predator_action(world, pid, vision):
    """Phase 2c smart PREDATOR (opp0). A plain tail-chase never catches a faster small prey
    (speed scales inversely with mass), so the ego learned that fleeing — even into a corner —
    always works (E15). This opponent makes corners and reckless splits actually lethal:
      - targets the CLOSEST ego cell → when the ego splits, it picks off a vulnerable piece
        (mass loss / death) → punishes reckless splitting from the environment side.
      - split-LUNGES when the prey is in normal reach, OR from twice as far when the prey is
        pinned against a wall (it can't dodge sideways into the wall) → punishes corner-fleeing.
    Still flees anything bigger, in case the ego outgrows it."""
    s = _summary(world, pid)
    if s is None:
        return None
    cx, cy, _total, my_max, count = s
    eat = sim.CONFIG["player"]["eatRatio"]
    vsq = vision * vision
    W = sim.CONFIG["world"]["width"]
    H = sim.CONFIG["world"]["height"]

    threat = target = None
    threat_d = target_d = float("inf")
    for c in world.cells:
        if c.owner_id == pid:
            continue
        dsq = (c.x - cx) ** 2 + (c.y - cy) ** 2
        if dsq > vsq:
            continue
        if c.mass >= my_max * eat:
            if dsq < threat_d:
                threat_d, threat = dsq, c
        elif my_max >= c.mass * eat:
            if dsq < target_d:           # closest huntable cell (a split piece, if it split)
                target_d, target = dsq, c

    if threat is not None:
        return (2 * cx - threat.x, 2 * cy - threat.y, False)
    if target is None:
        return (W / 2, H / 2, False)

    wall_d = min(target.x, W - target.x, target.y, H - target.y)   # how trapped the prey is
    reach = sim.radius_of(my_max) * 4
    can_split = (
        my_max >= sim.CONFIG["player"]["splitMinMass"]
        and count < sim.CONFIG["player"]["maxCells"]
    )
    trapped = wall_d < 250.0
    lunge = target_d < reach * reach or (trapped and target_d < (2 * reach) ** 2)
    return (target.x, target.y, can_split and lunge)


def prey_action(world, pid, vision):
    """Phase 2c PREY (opp1): the scripted brain on a SHORT leash (small vision) so it forages
    locally and only bolts when a threat is nearly on top of it — i.e. catchable, giving the
    ego a window to practice closing in and split-catching. Never splits (a single body is a
    cleaner target)."""
    cmd = scripted_action(world, pid, vision)
    if cmd is None:
        return None
    return (cmd[0], cmd[1], False)


class AgarEnv(gym.Env):
    metadata = {"render_modes": []}

    def __init__(self, cfg: TrainConfig | None = None):
        super().__init__()
        self.cfg = cfg or TrainConfig()
        self.observation_space = spaces.Box(
            low=-1.0, high=np.inf, shape=(OBS.OBS_DIM,), dtype=np.float32
        )
        self.action_space = spaces.MultiDiscrete(OBS.ACTION_NVEC)
        self.world: sim.World | None = None
        self.ego_id = "ego"
        self._steps = 0
        self._prev_mass = 0.0
        self._next_milestone = 0  # index into MASS_MILESTONES not yet awarded this episode
        self._prev_food_phi = 0.0  # potential of nearest-food distance, carried across steps
        self._prev_prey_phi = 0.0  # potential of nearest-prey distance (Phase 2c hunt shaping)
        self._personality = np.zeros(OBS.PERSONALITY_DIM, dtype=np.float32)
        self._safe_episode = False
        self._active_opponents = 0  # set per-episode in reset()

    # --- helpers --------------------------------------------------------------
    def _spawn_player(self, pid: str):
        self.world.add_player(pid)
        self.world.spawn_player_cells(pid)

    def _ego_mass(self) -> float:
        s = _summary(self.world, self.ego_id)
        return s[2] if s else 0.0

    def _set_player_mass(self, pid: str, mass: float) -> None:
        """Force a freshly-spawned player's cell to a given mass (Phase 2b asymmetry)."""
        for c in self.world.cells:
            if c.owner_id == pid:
                c.mass = mass
                break

    def _place_baited_mother_near_ego(self) -> None:
        """E34 hazard episode: drop a heavily-baited mother ~450px from the ego so its food lure
        pulls the small ego toward the deadly body. consumed_mass primes a big first bonus-food
        burst; spawn_timer=0 mints it on the first step."""
        s = _summary(self.world, self.ego_id)
        if s is None:
            return
        cx, cy = s[0], s[1]
        ang = float(self.np_random.random()) * 2.0 * math.pi
        margin = 300.0
        mx = min(max(cx + math.cos(ang) * 450.0, margin), sim._W["width"] - margin)
        my = min(max(cy + math.sin(ang) * 450.0, margin), sim._W["height"] - margin)
        self.world.mothers.append(sim.Mother(mx, my, consumed_mass=300.0, spawn_timer=0.0))

    def _nearest_food_dist(self) -> float:
        """Distance from the ego centroid to the nearest food pellet (for shaping).
        Linear scan — sim.py has no spatial grid; called once per env-step, not per tick."""
        s = _summary(self.world, self.ego_id)
        if s is None:
            return 0.0
        cx, cy = s[0], s[1]
        best = float("inf")
        for f in self.world.food:
            d = (f.x - cx) ** 2 + (f.y - cy) ** 2
            if d < best:
                best = d
        return math.sqrt(best) if best != float("inf") else 0.0

    def _nearest_prey_dist(self) -> float:
        """Distance from the ego centroid to the nearest cell it can EAT (Phase 2c hunt
        shaping). Returns 0.0 when no huntable cell is within NEARPREY_RANGE, which makes the
        potential 0 → the shaping only acts when prey is actually in reach."""
        s = _summary(self.world, self.ego_id)
        if s is None:
            return 0.0
        cx, cy, _t, my_max, _c = s
        eat = sim.CONFIG["player"]["eatRatio"]
        rng2 = NEARPREY_RANGE * NEARPREY_RANGE
        best = float("inf")
        for c in self.world.cells:
            if c.owner_id == self.ego_id:
                continue
            if my_max >= c.mass * eat:                    # huntable
                d = (c.x - cx) ** 2 + (c.y - cy) ** 2
                if d < best and d < rng2:
                    best = d
        return math.sqrt(best) if best != float("inf") else 0.0

    # --- gym API --------------------------------------------------------------
    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        world_seed = int(self.np_random.integers(0, 2**31 - 1))
        self.world = sim.World(seed=world_seed)
        self.world.spawn_food_field(self.cfg.food_count)
        if self.cfg.virus_count > 0:
            self.world.spawn_virus_field(self.cfg.virus_count)
        if self.cfg.mother_count > 0:
            self.world.spawn_mother_field(self.cfg.mother_count)
        self._spawn_player(self.ego_id)
        # Phase 2c: in ~half of episodes spawn the ego ALREADY GROWN. Hunting can only be
        # practiced when a catchable (smaller) cell exists, but the ego starts at the mass
        # floor (10) where nothing is smaller — so with a floor-only start it never gets a
        # hunting opportunity (E15). The policy is size-RELATIVE (obs encodes log-mass + the
        # relative positions of smaller/bigger cells), so "when I'm bigger than X, chase X"
        # generalizes straight back to the mass-10 deploy start. The other half start at the
        # floor to keep the from-scratch forage→grow curve represented.
        # Phase 3: is this a predator-free "safe boost" episode? Only meaningful when viruses
        # AND opponents both exist (else episodes are already trivially safe or virus-free).
        boostpop_on = self.cfg.virus_count > 0 or self.cfg.mother_count > 0
        self._safe_episode = (
            boostpop_on
            and self.cfg.n_opponents > 0
            and self.np_random.random() < self.cfg.safe_episode_prob
        )
        # hazard episode (E34/E36): small ego beside a baited mother, opponents STILL present —
        # teaches avoid-the-lure without starving hunt/forage. Mutually exclusive with safe episodes.
        self._hazard_episode = (
            not self._safe_episode
            and self.cfg.mother_count > 0
            and self.cfg.n_opponents > 0
            and self.np_random.random() < self.cfg.hazard_episode_prob
        )
        # top of the grown-spawn range: reach the MOTHER pop threshold (400) when mothers are on
        # so mother-pops are practiced, else the virus threshold band (133), else a plain grown
        # hunt spawn. The mother range also spans the eat/harmless boundaries (240/400).
        if self.cfg.mother_count > 0:
            pop_hi = 500.0
        elif self.cfg.virus_count > 0:
            pop_hi = 320.0
        else:
            pop_hi = 150.0

        min_mass = sim.CONFIG["player"]["minMass"]
        if self._safe_episode:
            # start ALREADY in pop-range so the short episode is spent practicing pops, not
            # foraging up from the mass floor (mirrors the grown-ego trick that made hunting
            # learnable, E15). Lower bound 140 clears the virus threshold; pop_hi reaches the
            # mother threshold when mothers are on.
            self._set_player_mass(self.ego_id, float(self.np_random.uniform(140.0, pop_hi)))
        elif self._hazard_episode:
            # SMALL enough that a mother eats us on contact (< consumeThreshold ~240) → the lure is
            # a lethal trap, not a free meal. A baited mother is placed right next to the ego.
            self._set_player_mass(self.ego_id, float(self.np_random.uniform(40.0, 200.0)))
            self._place_baited_mother_near_ego()
        elif self.np_random.random() < 0.5:
            # widen the grown-spawn into pop-range when viruses/mothers are on, so the ego
            # sometimes starts BIG *with the predator present* — the "dangerous pop" lesson
            # (pop->fragment->eaten) that pure flee episodes never reach, because a small ego
            # rarely survives to the pop threshold while being hunted. Without this only the
            # safe-pop side is learned (E29). Floor 30 keeps small-ego "mother eats me" encounters.
            self._set_player_mass(self.ego_id, float(self.np_random.uniform(30.0, pop_hi)))
        ego_mass_now = self._ego_mass()

        # Spawn opponents at VARIED masses so predator/prey dynamics actually exist. Equal-size
        # agents can't eat each other (eatRatio 1.25) → kill/death rewards stay inert and the
        # bot never learns to hunt or flee (E12). Masses are RELATIVE to the ego so the roles
        # hold regardless of the ego's (now randomized) start:
        #   opp0 = guaranteed PREDATOR (1.5–3x ego) → constant flee-pressure.
        #   opp1 = guaranteed EASY PREY (0.3–0.7x ego, floored) → a catchable hunt target.
        #   opp2 = guaranteed EVASIVE PREY (0.5–0.75x ego) → huntable (< ego/1.25) but only
        #          slightly slower, so plain approach can't catch it — forces a split-lunge.
        #   opp3+ = spread prey→threat. Respawns (in step) come back at default mass — fine.
        # safe episodes spawn no opponents (clean empty-threat-channel context for safe pops).
        # hazard episodes KEEP opponents (E36): the baited mother is an ADDED hazard in an otherwise
        # normal small-ego episode, so hunt/flee/forage stay rewarded and avoidance doesn't
        # generalize into blanket timidity (the E35 collapse).
        self._active_opponents = 0 if self._safe_episode else self.cfg.n_opponents
        for i in range(self._active_opponents):
            self._spawn_player(f"opp{i}")
            if i == 0:
                opp_mass = ego_mass_now * float(self.np_random.uniform(1.5, 3.0))
            elif i == 1:
                opp_mass = max(min_mass, ego_mass_now * float(self.np_random.uniform(0.3, 0.7)))
            elif i == 2:
                opp_mass = max(min_mass, ego_mass_now * float(self.np_random.uniform(0.5, 0.75)))
            else:
                opp_mass = float(self.np_random.uniform(10.0, 80.0))
            self._set_player_mass(f"opp{i}", opp_mass)

        # sample a personality: raw weights in [0,1], each interpreted as how much the
        # bot cares about that reward component. Floor the MASS weight to [0.3,1] so no
        # bot is fully indifferent to growing (that produced lazy, non-eating bots); the
        # other weights stay free for behavior variety. server/bot.ts mirrors this floor.
        self._personality = self.np_random.random(OBS.PERSONALITY_DIM).astype(np.float32)
        self._personality[0] = np.float32(0.3 + 0.7 * self._personality[0])
        self._steps = 0
        self._next_milestone = 0
        self._prev_mass = self._ego_mass()
        self._prev_food_phi = -self._nearest_food_dist() / NEARFOOD_SCALE
        self._prev_prey_phi = -self._nearest_prey_dist() / NEARPREY_SCALE
        # E37 symmetry augmentation: with prob 0.5 the policy sees this episode horizontally
        # mirrored (obs flipped, its action un-flipped before it hits the world). Training on both
        # orientations removes the reward incentive for any spurious left/right heading bias — the
        # cause of the E37 leftward drift. sim.World itself is never mirrored.
        self._flip = bool(self.np_random.random() < 0.5)
        obs = OBS.build_observation(self.world, self.ego_id, self._personality)
        return (OBS.mirror_observation(obs) if self._flip else obs), {}

    def step(self, action):
        w = self.world
        # E37 augmentation: the policy chose this action in the mirrored frame — un-mirror the
        # movement bucket before it drives the (unmirrored) world. split flag is orientation-free.
        if self._flip:
            action = np.array([OBS.mirror_action_dir(int(action[0])), int(action[1])])
        wm, wk, wd, ws = self._personality
        reward = 0.0
        total_kills = 0
        ego_died = False

        # frame-skip: hold this one decision for ACTION_REPEAT sim ticks. The cursor is
        # re-aimed from the (moving) centroid each tick, so the cell keeps gliding in the
        # chosen direction rather than stopping at a stale point.
        for _ in range(ACTION_REPEAT):
            OBS.action_to_input(w, self.ego_id, action)
            for i in range(self._active_opponents):
                pid = f"opp{i}"
                if i == 0:                                  # smart predator
                    cmd = predator_action(w, pid, self.cfg.predator_vision)
                elif i == 1:                                # easy (late-fleeing) prey
                    cmd = prey_action(w, pid, self.cfg.prey_vision)
                elif i == 2:                                # evasive prey — must split to catch
                    cmd = prey_action(w, pid, self.cfg.evasive_prey_vision)
                else:                                       # spread sparring partners
                    cmd = scripted_action(w, pid, self.cfg.opponent_vision)
                if cmd is not None:
                    w.set_input(pid, cmd[0], cmd[1])
                    if cmd[2]:
                        w.request_split(pid)

            events = w.step()
            kills = sum(1 for e in events if e.get("killedBy") == self.ego_id)
            died = any(e["playerId"] == self.ego_id for e in events)

            # respawn any dead opponents so the ego always has sparring partners
            for e in events:
                pid = e["playerId"]
                if pid != self.ego_id and pid in w.players:
                    self.world.spawn_player_cells(pid)

            new_mass = self._ego_mass()
            delta = new_mass - self._prev_mass
            self._prev_mass = new_mass

            reward += (
                wm * delta * 0.05                   # grow — dominant signal
                + wk * kills * KILL_REWARD           # eat an opponent (Phase 2c: bonus boosted)
                + wd * (-1.0 if died else 0.0)
                + ws * 0.0005                       # small alive bonus
            )
            total_kills += kills
            if died:
                ego_died = True
                break

        # high-score milestone bonus: award each new mass tier once per episode.
        while (
            self._next_milestone < len(MASS_MILESTONES)
            and self._prev_mass >= MASS_MILESTONES[self._next_milestone]
        ):
            reward += wm * MILESTONE_BONUS
            self._next_milestone += 1

        # potential-based food-distance shaping: reward closing distance to the nearest food.
        # Skipped on death (terminal potential = 0 by convention). gamma**ACTION_REPEAT because
        # one env-step advances the discount by ACTION_REPEAT sim ticks.
        if not ego_died:
            phi_new = -self._nearest_food_dist() / NEARFOOD_SCALE
            reward += wm * NEARFOOD_COEF * (GAMMA**ACTION_REPEAT * phi_new - self._prev_food_phi)
            self._prev_food_phi = phi_new

            # Phase 2c hunt shaping: dense gradient toward the nearest huntable cell, gated on
            # the KILL personality so only hunters chase prey. Same policy-invariant form as
            # the food shaping — it speeds learning to hunt but can't create a loophole.
            phi_prey = -self._nearest_prey_dist() / NEARPREY_SCALE
            reward += wk * NEARPREY_COEF * (GAMMA**ACTION_REPEAT * phi_prey - self._prev_prey_phi)
            self._prev_prey_phi = phi_prey

        self._steps += 1
        kills = total_kills
        terminated = bool(ego_died)
        truncated = self._steps >= self.cfg.max_steps
        obs = OBS.build_observation(w, self.ego_id, self._personality)
        if self._flip:
            obs = OBS.mirror_observation(obs)
        info = {"ego_mass": new_mass, "kills": kills}
        return obs, float(reward), terminated, truncated, info


def make_env(seed: int = 0):
    """Factory for SubprocVecEnv. Each call returns a thunk creating one env."""
    def _thunk():
        env = AgarEnv()
        env.reset(seed=seed)
        return env
    return _thunk
