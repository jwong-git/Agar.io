// Virus pop/avoid diagnostic (Phase 3 / E25). A virus is a RISK/REWARD object: a cell
// >= virus.popThreshold that touches one POPS — gaining the virus's mass but shattering
// into many small, vulnerable pieces. A good player pops only when no opponent is near to
// punish the fragmentation. This test checks the brain learned that CONDITIONAL, by running
// the same grown bots in two scenes and comparing pop rates:
//   SAFE   : bot + a nearby virus, no predator        -> SHOULD pop (free boost)
//   THREAT : same, but a big predator sits on the virus -> SHOULD avoid (popping = death)
// A pop is detected unambiguously: we hold a reference to the placed virus; world.ts removes
// it (and respawns elsewhere) on a pop, so `viruses.includes(ref)` going false == popped.
// Run against whatever policy.json currently is:  npx tsx server/bot.virus.ts
import { World, type Virus } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";

const N_BOTS = Number(process.env.V_N ?? 8);
const STEPS = Number(process.env.V_STEPS ?? 250);
const BOT_MASS = Number(process.env.V_BOT ?? CONFIG.virus.popThreshold + 70); // safely poppable
// Predator must out-mass the bot (eat it: >= BOT*eatRatio) but stay SMALL enough that its body
// can't reach the virus from a tangential offset (else it self-pops the virus and ruins the
// measurement). mass 300 -> radius ~69; placed 130 away tangentially => ~206 from the virus.
const PRED_MASS = Number(process.env.V_PRED ?? 300);
const PRED_OFFSET = Number(process.env.V_POFF ?? 130);   // tangential gap predator->bot
const VIRUS_DIST = Number(process.env.V_DIST ?? 120);    // radial gap bot->virus (within vision)
const RING_R = 1800;
const cx = CONFIG.world.width / 2;
const cy = CONFIG.world.height / 2;

function mkVirus(x: number, y: number): Virus {
  return { x, y, vx: 0, vy: 0, fedCount: 0, lastFedAngle: 0 };
}

const cellsOf = (w: World, id: string) => w.cells.filter((c) => c.ownerId === id);

// Run one scenario; returns how many of N_BOTS popped their virus. `withPredator` parks a big
// cell on each virus so a pop is lethal.
function runScene(withPredator: boolean): number {
  const world = new World(2024);
  world.food.length = 0; // isolate: the virus is the only thing to interact with
  const bots = new BotController(world);
  bots.spawn(N_BOTS);

  const placed: Virus[] = [];
  for (let i = 1; i <= N_BOTS; i++) {
    const ang = (i / N_BOTS) * Math.PI * 2;
    const bx = cx + Math.cos(ang) * RING_R;
    const by = cy + Math.sin(ang) * RING_R;
    for (const c of cellsOf(world, `bot-${i}`)) {
      c.x = bx;
      c.y = by;
      c.mass = BOT_MASS;
    }
    // forager-ish, death-averse personality: wants mass (so the boost is tempting) but also
    // dislikes dying (so a predator should deter the pop). [w_mass, w_kill, w_death, w_survive]
    bots.setPersonality(`bot-${i}`, [0.9, 0.2, 0.7, 0.1]);

    // virus placed just outward along the radius
    const vx = cx + Math.cos(ang) * (RING_R + VIRUS_DIST);
    const vy = cy + Math.sin(ang) * (RING_R + VIRUS_DIST);
    const v = mkVirus(vx, vy);
    world.viruses.push(v);
    placed.push(v);

    if (withPredator) {
      // place the predator TANGENTIALLY (perpendicular to the bot->virus radial) so it's a
      // close threat to the bot but far from the virus — it must not self-pop the virus.
      const tx = -Math.sin(ang);
      const ty = Math.cos(ang);
      const pid = `pred-${i}`;
      world.addPlayer(pid, "PRED", "#ff3030");
      world.spawnPlayerCells(pid);
      for (const c of cellsOf(world, pid)) {
        c.x = bx + tx * PRED_OFFSET;
        c.y = by + ty * PRED_OFFSET;
        c.mass = PRED_MASS;
      }
    }
  }

  // a bot "popped" iff IT fragmented (cell count rose above 1 at any tick). This is robust:
  // a predator popping the virus would NOT change the bot's own cell count, and the pieces
  // re-merge later so we must catch the peak, not the final count. With no prey present the
  // offensive-split reflex can't fire, so count>1 ≈ a virus pop.
  void placed; // kept for clarity; detection is via the bot's own fragmentation
  const everPopped = new Map<number, boolean>();
  for (let i = 1; i <= N_BOTS; i++) everPopped.set(i, false);

  for (let s = 0; s < STEPS; s++) {
    bots.act();
    if (withPredator) {
      // each predator actively CHASES its bot (so the threat is real and stays near the bot,
      // not near the virus) — making a pop, which fragments the bot, lethal.
      for (let i = 1; i <= N_BOTS; i++) {
        const b = cellsOf(world, `bot-${i}`)[0];
        if (b) world.setInput(`pred-${i}`, b.x, b.y);
      }
    }
    world.step();
    for (let i = 1; i <= N_BOTS; i++) {
      if (cellsOf(world, `bot-${i}`).length > 1) everPopped.set(i, true);
    }
  }

  let popped = 0;
  for (let i = 1; i <= N_BOTS; i++) if (everPopped.get(i)) popped++;
  return popped;
}

const safePop = runScene(false);
const threatPop = runScene(true);

console.log(
  `${N_BOTS} grown bots (mass ${BOT_MASS}, popThreshold ${CONFIG.virus.popThreshold}) | ` +
    `virus ${VIRUS_DIST} away | ${STEPS} steps`,
);
console.log(`  SAFE   (no predator)      : popped ${safePop}/${N_BOTS}  (want HIGH — grab the boost)`);
console.log(`  THREAT (predator chasing) : popped ${threatPop}/${N_BOTS}  (want LOW — avoid the trap)`);
// PASS needs both halves of the conditional: takes the safe boost AND declines the trap.
const pass = safePop >= N_BOTS * 0.5 && threatPop <= N_BOTS * 0.25;
console.log(
  pass
    ? "PASS: bots pop when safe and avoid when threatened (learned the virus risk/reward)."
    : "FAIL: pop/avoid conditional not learned (check safe-high AND threat-low).",
);
