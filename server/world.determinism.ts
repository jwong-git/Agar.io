// Determinism harness for the headless World (v0.7 Phase 1 sanity check).
//
// The whole point of the World refactor is that (seed + config + input sequence)
// fully determines the trajectory. This script proves it:
//   - two worlds with the SAME seed + SAME scripted inputs must end identical,
//   - a world with a DIFFERENT seed must end different.
//
// It also doubles as the TS-side anchor for the future Python golden test: dump
// this trajectory hash and assert the numpy sim reproduces it.
//
// Run:  npx tsx server/world.determinism.ts
import { World } from "./world";

const STEPS = 600;

// A fixed, reproducible "script": one player who sweeps the target around in a
// circle and splits/ejects on a fixed cadence. No Math.random() here — the script
// itself must be deterministic for the comparison to mean anything.
function runScripted(seed: number): string {
  const world = new World(seed);
  const id = "p1";
  world.addPlayer(id, "Tester", "#ff0000");
  world.spawnPlayerCells(id);

  for (let t = 0; t < STEPS; t++) {
    const angle = (t / STEPS) * Math.PI * 4;
    world.setInput(id, 2500 + Math.cos(angle) * 1500, 2500 + Math.sin(angle) * 1500);
    if (t % 50 === 0 && t > 0) world.requestSplit(id);
    if (t % 37 === 0 && t > 0) world.requestEject(id);
    world.step();
  }
  return hashWorld(world);
}

// A compact, order-stable fingerprint of the world state. Cells are sorted by id
// so array order can't make identical states look different. Numbers are rounded
// to blunt the last bits of float noise (irrelevant for the determinism claim).
function hashWorld(world: World): string {
  const r = (n: number) => Math.round(n * 1000) / 1000;
  const cells = [...world.cells]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((c) => `${c.id}:${r(c.x)},${r(c.y)},${r(c.mass)},${c.raged ? 1 : 0}`)
    .join("|");
  return [
    `now=${world.now}`,
    `cells=${world.cells.length}`,
    `food=${world.food.length}`,
    `blobs=${world.blobs.length}`,
    `viruses=${world.viruses.length}`,
    `mothers=${world.mothers.length}`,
    cells,
  ].join(" / ");
}

const a = runScripted(12345);
const b = runScripted(12345);
const c = runScripted(99999);

const sameSeedMatches = a === b;
const diffSeedDiffers = a !== c;

console.log(`same seed  → identical: ${sameSeedMatches ? "PASS" : "FAIL"}`);
console.log(`diff seed  → differs:   ${diffSeedDiffers ? "PASS" : "FAIL"}`);
console.log(`\ntrajectory hash (seed 12345, ${STEPS} steps):\n${a.slice(0, 200)}...`);

if (!sameSeedMatches || !diffSeedDiffers) {
  console.error("\nDETERMINISM CHECK FAILED");
  process.exit(1);
}
console.log("\nDETERMINISM CHECK PASSED");
