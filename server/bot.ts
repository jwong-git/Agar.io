// Live AI opponents (v0.7 step 5) — drive World player slots with the trained brain.
//
// The brain is server/policy.json (exported by training/export.py): a plain MLP
// over a 74-dim egocentric observation, producing a MultiDiscrete([16,2]) action
// = (move-direction bucket, split yes/no). This file:
//   1. loads + VERSION-CHECKS policy.json (see the two-hash safeguard below),
//   2. reproduces the SAME observation + action encoding as training/obs.py — this
//      is the second drift risk (after world.ts <-> sim.py): if these two encoders
//      disagree, the bot sees a different game than it trained on,
//   3. runs the forward pass in pure TS (no torch on the server),
//   4. falls back to the rule-based scripted bot when the brain is missing or
//      incompatible.
//
// Version safeguard (mirrors docs/v0.7-rl-bots-plan.md):
//   - interface hash: obs layout + action shape. HARD — on mismatch we refuse the
//     brain and every bot uses the scripted fallback. (Reproduced here as an explicit
//     field-by-field check against the constants below, which is more robust than
//     re-deriving Python's repr() hash in TS.)
//   - config hash: the dynamics numbers. SOFT — brain still loads, we just warn.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../shared/config";
import { radiusOf } from "../shared/math";
import type { World, Mother } from "./world";
import { scriptedInput } from "./scripted-bot";

