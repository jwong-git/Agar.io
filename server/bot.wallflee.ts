// Wall-flee test (E18 P1). The flee test (bot.flee.ts) puts the predator at center, so "flee
// straight away" never meets a wall. Here each bot sits AGAINST the left wall with a chasing
// predator directly to its RIGHT — so the naive flee heading (straight left) points INTO the
// wall. Without the wall-slide reflex the bot presses into the wall, stalls, and is caught;
// with it, the bot should run full-speed ALONG the wall (vertically) and survive.
// A/B it:   npx tsx server/bot.wallflee.ts            (reflex ON)
//           WALL_SLIDE=0 npx tsx server/bot.wallflee.ts (reflex OFF — expect more deaths/stalls)
import { World } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";

const N_BOTS = 8;
const STEPS = 150;        // ~5s at 30 Hz
const BOT_MASS = 50;      // prey to the predator (200 >> 50 * 1.25)
const PRED_MASS = 200;
const PRED_GAP = 600;     // predator starts this far to the bot's right (inside threat range 900)
const WALL_X = 130;       // bots start this close to the left wall (x=0)
const H = CONFIG.world.height;

const world = new World(2024);
world.food.length = 0; // isolate the flee behavior — no food to chase

const bots = new BotController(world);
bots.spawn(N_BOTS);

// each bot against the left wall at a spread of heights; its predator directly to the right.
const startPos = new Map<number, { x: number; y: number }>();
for (let i = 1; i <= N_BOTS; i++) {
  const by = ((i - 0.5) / N_BOTS) * H;
  for (const c of world.cells) {
    if (c.ownerId === `bot-${i}`) {
      c.x = WALL_X;
      c.y = by;
      c.mass = BOT_MASS;
    }
  }
  startPos.set(i, { x: WALL_X, y: by });

  const predId = `pred-${i}`;
  world.addPlayer(predId, "PRED", "#ff0000");
  world.spawnPlayerCells(predId);
  for (const c of world.cells) {
    if (c.ownerId === predId) {
      c.x = WALL_X + PRED_GAP;
      c.y = by;
      c.mass = PRED_MASS;
    }
  }
}

function centroid(ownerId: string): { x: number; y: number } | null {
  let sx = 0, sy = 0, n = 0;
  for (const c of world.cells) {
    if (c.ownerId === ownerId) { sx += c.x; sy += c.y; n++; }
  }
  return n === 0 ? null : { x: sx / n, y: sy / n };
}

for (let s = 0; s < STEPS; s++) {
  bots.act();
  // predators chase their bot (slow — mass 200 — so the bot can escape IF it doesn't stall)
  for (let i = 1; i <= N_BOTS; i++) {
    const b = centroid(`bot-${i}`);
    if (b) world.setInput(`pred-${i}`, b.x, b.y);
  }
  world.step();
}

console.log(
  `${N_BOTS} bots (mass ${BOT_MASS}) vs a chasing predator (mass ${PRED_MASS}) ${PRED_GAP} to their ` +
    `RIGHT, backs to the left wall | wall-slide ${process.env.WALL_SLIDE === "0" ? "OFF" : "ON"}, food cleared`,
);
let survived = 0, slid = 0;
for (let i = 1; i <= N_BOTS; i++) {
  const s0 = startPos.get(i)!;
  const b = centroid(`bot-${i}`);
  if (b === null) {
    console.log(`  bot-${i}: EATEN`);
    continue;
  }
  survived++;
  const along = Math.abs(b.y - s0.y); // distance travelled ALONG the wall
  if (along > 400) slid++;
  console.log(`  bot-${i}: survived | along-wall ${along.toFixed(0)} | x ${b.x.toFixed(0)}`);
}
console.log(
  `survived: ${survived}/${N_BOTS} | slid along wall (>400): ${slid}/${N_BOTS}`,
);
console.log(
  survived >= N_BOTS * 0.6 && slid >= N_BOTS * 0.5
    ? "PASS: bots slide along the wall and survive instead of stalling into it."
    : "FAIL: bots stall against the wall / get caught.",
);
