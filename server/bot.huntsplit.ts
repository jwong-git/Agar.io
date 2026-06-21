// Offensive-split test (E18 P3 / Phase 2d). The static-prey hunt test (bot.hunt.ts) can't show
// the forward-split because a sitting target needs no split. Here each hunter faces a SMALLER
// prey that actively FLEES it. A smaller cell is FASTER (speed ∝ mass^-0.25), so a bigger
// hunter can't catch it by tail-chasing — the only way to land the kill is a SPLIT-LUNGE
// (split velocity 1200 closes the gap). So "ate" here ≈ "learned the offensive split".
// Compare brains:  npx tsx server/bot.huntsplit.ts   (whatever policy.json currently is)
import { World } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";

const N_BOTS = 8;
const STEPS = Number(process.env.HS_STEPS ?? 220);     // fleeing prey takes longer to run down
// hunter must be >= 2.5x prey so a HALF-mass split cell can still eat the prey (else the split
// is futile and the reflex correctly declines): 150/2 = 75 >= 40*1.25 = 50. The hunter is still
// slower than the fleeing prey, so only the split-lunge's velocity burst can connect.
const HUNTER_MASS = Number(process.env.HS_HUNTER ?? 150);
const PREY_MASS = Number(process.env.HS_PREY ?? 40);   // huntable; faster than the hunter when fleeing
const START_DIST = Number(process.env.HS_START ?? 300); // gap; small ⇒ a split connects at once
const RING_R = 1800;
const cx = CONFIG.world.width / 2;
const cy = CONFIG.world.height / 2;

const world = new World(2024);
world.food.length = 0; // isolate: prey is the only target

const bots = new BotController(world);
bots.spawn(N_BOTS);

const cellsOf = (id: string) => world.cells.filter((c) => c.ownerId === id);
function centroid(id: string): { x: number; y: number } | null {
  const cs = cellsOf(id);
  if (cs.length === 0) return null;
  let sx = 0, sy = 0;
  for (const c of cs) { sx += c.x; sy += c.y; }
  return { x: sx / cs.length, y: sy / cs.length };
}

for (let i = 1; i <= N_BOTS; i++) {
  const ang = (i / N_BOTS) * Math.PI * 2;
  const bx = cx + Math.cos(ang) * RING_R;
  const by = cy + Math.sin(ang) * RING_R;
  for (const c of cellsOf(`bot-${i}`)) { c.x = bx; c.y = by; c.mass = HUNTER_MASS; }
  bots.setPersonality(`bot-${i}`, [0.3, 1.0, 0.2, 0.1]); // hunter

  const preyId = `prey-${i}`;
  world.addPlayer(preyId, "PREY", "#00ff88");
  world.spawnPlayerCells(preyId);
  // place prey START_DIST further out along the radius
  const px = cx + Math.cos(ang) * (RING_R + START_DIST);
  const py = cy + Math.sin(ang) * (RING_R + START_DIST);
  for (const c of cellsOf(preyId)) { c.x = px; c.y = py; c.mass = PREY_MASS; }
}

const splitSeen = new Map<number, boolean>(); // did the hunter ever split (cell count > 1)?
for (let i = 1; i <= N_BOTS; i++) splitSeen.set(i, false);

for (let s = 0; s < STEPS; s++) {
  bots.act();
  // each prey flees directly away from its hunter at full tilt
  for (let i = 1; i <= N_BOTS; i++) {
    const h = centroid(`bot-${i}`);
    const p = centroid(`prey-${i}`);
    if (h && p) {
      const dx = p.x - h.x, dy = p.y - h.y;
      const len = Math.hypot(dx, dy) || 1;
      world.setInput(`prey-${i}`, p.x + (dx / len) * 500, p.y + (dy / len) * 500);
    }
  }
  world.step();
  for (let i = 1; i <= N_BOTS; i++) {
    if (cellsOf(`bot-${i}`).length > 1) splitSeen.set(i, true);
  }
}

console.log(
  `${N_BOTS} HUNTER bots (mass ${HUNTER_MASS}) vs a FLEEING smaller prey (mass ${PREY_MASS}, faster) ` +
    `${START_DIST} away | a kill requires a split-lunge`,
);
let ate = 0, split = 0, splitAte = 0;
for (let i = 1; i <= N_BOTS; i++) {
  const didSplit = splitSeen.get(i)!;
  const preyAlive = centroid(`prey-${i}`) !== null;
  if (didSplit) split++;
  if (!preyAlive) ate++;
  if (didSplit && !preyAlive) splitAte++;
  console.log(`  bot-${i}: split=${didSplit ? "Y" : "n"} ate=${preyAlive ? "n" : "Y"}`);
}
console.log(
  `ate: ${ate}/${N_BOTS} | split at all: ${split}/${N_BOTS} | split-AND-ate: ${splitAte}/${N_BOTS}`,
);
console.log(
  ate >= N_BOTS * 0.4
    ? "PASS: bots split-lunge to catch a fleeing prey (offensive split learned)."
    : "FAIL: bots cannot catch a fleeing prey — no effective offensive split.",
);