// ---- obs/action contract — MUST stay in lockstep with training/obs.py ----------
const N_DIRS = 16; // action movement directions
const OBS_DIRS = 8; // polar histogram directions
const OBS_RINGS = 2; // near / far
const VISION = 1200; // perception radius (world units)
const RING_EDGE = VISION / OBS_RINGS;
const AIM_DIST = 400; // how far ahead the chosen direction aims the cursor
const PERSONALITY_DIM = 4;
// frame-skip: hold one brain decision for this many ticks. MUST equal env.py's
// ACTION_REPEAT or the deployed bot won't match how it was trained.
const ACTION_REPEAT = 6;
// Mother-avoidance safety net (deployment-only, NOT trained): the learned policy does NOT reliably
// avoid a mother that can eat it — it chases the mother's bonus-food lure straight into the maw
// (bot.mother.ts with the hack removed: only ~5/16 small bots survive; E32). This rule steers a
// vulnerable bot away from a nearby dangerous mother, on top of the policy. KEPT until a retrain
// teaches the avoidance from the hazard channel (E33). The extra clearance (world units) we keep
// beyond the mother+cell radii before fleeing.
const MOTHER_AVOID_BUFFER = 130;
// Once a flee is triggered, COMMIT to it for this many ticks before the policy can take
// over again. Without this the bot oscillates on the avoidance boundary (policy pulls
// toward the mother's bonus food, flee pushes out, repeat = jiggle). The ARC offset
// (radians) makes the bot curve tangentially away instead of bouncing straight back
// along the same radial line, so it actually clears the area.
const MOTHER_FLEE_COMMIT = 16;
const MOTHER_FLEE_ARC = 0.5;
// A/B toggle for the E4 hack (mirrors WALL_SLIDE): MOTHER_FLEE=0 disables it, so bot.mother.ts can
// measure the PURE LEARNED avoidance (the whole point — E33 showed the hack was masking it). ON by
// default; delete the hack entirely once a retrain internalizes mother-avoidance (E34).
const MOTHER_FLEE_ENABLED = process.env.MOTHER_FLEE !== "0";
// Wall-slide flee reflex (deployment-only, NOT trained — E18 P1). The trained flee reflex
// aims straight away from a predator; when that heading meets a wall the cell keeps pushing
// INTO the wall, wasting its perpendicular speed → it slows, gets caught, and dies (this is
// also why lured bots "freeze" in a corner). This reflex redirects a wall-hugging, threatened
// bot to run full-speed ALONG the wall, away from the threat. It engages ONLY when a cell that
// can eat us is near AND we're against a wall — open-space flee and all hunting are left to the
// brain. Candidate for deletion if a future training pass internalizes wall-aware fleeing.
const WALL_SLIDE_MARGIN = 60; // clearance beyond the cell radius that still counts as "at the wall"
const WALL_SLIDE_THREAT_RANGE = 900; // only slide when a cell that can eat us is within this
const WALL_SLIDE_ENABLED = process.env.WALL_SLIDE !== "0"; // A/B toggle for the wall-flee test
// Direction hysteresis (deployment-only — E18 P2 anti-jiggle). In open space / near-ties the
// 16 direction logits are nearly equal, so a plain argmax flips between adjacent buckets every
// re-decide → the cell twitches. This keeps the CURRENT heading unless another direction's
// softmax probability beats it by this margin — so real signals (prey/predator → a sharp peak)
// still switch instantly, but ambiguous situations hold steady. It is NOT a reward penalty, so
// it can't cause the freeze-collapse the old direction-change PENALTY did (E2). DIR_HYST=0
// disables it (back to argmax) for A/B testing in server/bot.jiggle.ts.
const DIR_HYSTERESIS = Number(process.env.DIR_HYST ?? 0.2);
// Offensive-split reflex (deployment-only — E18 P3 / E22). Training can't teach the forward
// split because Phase 2c's predator was trained to PUNISH splitting near opponents (anti-
// reckless), the logical inverse of this tactic — so the policy is split-averse near prey. This
// reflex expresses the exact conditional RL couldn't: split toward a catchable prey ONLY when
// it's in split-reach, the resulting half-cell can still eat it, AND no bigger threat is near
// (so it's never the reckless split we deliberately suppressed). SPLIT_ATTACK=0 disables it.
const SPLIT_ATTACK_ENABLED = process.env.SPLIT_ATTACK !== "0";
const SPLIT_ATTACK_REACH = 360; // prey within radiusOf(biggest)+this (≈ a split-lunge's reach)
const SPLIT_ATTACK_SAFE_RANGE = 650; // abort if any cell that can eat us is within this
const SPLIT_MASS_RATIO = 2.5; // need biggest >= this × prey so a half-mass cell still eats it
const SPLIT_ATTACK_COMMIT = 30; // ticks (~1s) before another offensive split is allowed
// segment sizes in order (AFFORDANCE channels — mirror of obs.py _SEG):
// self, resource, prey, threat, boostpop, hazard, pickup, reserved, personality
const SELF_DIM = 10; // 6 base (mass, count, 4 walls) + 4 buff scalars (zero until powerups)
const OBS_DIM =
  SELF_DIM +
  OBS_DIRS * OBS_RINGS + // resource
  OBS_DIRS * OBS_RINGS + // prey
  OBS_DIRS * OBS_RINGS + // threat
  OBS_DIRS * OBS_RINGS + // boostpop
  OBS_DIRS * OBS_RINGS + // hazard
  OBS_DIRS * OBS_RINGS + // pickup
  OBS_DIRS + // reserved
  PERSONALITY_DIM; // = 118

// segment offsets into the observation vector
const OFF_SELF = 0;
const OFF_RESOURCE = OFF_SELF + SELF_DIM;
const OFF_PREY = OFF_RESOURCE + OBS_DIRS * OBS_RINGS;
const OFF_THREAT = OFF_PREY + OBS_DIRS * OBS_RINGS;
const OFF_BOOSTPOP = OFF_THREAT + OBS_DIRS * OBS_RINGS;
const OFF_HAZARD = OFF_BOOSTPOP + OBS_DIRS * OBS_RINGS;
const OFF_PICKUP = OFF_HAZARD + OBS_DIRS * OBS_RINGS;
const OFF_RESERVED = OFF_PICKUP + OBS_DIRS * OBS_RINGS;
// boostpop = viruses + poppable mothers; hazard = mothers that eat us (both populated in
// buildObservation). pickup/reserved stay zero until powerups are simulated.
const OFF_PERSONALITY = OFF_RESERVED + OBS_DIRS; // = OBS_DIM - PERSONALITY_DIM

