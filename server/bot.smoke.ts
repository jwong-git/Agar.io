// Headless smoke test for the learned-brain bots: run a World with N policy-driven
// bots for a while and report their masses. If the brain is doing anything sensible,
// masses should climb above the start mass (they're eating). Run:
//   npx tsx server/bot.smoke.ts
import { World } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";

const STEPS = 1500; // ~50s of game time at 30 Hz
const N_BOTS = 4;

const world = new World(12345);
const bots = new BotController(world);
bots.spawn(N_BOTS);

let respawns = 0;
for (let i = 0; i < STEPS; i++) {
  bots.act();
  world.step();
  const deadBefore = world.cells.filter((c) => c.ownerId.startsWith("bot-")).length;
  bots.respawnDead();
  if (world.cells.filter((c) => c.ownerId.startsWith("bot-")).length > deadBefore) respawns++;
}

const masses = new Map<string, number>();
for (const c of world.cells) {
  if (!c.ownerId.startsWith("bot-")) continue;
  masses.set(c.ownerId, (masses.get(c.ownerId) ?? 0) + c.mass);
}

console.log(`start mass per bot: ${CONFIG.player.startMass}`);
console.log(`after ${STEPS} steps (~${(STEPS / CONFIG.tickRate).toFixed(0)}s):`);
let grew = 0;
for (let i = 1; i <= N_BOTS; i++) {
  const m = masses.get(`bot-${i}`) ?? 0;
  if (m > CONFIG.player.startMass) grew++;
  console.log(`  bot-${i}: mass ${m.toFixed(1)}`);
}
console.log(`bots that grew: ${grew}/${N_BOTS} | respawn events: ${respawns}`);
console.log(grew > 0 ? "PASS: brain-driven bots are eating/growing." : "WARN: no bot grew — brain may be passive.");
