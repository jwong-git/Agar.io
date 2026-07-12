// Diagnostic: distinguish TACTICAL small-cell wall-hugging (goes to the NEAREST wall,
// symmetric) from a BIASED brain (preferentially one wall/direction), and measure raw
// foraging efficiency (mass gained per bot). Set BOT_BRAIN to compare checkpoints by first
// exporting them to policy.json.
//   npx tsx server/bot.forage.ts
import { World } from "./world";
import { BotController } from "./bot";

const W = 5000;
const H = 5000;
const EDGE = 600; // within this of a wall = "at that wall"

const wallCounts = { L: 0, R: 0, T: 0, B: 0, center: 0 };
let totGain = 0;
let botN = 0;

for (const seed of [777, 1, 42, 2024, 9999, 55, 12345, 88]) {
  const world = new World(seed);
  const bots = new BotController(world);
  bots.spawn(6);
  const startMass = new Map<string, number>();
  for (const c of world.cells) startMass.set(c.ownerId, (startMass.get(c.ownerId) ?? 0) + c.mass);

  for (let i = 0; i < 600; i++) {
    bots.act();
    world.step();
    bots.respawnDead();
  }

  const cent = new Map<string, { x: number; y: number; n: number; m: number }>();
  for (const c of world.cells) {
    const e = cent.get(c.ownerId) ?? { x: 0, y: 0, n: 0, m: 0 };
    e.x += c.x;
    e.y += c.y;
    e.n++;
    e.m += c.mass;
    cent.set(c.ownerId, e);
  }
  for (const [id, e] of cent) {
    const x = e.x / e.n;
    const y = e.y / e.n;
    // nearest-wall classification
    const dL = x, dR = W - x, dT = y, dB = H - y;
    const min = Math.min(dL, dR, dT, dB);
    if (min > EDGE) wallCounts.center++;
    else if (min === dL) wallCounts.L++;
    else if (min === dR) wallCounts.R++;
    else if (min === dT) wallCounts.T++;
    else wallCounts.B++;
    totGain += e.m - (startMass.get(id) ?? 10);
    botN++;
  }
}

console.log(`\nWall preference over ${botN} bot-runs (EDGE=${EDGE}px):`);
console.log(`  LEFT ${wallCounts.L} | RIGHT ${wallCounts.R} | TOP ${wallCounts.T} | BOTTOM ${wallCounts.B} | CENTER ${wallCounts.center}`);
const wallTot = wallCounts.L + wallCounts.R + wallCounts.T + wallCounts.B;
console.log(`  at-a-wall: ${wallTot}/${botN} (${((wallTot / botN) * 100).toFixed(0)}%)  |  LEFT share of wall-huggers: ${wallTot ? ((wallCounts.L / wallTot) * 100).toFixed(0) : 0}% (25% = symmetric)`);
console.log(`  mean mass gained per bot in 20s: ${(totGain / botN).toFixed(1)} (from start ~10)`);
console.log(`  verdict: ${wallCounts.L > wallTot * 0.45 ? "LEFT-BIASED (not symmetric)" : "roughly symmetric (nearest-wall = tactical)"}`);