const TWO_PI = Math.PI * 2;

// ---- policy.json shape ---------------------------------------------------------
type Activation = "tanh" | "relu" | "identity";
interface Layer {
  w: number[][]; // [out][in]
  b: number[]; // [out]
  act: Activation;
}
interface Policy {
  format: string;
  interfaceHash: string;
  configHash: string;
  obsDim: number;
  actionNvec: number[];
  nDirs: number;
  obsDirs: number;
  obsRings: number;
  vision: number;
  aimDist: number;
  personalityDim: number;
  layers: Layer[];
}

interface BotSlot {
  id: string;
  personality: number[]; // [w_mass, w_kill, w_death, w_survive], fixed per bot
  phase: number; // 0..ACTION_REPEAT-1; brain re-decides when this is 0
  dir: number; // currently held movement-direction bucket
  split: boolean; // currently held split flag
  fleeTicks: number; // >0 = committed to fleeing a mother for this many more ticks
  fleeAngle: number; // the committed flee heading (radians)
  splitAtkCd: number; // >0 = recently split-lunged; don't re-split until it decays
}

const BOT_NAMES = [
  "Aadditya","Blobby","Cellmate","Devour","Engulf","Feast","Gobble","Hunter",
  "Ingest","Jelly","Kraken","Lurker","Munch","Nibble","Osmosis","Predator",
];

function randomColor(): string {
  return `hsl(${Math.floor(Math.random() * 360)}, 70%, 55%)`;
}

export class BotController {
  private policy: Policy | null = null;
  private usePolicy = false;
  private readonly bots: BotSlot[] = [];

  constructor(private readonly world: World) {
    this.loadPolicy();
  }

  // ---- policy loading + version check ------------------------------------------
  private loadPolicy(): void {
    let policyPath: string;
    try {
      policyPath = fileURLToPath(new URL("./policy.json", import.meta.url));
    } catch {
      policyPath = "";
    }
    if (!policyPath || !existsSync(policyPath)) {
      console.warn(
        "[bot] no server/policy.json found — all bots will use the scripted fallback. " +
          "Train a brain (training/train.py) to enable learned bots.",
      );
      return;
    }

    let parsed: Policy;
    try {
      parsed = JSON.parse(readFileSync(policyPath, "utf8")) as Policy;
    } catch (err) {
      console.warn(`[bot] policy.json failed to parse (${String(err)}) — using scripted fallback.`);
      return;
    }

    // HARD interface check: every geometry field must match what this encoder
    // produces. A mismatch means the brain was trained against a different obs/action
    // layout, so its outputs are meaningless here.
    const mismatches: string[] = [];
    const expect: Record<string, number> = {
      obsDim: OBS_DIM,
      nDirs: N_DIRS,
      obsDirs: OBS_DIRS,
      obsRings: OBS_RINGS,
      vision: VISION,
      aimDist: AIM_DIST,
      personalityDim: PERSONALITY_DIM,
    };
    for (const [k, v] of Object.entries(expect)) {
      if ((parsed as unknown as Record<string, number>)[k] !== v) {
        mismatches.push(`${k}: brain=${(parsed as unknown as Record<string, number>)[k]} expected=${v}`);
      }
    }
    if (
      !Array.isArray(parsed.actionNvec) ||
      parsed.actionNvec.length !== 2 ||
      parsed.actionNvec[0] !== N_DIRS ||
      parsed.actionNvec[1] !== 2
    ) {
      mismatches.push(`actionNvec: brain=${JSON.stringify(parsed.actionNvec)} expected=[${N_DIRS},2]`);
    }
    if (parsed.format !== "agar-mlp-v1") {
      mismatches.push(`format: brain=${parsed.format} expected=agar-mlp-v1`);
    }

    if (mismatches.length > 0) {
      console.warn(
        "[bot] policy.json is INCOMPATIBLE with this build (HARD interface mismatch) — " +
          "refusing the brain, using scripted fallback. Retrain after the obs/action change.\n  " +
          mismatches.join("\n  "),
      );
      return;
    }

    // sanity: the net must consume OBS_DIM inputs and emit sum(actionNvec) logits.
    const firstIn = parsed.layers[0]?.w[0]?.length ?? -1;
    const lastOut = parsed.layers[parsed.layers.length - 1]?.w.length ?? -1;
    if (firstIn !== OBS_DIM || lastOut !== N_DIRS + 2) {
      console.warn(
        `[bot] policy.json layer shapes are off (in=${firstIn} out=${lastOut}, ` +
          `expected in=${OBS_DIM} out=${N_DIRS + 2}) — using scripted fallback.`,
      );
      return;
    }

    // SOFT config check: warn (don't refuse) if the brain trained on different
    // dynamics than this build is running. The brain still plays — just maybe a bit
    // off. The reference hash lives in training/config.generated.json.
    this.softConfigCheck(parsed.configHash);

    this.policy = parsed;
    this.usePolicy = true;
    console.log(
      `[bot] loaded learned brain (interfaceHash=${parsed.interfaceHash}, configHash=${parsed.configHash}).`,
    );
  }

