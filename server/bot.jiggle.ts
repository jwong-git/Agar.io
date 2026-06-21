// Jiggle test (E18 P2). "Jiggle" = the held movement direction flipping between adjacent
// buckets at successive re-decides when no strong signal exists, so the cell twitches in place
// instead of committing to a heading. We can't see twitch headlessly, but we CAN count how
// often bot.dir CHANGES across re-decide boundaries — a direct proxy. The direction-hysteresis
// decode (DIR_HYST) should cut the switch rate sharply while bots still forage (mass climbs).
// A/B it:   npx tsx server/bot.jiggle.ts              (hysteresis ON, default 0.1)
//           DIR_HYST=0 npx tsx server/bot.jiggle.ts   (OFF — plain argmax, expect more switches)
import { World } from "./world";
import { BotController } from "./bot";

const N_BOTS = 10;
const DECISIONS = 200;        // re-decide samples (each ~ACTION_REPEAT ticks apart)
const ACTION_REPEAT = 6;      // mirror bot.ts frame-skip so we sample once per decision

const world = new World(2024); // keeps its auto-spawned food field — open-space foraging
const bots = new BotController(world);
bots.spawn(N_BOTS);

const prevDir = new Map<string, number>();
const switches = new Map<string, number>();
for (const { id, dir } of bots.debugDirs()) {
  prevDir.set(id, dir);
  switches.set(id, 0);
}

let tick = 0;
const startMass = new Map<string, number>();
const massOf = (id: string) => world.cells.filter((c) => c.ownerId === id).reduce((s, c) => s + c.mass, 0);
for (let i = 1; i <= N_BOTS; i++) startMass.set(`bot-${i}`, massOf(`bot-${i}`));

for (let d = 0; d < DECISIONS; d++) {
  for (let k = 0; k < ACTION_REPEAT; k++) {
    bots.act();
    world.step();
    tick++;
  }
  // sample after a full decision window: did the held direction change?
  for (const { id, dir } of bots.debugDirs()) {
    if (dir !== prevDir.get(id)) switches.set(id, (switches.get(id) ?? 0) + 1);
    prevDir.set(id, dir);
  }
}

console.log(
  `${N_BOTS} bots, ${DECISIONS} decisions each (${tick} ticks) | DIR_HYST=${process.env.DIR_HYST ?? "0.1"} | open-space forage`,
);
let totalSw = 0, totalGain = 0;
for (let i = 1; i <= N_BOTS; i++) {
  const id = `bot-${i}`;
  const sw = switches.get(id) ?? 0;
  const gain = massOf(id) - (startMass.get(id) ?? 0);
  totalSw += sw;
  totalGain += gain;
  console.log(`  ${id}: dir-switches ${sw}/${DECISIONS} (${((100 * sw) / DECISIONS).toFixed(0)}%) | mass +${gain.toFixed(0)}`);
}
console.log(
  `mean switch rate: ${((100 * totalSw) / (N_BOTS * DECISIONS)).toFixed(1)}% of decisions | ` +
    `mean mass gain: +${(totalGain / N_BOTS).toFixed(0)} (foraging should still work)`,
);
