// Smoke test: a single scripted bot should seek food and grow. Run:
//   npx tsx server/scripted-bot.smoke.ts
import { World } from "./world";
import { scriptedInput } from "./scripted-bot";

const world = new World(2024);
const id = "bot1";
world.addPlayer(id, "ScriptBot", "#00aaff");
world.spawnPlayerCells(id);

const massOf = () =>
  world.cells.filter((c) => c.ownerId === id).reduce((s, c) => s + c.mass, 0);

const start = massOf();
for (let t = 0; t < 1200; t++) {
  const d = scriptedInput(world, id);
  if (d) {
    world.setInput(id, d.targetX, d.targetY);
    if (d.split) world.requestSplit(id);
  }
  world.step();
  if (t % 300 === 0) console.log(`t=${t}  mass=${massOf().toFixed(1)}  cells=${world.cells.length}`);
}
const end = massOf();
console.log(`\nstart mass=${start.toFixed(1)}  end mass=${end.toFixed(1)}`);
console.log(end > start ? "PASS — bot grew by seeking food" : "FAIL — bot did not grow");
process.exit(end > start ? 0 : 1);