  private softConfigCheck(brainConfigHash: string): void {
    let cfgPath: string;
    try {
      cfgPath = fileURLToPath(new URL("../training/config.generated.json", import.meta.url));
    } catch {
      return;
    }
    if (!existsSync(cfgPath)) return;
    try {
      const liveHash = (JSON.parse(readFileSync(cfgPath, "utf8")) as { __configHash?: string }).__configHash;
      if (liveHash && brainConfigHash && liveHash !== brainConfigHash) {
        console.warn(
          `[bot] config drift (SOFT): brain trained on configHash=${brainConfigHash} but the ` +
            `current config is ${liveHash}. The brain will still play; retrain to recover quality.`,
        );
      }
    } catch {
      /* missing/garbled config hash is non-fatal for a soft check */
    }
  }

  // ---- lifecycle ---------------------------------------------------------------
  spawn(count: number): void {
    for (let i = 0; i < count; i++) {
      const id = `bot-${i + 1}`;
      const name = BOT_NAMES[i % BOT_NAMES.length];
      this.world.addPlayer(id, name, randomColor());
      this.world.spawnPlayerCells(id);
      // personality = the reward weights the shared brain is conditioned on. Random
      // per bot → a spread of playstyles (greedy growers vs. cautious survivors). The
      // mass weight (index 0) is floored to [0.3,1] to match training/env.py, where
      // that floor stops bots from being indifferent to growth.
      this.bots.push({
        id,
        personality: [0.3 + 0.7 * Math.random(), Math.random(), Math.random(), Math.random()],
        phase: 0,
        dir: 0,
        split: false,
        fleeTicks: 0,
        fleeAngle: 0,
        splitAtkCd: 0,
      });
    }
    console.log(
      `[bot] spawned ${count} bot(s) using the ${this.usePolicy ? "learned brain" : "scripted fallback"}.`,
    );
  }

  // Called every tick BEFORE world.step(): turn each live bot's view of the world
  // into input (cursor target + optional split).
  act(): void {
    for (const bot of this.bots) {
      const ego = this.egoSummary(bot.id);
      if (!ego) continue; // dead/unspawned — respawned in respawnDead()
      // safety override: if a mother that could eat us is dangerously close, flee it
      // regardless of what the policy/scripted bot wants. Sticky (commits for several
      // ticks) so the bot leaves decisively instead of jiggling on the boundary.
      const flee = MOTHER_FLEE_ENABLED ? this.updateMotherFlee(bot, ego) : null;
      if (this.usePolicy && this.policy) {
        this.actPolicy(bot, ego, flee);
      } else {
        if (flee) {
          this.world.setInput(bot.id, flee.x, flee.y);
          continue;
        }
        const d = scriptedInput(this.world, bot.id);
        if (!d) continue;
        this.world.setInput(bot.id, d.targetX, d.targetY);
        if (d.split) this.world.requestSplit(bot.id);
      }
    }
  }

