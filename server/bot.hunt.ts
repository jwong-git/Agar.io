// Hunt test for the learned-brain bots — the OFFENSE counterpart to bot.flee.ts. E15 found
// the E14 brain flees well but never HUNTS: left small as prey, bots ignored the player and
// each other. This isolates "will a grown bot choose to approach + eat a smaller cell?":
//   - each bot is forced to a HUNTER personality (max w_kill) so the metric doesn't depend on
//     the random personality spawn() assigns,
//   - each bot is grown to HUNTER_MASS so a small prey is actually edible (eatRatio 1.25),
//   - each bot gets its OWN static prey at START_DIST (inside vision), spread far enough apart
//     that bots don't see each other's prey,
//   - the food field is cleared so the prey is the ONLY attractor (pure hunt signal; the live
//     game always has food, so this is a deliberately clean lower-bound test).
// Run:  npx tsx server/bot.hunt.ts
import { World } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";

// STEPS / START_DIST / HUNTER_MASS are env-overridable so we can separate "won't hunt"
// (intent) from "ran out of runway" (a slow heavy cell can't cross the gap + overlap in
// time). e.g.  HUNT_STEPS=240 HUNT_START=400 npx tsx server/bot.hunt.ts
const N_BOTS = 8;
const STEPS = Number(process.env.HUNT_STEPS ?? 120);     // ticks at 30 Hz
const HUNTER_MASS = Number(process.env.HUNT_MASS ?? 100); // big enough to eat ~14 (>= *1.25)
const PREY_MASS = 14;     // clearly edible by a HUNTER_MASS bot, above the mass floor (10)
const START_DIST = Number(process.env.HUNT_START ?? 600); // bot→prey gap, inside VISION(1200)
const RING_R = 1800;      // bots on this ring around map center, ~1377 apart (> vision)
const cx = CONFIG.world.width / 2;
const cy = CONFIG.world.height / 2;

const world = new World(2024);
world.food.length = 0; // clear the auto-spawned field — prey is the only thing to chase

const bots = new BotController(world);
bots.spawn(N_BOTS);

// each bot: HUNTER personality [w_mass(low), w_kill(max), w_death(low), w_survive(low)] so it
// chases prey rather than grazes food or cowers; grown to HUNTER_MASS; placed on the ring.
// Its prey sits START_DIST further out along the same radius (toward the wall is fine — this
// is an approach/eat test, not a corner test). Prey is pinned static each tick.
const preyPos = new Map<string, { x: number; y: number }>();
for (let i = 1; i <= N_BOTS; i++) {
  const ang = (i / N_BOTS) * Math.PI * 2;
  const bx = cx + Math.cos(ang) * RING_R;
  const by = cy + Math.sin(ang) * RING_R;
  for (const c of world.cells) {
    if (c.ownerId === `bot-${i}`) {
      c.x = bx;
      c.y = by;
      c.mass = HUNTER_MASS;
    }
  }
  bots.setPersonality(`bot-${i}`, [0.3, 1.0, 0.2, 0.1]);

  // prey just outside the bot along the radius, inside its vision
  const px = cx + Math.cos(ang) * (RING_R + START_DIST);
  const py = cy + Math.sin(ang) * (RING_R + START_DIST);
  const preyId = `prey-${i}`;
  world.addPlayer(preyId, "PREY", "#00ff88");
  world.spawnPlayerCells(preyId);
  for (const c of world.cells) {
    if (c.ownerId === preyId) {
      c.x = px;
      c.y = py;
      c.mass = PREY_MASS;
    }
  }
  preyPos.set(preyId, { x: px, y: py });
}

function centroid(ownerId: string): { x: number; y: number } | null {
  let sx = 0, sy = 0, n = 0;
  for (const c of world.cells) {
    if (c.ownerId === ownerId) {
      sx += c.x;
      sy += c.y;
      n++;
    }
  }
  return n === 0 ? null : { x: sx / n, y: sy / n };
}

function botToPreyDist(i: number): number | null {
  const b = centroid(`bot-${i}`);
  const p = preyPos.get(`prey-${i}`)!;
  return b === null ? null : Math.hypot(b.x - p.x, b.y - p.y);
}

const startD = new Map<number, number>();
for (let i = 1; i <= N_BOTS; i++) startD.set(i, botToPreyDist(i) ?? 0);

for (let s = 0; s < STEPS; s++) {
  bots.act();
  for (const [preyId, p] of preyPos) world.setInput(preyId, p.x, p.y); // pin prey static
  world.step();
}

console.log(
  `${N_BOTS} HUNTER bots (mass ${HUNTER_MASS}, max w_kill) | each with a static prey ` +
    `(mass ${PREY_MASS}) ${START_DIST} away (vision 1200), food cleared`,
);
let ate = 0, approached = 0, totalDelta = 0, survivors = 0;
for (let i = 1; i <= N_BOTS; i++) {
  const s0 = startD.get(i)!;
  const preyAlive = centroid(`prey-${i}`) !== null;
  if (!preyAlive) {
    ate++;
    console.log(`  bot-${i}: ${s0.toFixed(0)} -> ATE PREY`);
    continue;
  }
  const d = botToPreyDist(i);
  if (d === null) {
    console.log(`  bot-${i}: died (unexpected — no threats present)`);
    continue;
  }
  survivors++;
  totalDelta += d - s0;
  if (d < s0 - 100) approached++;
  console.log(`  bot-${i}: ${s0.toFixed(0)} -> ${d.toFixed(0)} (${d - s0 >= 0 ? "+" : ""}${(d - s0).toFixed(0)})`);
}
console.log(
  `ate: ${ate}/${N_BOTS} | approached (>100 closer, survived): ${approached}/${N_BOTS} | ` +
    `mean dist change: ${(totalDelta / Math.max(1, survivors)).toFixed(0)} (uneaten)`,
);
console.log(
  ate >= N_BOTS * 0.6
    ? "PASS: bots hunt — they approach and eat a smaller prey."
    : "FAIL: bots do not reliably hunt — they ignore an edible prey.",
);
