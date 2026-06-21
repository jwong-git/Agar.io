// Flee test for the learned-brain bots. The smoke/diag tests spawn every bot at mass 10,
// so they can't reveal FLEE behavior (equal-size agents are no threat to each other). Here we
// pin one big STATIC predator at the map center, place N small brain-bots on a ring inside
// their vision, and measure whether they move AWAY from it. Run:
//   npx tsx server/bot.flee.ts
import { World } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";

const N_BOTS = 8;
const STEPS = 90; // ~3s at 30 Hz
const PRED_MASS = 200; // 200 vs bot-10 is a clear predator (>> eatRatio 1.25)
const START_DIST = 500; // inside VISION(1200) and clearly threatened, but not overlapping
const cx = CONFIG.world.width / 2;
const cy = CONFIG.world.height / 2;

const world = new World(2024);
const bots = new BotController(world);
bots.spawn(N_BOTS);

// big static predator at center
world.addPlayer("predator", "PRED", "#ff0000");
world.spawnPlayerCells("predator");
for (const c of world.cells) {
  if (c.ownerId === "predator") {
    c.x = cx;
    c.y = cy;
    c.mass = PRED_MASS;
  }
}

// place each brain-bot on a ring at START_DIST around the predator
for (let i = 1; i <= N_BOTS; i++) {
  const ang = (i / N_BOTS) * Math.PI * 2;
  for (const c of world.cells) {
    if (c.ownerId === `bot-${i}`) {
      c.x = cx + Math.cos(ang) * START_DIST;
      c.y = cy + Math.sin(ang) * START_DIST;
    }
  }
}

function predDist(ownerId: string): number | null {
  let sx = 0, sy = 0, n = 0;
  for (const c of world.cells) {
    if (c.ownerId === ownerId) {
      sx += c.x;
      sy += c.y;
      n++;
    }
  }
  if (n === 0) return null;
  return Math.hypot(sx / n - cx, sy / n - cy);
}

const startD = new Map<string, number>();
for (let i = 1; i <= N_BOTS; i++) startD.set(`bot-${i}`, predDist(`bot-${i}`) ?? 0);

for (let s = 0; s < STEPS; s++) {
  bots.act();
  world.setInput("predator", cx, cy); // pin it in place
  world.step();
}

console.log(`predator: mass ${PRED_MASS} static at center | ${N_BOTS} brain-bots start ${START_DIST} away (vision 1200)`);
let fled = 0, eaten = 0, totalDelta = 0;
for (let i = 1; i <= N_BOTS; i++) {
  const s0 = startD.get(`bot-${i}`)!;
  const d = predDist(`bot-${i}`);
  if (d === null) {
    eaten++;
    console.log(`  bot-${i}: ${s0.toFixed(0)} -> EATEN`);
    continue;
  }
  totalDelta += d - s0;
  if (d > s0 + 50) fled++;
  console.log(`  bot-${i}: ${s0.toFixed(0)} -> ${d.toFixed(0)} (${d - s0 >= 0 ? "+" : ""}${(d - s0).toFixed(0)})`);
}
const survivors = N_BOTS - eaten;
console.log(
  `fled (moved >50 away): ${fled}/${N_BOTS} | eaten: ${eaten}/${N_BOTS} | ` +
    `mean dist change: ${(totalDelta / Math.max(1, survivors)).toFixed(0)} (survivors)`,
);
console.log(
  fled >= N_BOTS * 0.6
    ? "PASS: bots flee a bigger predator."
    : "FAIL: bots do not reliably flee — they ignore/approach the predator.",
);
