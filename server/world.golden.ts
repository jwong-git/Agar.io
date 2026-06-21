// Golden-trajectory dumper: runs a fixed, food-free scenario through the REAL
// world.ts engine and writes the per-step cell trajectory + the exact inputs to
// training/tests/golden_trajectory.json. training/tests/test_parity.py replays the
// same initial state + inputs through sim.py and asserts the cells match.
//
// No food: food respawn uses the RNG, which diverges harmlessly between the two
// PRNGs and would flake the test. Every system exercised here (move, split, merge,
// repel, eat-opponent, decay, walls) is RNG-free, so the two sims must agree to
// floating-point precision. Food eating is checked separately in test_parity.py.
//
// Run:  npx tsx server/world.golden.ts
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { World } from "./world";

const STEPS = 450;
const A = "A";
const B = "B";

// Fixed initial cells (override the random spawn). A is a big predator; B is small
// prey placed just to A's right so they collide and A eats B early, then A splits
// (step 30) and the siblings drift back together and eventually merge.
const INITIAL = [
  { ownerId: A, x: 2500, y: 2500, mass: 300 },
  { ownerId: B, x: 2560, y: 2500, mass: 60 },
];

// Deterministic, state-INDEPENDENT input schedule (so both sims get identical
// inputs without recomputation). Returned per step for each living player.
function actionAt(step: number): Record<string, { tx: number; ty: number; split: boolean }> {
  let a: { tx: number; ty: number; split: boolean };
  if (step < 30) a = { tx: 2560, ty: 2500, split: false };
  else if (step === 30) a = { tx: 3000, ty: 2500, split: true };
  else a = { tx: 2500, ty: 2500, split: false };
  const b = { tx: 2400, ty: 2500, split: false };
  return { [A]: a, [B]: b };
}

const world = new World(123);
// strip everything not in v0.7.0 scope so only the enabled systems act.
world.food.length = 0;
world.viruses.length = 0;
world.mothers.length = 0;
world.speedCells.length = 0;
world.explosives.length = 0;
world.antiAgings.length = 0;
world.magnets.length = 0;

// create the two players and override their spawned cell to the fixed initial state.
for (const init of INITIAL) {
  world.addPlayer(init.ownerId, init.ownerId, "#ffffff");
  world.spawnPlayerCells(init.ownerId);
}
// after both spawns, world.cells has exactly [A-cell, B-cell] in creation order.
for (const init of INITIAL) {
  const cell = world.cells.find((c) => c.ownerId === init.ownerId)!;
  cell.x = init.x;
  cell.y = init.y;
  cell.mass = init.mass;
}

const actions: Record<string, { tx: number; ty: number; split: boolean }>[] = [];
const trajectory: { ownerId: string; x: number; y: number; mass: number }[][] = [];

const r4 = (n: number) => Math.round(n * 10000) / 10000;

for (let t = 0; t < STEPS; t++) {
  const act = actionAt(t);
  actions.push(act);
  for (const [id, cmd] of Object.entries(act)) {
    if (!world.players.has(id)) continue;
    world.setInput(id, cmd.tx, cmd.ty);
    if (cmd.split) world.requestSplit(id);
  }
  world.step();
  const snap = world.cells
    .map((c) => ({ ownerId: c.ownerId, x: r4(c.x), y: r4(c.y), mass: r4(c.mass) }))
    .sort(
      (p, q) =>
        p.ownerId.localeCompare(q.ownerId) || q.mass - p.mass || p.x - q.x || p.y - q.y,
    );
  trajectory.push(snap);
}

const out = { steps: STEPS, initial: INITIAL, actions, trajectory };
const dir = join(import.meta.dirname, "..", "training", "tests");
mkdirSync(dir, { recursive: true });
const outPath = join(dir, "golden_trajectory.json");
writeFileSync(outPath, JSON.stringify(out));
console.log(`wrote ${outPath}  (${STEPS} steps, final cells=${trajectory[STEPS - 1].length})`);