  // Sticky mother avoidance. If a mother that could EAT this bot (bot is below its
  // consume threshold) is within clearance, (re)arm a multi-tick flee on a tangential
  // arc away from it. While the commit is active we keep returning that heading, so the
  // bot clears the area instead of oscillating on the boundary. Returns the flee cursor,
  // or null when not fleeing (safe, or big enough to pop on the mother — left to policy).
  private updateMotherFlee(bot: BotSlot, ego: EgoSummary): { x: number; y: number } | null {
    const myR = radiusOf(ego.biggest);
    let nearest: Mother | null = null;
    let nearestDist = Infinity;
    for (const m of this.world.mothers) {
      const effMass = this.world.motherEffectiveMass(m);
      if (ego.biggest >= CONFIG.mother.consumeMassRatio * effMass) continue; // not a threat to us
      const dist = Math.hypot(ego.cx - m.x, ego.cy - m.y);
      if (dist >= radiusOf(effMass) + myR + MOTHER_AVOID_BUFFER) continue; // far enough
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = m;
      }
    }
    if (nearest) {
      bot.fleeTicks = MOTHER_FLEE_COMMIT;
      bot.fleeAngle = Math.atan2(ego.cy - nearest.y, ego.cx - nearest.x) + MOTHER_FLEE_ARC;
    }
    if (bot.fleeTicks <= 0) return null;
    bot.fleeTicks--;
    return {
      x: ego.cx + Math.cos(bot.fleeAngle) * AIM_DIST,
      y: ego.cy + Math.sin(bot.fleeAngle) * AIM_DIST,
    };
  }

  // Wall-slide flee reflex — see WALL_SLIDE_* above. Returns an aim cursor that runs along
  // the wall away from the nearest threat, or null when it doesn't apply (not at a wall, or
  // no cell nearby that can eat us). Computes its own direction (it deliberately overrides the
  // brain's into-wall heading), removing the velocity component that points into each near wall.
  private updateWallSlide(bot: BotSlot, ego: EgoSummary): { x: number; y: number } | null {
    const W = CONFIG.world;
    const buf = radiusOf(ego.biggest) + WALL_SLIDE_MARGIN;
    const nearL = ego.cx < buf;
    const nearR = ego.cx > W.width - buf;
    const nearT = ego.cy < buf;
    const nearB = ego.cy > W.height - buf;
    if (!nearL && !nearR && !nearT && !nearB) return null;

    // nearest cell that can EAT us, within range
    const eatRatio = CONFIG.player.eatRatio;
    let tx = 0;
    let ty = 0;
    let found = false;
    let bestD = WALL_SLIDE_THREAT_RANGE * WALL_SLIDE_THREAT_RANGE;
    for (const c of this.world.cells) {
      if (c.ownerId === bot.id) continue;
      if (c.mass < ego.biggest * eatRatio) continue; // not a threat to us
      const dx = c.x - ego.cx;
      const dy = c.y - ego.cy;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        tx = c.x;
        ty = c.y;
        found = true;
      }
    }
    if (!found) return null;

    // direction away from the threat, with the into-wall component(s) zeroed so we slide
    // ALONG the wall instead of pressing into it.
    let ax = ego.cx - tx;
    let ay = ego.cy - ty;
    const al = Math.hypot(ax, ay) || 1;
    ax /= al;
    ay /= al;
    if (nearL && ax < 0) ax = 0;
    if (nearR && ax > 0) ax = 0;
    if (nearT && ay < 0) ay = 0;
    if (nearB && ay > 0) ay = 0;

    let ml = Math.hypot(ax, ay);
    if (ml < 0.15) {
      // cornered: away-from-threat points straight into the corner, so both components got
      // zeroed. Slide along a wall toward the open middle of the map — keep full speed instead
      // of freezing. (A perfect corner-trap can still catch us; that's by design.)
      if (nearL || nearR) {
        ax = 0;
        ay = ego.cy < W.height / 2 ? 1 : -1;
      } else {
        ay = 0;
        ax = ego.cx < W.width / 2 ? 1 : -1;
      }
      ml = 1;
    }
    ax /= ml;
    ay /= ml;
    return { x: ego.cx + ax * AIM_DIST, y: ego.cy + ay * AIM_DIST };
  }

  // Offensive-split reflex — see SPLIT_ATTACK_* above. Returns the prey to split-lunge at, or
  // null when it shouldn't split. Gates encode "split to catch only when it's safe and pays
  // off": we can split, the resulting half-cell can still eat the prey, the prey is in reach,
  // and no bigger threat is nearby. The caller aims here, requests one split, and starts the
  // cooldown so it lunges once rather than shattering itself every tick.
  private updateSplitAttack(bot: BotSlot, ego: EgoSummary): { x: number; y: number } | null {
    if (ego.biggest < CONFIG.player.splitMinMass) return null; // too small to split
    if (ego.count >= CONFIG.player.maxCells) return null; // already maxed out
    const eatRatio = CONFIG.player.eatRatio;
    const reach = radiusOf(ego.biggest) + SPLIT_ATTACK_REACH;
    const reachSq = reach * reach;
    const safeSq = SPLIT_ATTACK_SAFE_RANGE * SPLIT_ATTACK_SAFE_RANGE;

    let prey: { x: number; y: number } | null = null;
    let preyDsq = reachSq;
    let threatNear = false;
    for (const c of this.world.cells) {
      if (c.ownerId === bot.id) continue;
      const dx = c.x - ego.cx;
      const dy = c.y - ego.cy;
      const dsq = dx * dx + dy * dy;
      // a bigger cell that can eat us, close by → abort (this would be a reckless split)
      if (c.mass >= ego.biggest * eatRatio) {
        if (dsq < safeSq) threatNear = true;
        continue;
      }
      // a catchable prey our half-cell can still eat, within split-reach
      if (ego.biggest >= c.mass * SPLIT_MASS_RATIO && dsq < preyDsq) {
        preyDsq = dsq;
        prey = { x: c.x, y: c.y };
      }
    }
    if (threatNear || !prey) return null;
    return prey;
  }

  // Called every tick AFTER world.step(): bring dead bots back so the arena stays full.
  respawnDead(): void {
    for (const bot of this.bots) {
      if (!this.egoSummary(bot.id)) this.world.spawnPlayerCells(bot.id);
    }
  }

  // diagnostics: the direction bucket each bot is currently holding (for collapse checks).
  debugDirs(): { id: string; dir: number }[] {
    return this.bots.map((b) => ({ id: b.id, dir: b.dir }));
  }

  // diagnostics: force a bot's personality (reward-weight conditioning vector). Used by
  // server/bot.hunt.ts to make deterministic HUNTERS (max w_kill) instead of the random
  // spread spawn() assigns, so the hunt metric isn't at the mercy of the personality dice.
  setPersonality(id: string, personality: number[]): void {
    const bot = this.bots.find((b) => b.id === id);
    if (bot) bot.personality = personality.slice(0, PERSONALITY_DIM);
  }

  // ---- policy inference (mirrors training/obs.py + env.py frame-skip) ----------
  private actPolicy(bot: BotSlot, ego: EgoSummary, flee: { x: number; y: number } | null): void {
    // re-decide only every ACTION_REPEAT ticks (frame-skip); otherwise re-apply the
    // held action. This matches env.py, where one action drives ACTION_REPEAT sim ticks.
    // (We still advance the phase while fleeing so the held action resumes cleanly.)
    if (bot.phase === 0) {
      const logits = this.forward(this.buildObservation(bot, ego));
      bot.dir = this.chooseDir(logits, bot.dir);
      bot.split = logits[N_DIRS + 1] > logits[N_DIRS]; // argmax over [16,17]
    }
    bot.phase = (bot.phase + 1) % ACTION_REPEAT;

    if (flee) {
      this.world.setInput(bot.id, flee.x, flee.y); // safety override — no split while fleeing
      return;
    }
    // wall-slide reflex: if a threat is near and we're hugging a wall, run ALONG the wall
    // instead of pressing into it (E18 P1). Overrides the brain's aim and suppresses split.
    // WALL_SLIDE=0 disables it (for A/B-testing the reflex in server/bot.wallflee.ts).
    const slide = WALL_SLIDE_ENABLED ? this.updateWallSlide(bot, ego) : null;
    if (slide) {
      this.world.setInput(bot.id, slide.x, slide.y);
      return;
    }
    // offensive-split reflex: split-lunge toward a catchable prey when it's safe (E18 P3). The
    // cooldown makes it lunge once and then let the brain chase, not shatter every tick.
    if (bot.splitAtkCd > 0) bot.splitAtkCd--;
    const atk = SPLIT_ATTACK_ENABLED && bot.splitAtkCd === 0 ? this.updateSplitAttack(bot, ego) : null;
    if (atk) {
      this.world.setInput(bot.id, atk.x, atk.y);
      this.world.requestSplit(bot.id);
      bot.splitAtkCd = SPLIT_ATTACK_COMMIT;
      return;
    }
    // env re-aims the cursor from the (moving) centroid every tick, and re-requests
    // split every tick the held action says so — mirror both here.
    const ang = (bot.dir / N_DIRS) * TWO_PI;
    this.world.setInput(bot.id, ego.cx + Math.cos(ang) * AIM_DIST, ego.cy + Math.sin(ang) * AIM_DIST);
    if (bot.split) this.world.requestSplit(bot.id);
  }

  // Hysteretic direction pick (anti-jiggle, see DIR_HYSTERESIS). Softmax over the 16 direction
  // logits, then keep the current heading unless the best direction's probability beats the
  // current one's by the margin — so near-ties don't cause a twitch, but a clear peak switches
  // immediately. With DIR_HYSTERESIS=0 this reduces to a plain argmax.
  private chooseDir(logits: number[], curDir: number): number {
    let mx = -Infinity;
    for (let i = 0; i < N_DIRS; i++) if (logits[i] > mx) mx = logits[i];
    let sum = 0;
    const p = new Array<number>(N_DIRS);
    for (let i = 0; i < N_DIRS; i++) {
      p[i] = Math.exp(logits[i] - mx);
      sum += p[i];
    }
    let best = 0;
    let bestP = -1;
    for (let i = 0; i < N_DIRS; i++) {
      p[i] /= sum;
      if (p[i] > bestP) {
        bestP = p[i];
        best = i;
      }
    }
    return bestP - p[curDir] > DIR_HYSTERESIS ? best : curDir;
  }

  private egoSummary(id: string): EgoSummary | null {
    let cx = 0;
    let cy = 0;
    let total = 0;
    let biggest = 0;
    let count = 0;
    for (const c of this.world.cells) {
      if (c.ownerId !== id) continue;
      cx += c.x;
      cy += c.y;
      total += c.mass;
      if (c.mass > biggest) biggest = c.mass;
      count++;
    }
    if (count === 0) return null;
    return { cx: cx / count, cy: cy / count, total, biggest, count };
  }

  // accumulate a proximity weight into the (direction, ring) bucket — identical math
  // to obs.py _polar_add.
  private polarAdd(obs: number[], base: number, dx: number, dy: number, weight: number): void {
    const dist = Math.hypot(dx, dy);
    if (dist >= VISION) return;
    const ang = Math.atan2(dy, dx) + Math.PI; // [0, 2pi)
    const d = Math.floor((ang / TWO_PI) * OBS_DIRS) % OBS_DIRS;
    const ring = Math.min(OBS_RINGS - 1, Math.floor(dist / RING_EDGE));
    const prox = 1 - dist / VISION;
    obs[base + ring * OBS_DIRS + d] += weight * prox;
  }

  private buildObservation(bot: BotSlot, ego: EgoSummary): number[] {
    const obs = new Array<number>(OBS_DIM).fill(0);
    const { cx, cy, total, biggest, count } = ego;
    const W = CONFIG.world;

    // self segment
    obs[0] = Math.log10(total + 1) / 4;
    obs[1] = Math.min(count / CONFIG.player.maxCells, 1);
    obs[2] = Math.min(cx / VISION, 1); // left wall
    obs[3] = Math.min((W.width - cx) / VISION, 1); // right
    obs[4] = Math.min(cy / VISION, 1); // top
    obs[5] = Math.min((W.height - cy) / VISION, 1); // bottom

    // self[6..9] = buff-remaining scalars (raged, speed, antiAging, magnet): zero until
    // the sim models powerups (already zero-filled above).

    // resource histogram (food now; ejected blobs once ported)
    for (const f of this.world.food) {
      this.polarAdd(obs, OFF_RESOURCE, f.x - cx, f.y - cy, 1);
    }

    // opponents: prey = I can eat, threat = can eat me
    const eatRatio = CONFIG.player.eatRatio;
    for (const c of this.world.cells) {
      if (c.ownerId === bot.id) continue;
      const dx = c.x - cx;
      const dy = c.y - cy;
      if (biggest >= c.mass * eatRatio) {
        this.polarAdd(obs, OFF_PREY, dx, dy, 1);
      } else if (c.mass >= biggest * eatRatio) {
        this.polarAdd(obs, OFF_THREAT, dx, dy, 1);
      }
    }

    // boost-pop: viruses I'm big enough to POP for a mass boost (mirror obs.py). A virus is
    // invisible to a cell below popThreshold (world.ts skips it), so only show it once the ego
    // can pop it; the pop/avoid choice is the policy's (boost vs. fragmentation→death).
    if (biggest >= CONFIG.virus.popThreshold) {
      for (const v of this.world.viruses) {
        this.polarAdd(obs, OFF_BOOSTPOP, v.x - cx, v.y - cy, 1);
      }
    }

    // mothers: size-conditional BOOST (poppable) or HAZARD (eats me) — mirror obs.py.
    //   biggest >= pop_threshold_eff -> boostpop; biggest < consume_threshold -> hazard;
    //   in between -> harmless (neither channel). Thresholds scale with effective mass.
    const mBase = CONFIG.mother.mass;
    const mPopRatio = CONFIG.mother.popThreshold;
    const mConsumeRatio = CONFIG.mother.consumeMassRatio;
    for (const m of this.world.mothers) {
      const eff = this.world.motherEffectiveMass(m);
      const popThresh = mPopRatio * (eff / mBase);
      const consumeThresh = mConsumeRatio * eff;
      if (biggest >= popThresh) {
        this.polarAdd(obs, OFF_BOOSTPOP, m.x - cx, m.y - cy, 1);
      } else if (biggest < consumeThresh) {
        this.polarAdd(obs, OFF_HAZARD, m.x - cx, m.y - cy, 1);
      }
    }

    // pickup / reserved channels stay zero this step (powerups later)

    // personality tail
    for (let i = 0; i < PERSONALITY_DIM; i++) obs[OFF_PERSONALITY + i] = bot.personality[i];
    return obs;
  }

  private forward(input: number[]): number[] {
    let x = input;
    const layers = this.policy!.layers;
    for (const layer of layers) {
      const out = new Array<number>(layer.w.length);
      for (let o = 0; o < layer.w.length; o++) {
        const row = layer.w[o];
        let s = layer.b[o];
        for (let i = 0; i < row.length; i++) s += row[i] * x[i];
        out[o] = layer.act === "tanh" ? Math.tanh(s) : layer.act === "relu" ? Math.max(0, s) : s;
      }
      x = out;
    }
    return x;
  }
}

interface EgoSummary {
  cx: number;
  cy: number;
  total: number;
  biggest: number;
  count: number;
}
