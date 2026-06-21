// Diagnostic: is the policy collapsed (all bots one fixed direction, piling into a
// corner) or does it actually steer? Runs brain-driven bots and reports, over time,
// each bot's centroid + the spread of movement directions chosen across all bots.
// Healthy = directions spread across many of the 16 buckets, positions roam.
// Collapsed = one direction bucket dominates, positions converge on a wall/corner.
//   npx tsx server/bot.diag.ts
import { World } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "./../shared/config";

const STEPS = 900;
const N_BOTS = 5;
const world = new World(777);
const bots = new BotController(world);
bots.spawn(N_BOTS);

const dirHist = new Array<number>(16).fill(0);

function centroid(id: string): { x: number; y: number } | null {
  let x = 0;
  let y = 0;
  let n = 0;
  for (const c of world.cells) {
    if (c.ownerId !== id) continue;
    x += c.x;
    y += c.y;
    n++;
  }
  return n ? { x: x / n, y: y / n } : null;
}

// jiggle metric: how often each bot's chosen direction changes, per second.
const prevDir = new Map<string, number>();
let flips = 0;
let adjacentFlips = 0;

for (let i = 0; i < STEPS; i++) {
  bots.act();
  world.step();
  bots.respawnDead();
  for (const b of bots.debugDirs()) {
    dirHist[b.dir]++;
    const pd = prevDir.get(b.id);
    if (pd !== undefined && pd !== b.dir) {
      flips++;
      const d = Math.abs(pd - b.dir);
      if (Math.min(d, 16 - d) === 1) adjacentFlips++;
    }
    prevDir.set(b.id, b.dir);
  }
  if (i % 150 === 149) {
    const pos = bots
      .debugDirs()
      .map((b) => {
        const c = centroid(b.id);
        return c ? `${b.id}@(${c.x.toFixed(0)},${c.y.toFixed(0)})dir${b.dir}` : `${b.id}:dead`;
      })
      .join("  ");
    console.log(`step ${i + 1}: ${pos}`);
  }
}

const total = dirHist.reduce((a, b) => a + b, 0);
const used = dirHist.filter((c) => c > 0).length;
const top = Math.max(...dirHist);
const secs = (STEPS / CONFIG.tickRate) * N_BOTS;
console.log(`\njiggle: ${flips} direction changes over ${(STEPS / CONFIG.tickRate).toFixed(0)}s x ${N_BOTS} bots ` +
  `= ${(flips / secs).toFixed(2)}/bot/s (${((adjacentFlips / Math.max(1, flips)) * 100).toFixed(0)}% are 1-bucket wobble)`);
console.log(`\nworld: ${CONFIG.world.width}x${CONFIG.world.height}`);
console.log(`direction buckets used: ${used}/16  | most-common bucket holds ${((top / total) * 100).toFixed(0)}% of decisions`);
console.log(`histogram (bucket:count): ${dirHist.map((c, i) => `${i}:${c}`).join(" ")}`);
console.log(used >= 6 && top / total < 0.5 ? "PASS: policy steers (no collapse)." : "WARN: looks collapsed/biased toward one direction.");
