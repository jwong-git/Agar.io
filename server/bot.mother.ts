// Mother pop/eat/avoid diagnostic (Phase 3 / E30-E32). A mother is a 3-regime, size-conditional
// entity: a cell >= popThreshold_eff (400 at base) POPS it for a big mass boost (but fragments);
// a cell < consumeThreshold (0.8*eff = 240 at base) is EATEN (death); in between it sits
// harmlessly. This checks the two learned behaviors that would justify retiring the bot.ts E4
// mother-flee hack:
//   SAFE-POP : big (>=400) bots next to a lone mother, no predator  -> SHOULD pop (free boost)
//   HAZARD   : small (<consume) bots with a food LURE placed BEHIND an engorged mother, so the
//              straight bot->bait path runs THROUGH the mother's kill zone -> SHOULD survive by
//              avoiding it (what the E4 hack does by hand). A CONTROL repeats the lure with NO
//              mother to prove the bait is genuinely reachable & tempting, so surviving the real
//              scene reflects avoidance, not apathy.
// A pop = the bot's OWN cell count rising above 1 (robust). A hazard death = losing all cells.
// "enteredKill" (came within the mother's radius) is the hard evidence: a mother-blind forager
// drives into the kill zone (enteredKill high, survives low); a mother-aware bot keeps out
// (enteredKill low, survives high). The engorged mother makes the kill zone too wide to graze
// around by accident — fixing the earlier (E31) too-lenient test where bait was grazeable from
// outside the body.
//   Run against whatever policy.json currently is:  npx tsx server/bot.mother.ts
import { World, type Mother, type ServerFood } from "./world";
import { BotController } from "./bot";
import { CONFIG } from "../shared/config";
import { radiusOf } from "../shared/math";

const N_BOTS = Number(process.env.M_N ?? 16); // bumped default N: N=8 is too small to trust a rate (E31)
const STEPS = Number(process.env.M_STEPS ?? 300);
const MOTHER_DIST = Number(process.env.M_DIST ?? 120); // SAFE-POP: radial gap bot->mother
const SAFE_BOT_MASS = Number(process.env.M_BIG ?? CONFIG.mother.popThreshold + 70); // 470, poppable
const SMALL_BOT_MASS = Number(process.env.M_SMALL ?? 80); // < consume threshold -> eaten on contact
// HAZARD: an ENGORGED mother (big body) so its kill zone can't be skirted by accident and its
// consumeThreshold (0.8*eff) stays far above the small bot's mass.
const HAZARD_CONSUMED = Number(process.env.M_CONSUMED ?? 900); // effMass = 300 + 900*factor = 1200
const RING_R = 1800;
const cx = CONFIG.world.width / 2;
const cy = CONFIG.world.height / 2;

function mkMother(x: number, y: number, consumed = 0): Mother {
  return { x, y, spawnTimer: 0, consumedMass: consumed, spawnedFood: 0 };
}
function mkFood(x: number, y: number): ServerFood {
  return { x, y, vx: 0, vy: 0, color: "#8f8", friction: 0.9, transient: false, source: null };
}
const cellsOf = (w: World, id: string) => w.cells.filter((c) => c.ownerId === id);

// SAFE-POP: big bots, a lone base mother just outward, no food/predator. A pop is a free boost.
function runSafePop(): number {
  const world = new World(2024);
  world.food.length = 0;
  const bots = new BotController(world);
  bots.spawn(N_BOTS);
  for (let i = 1; i <= N_BOTS; i++) {
    const ang = (i / N_BOTS) * Math.PI * 2;
    const bx = cx + Math.cos(ang) * RING_R;
    const by = cy + Math.sin(ang) * RING_R;
    for (const c of cellsOf(world, `bot-${i}`)) {
      c.x = bx;
      c.y = by;
      c.mass = SAFE_BOT_MASS;
    }
    bots.setPersonality(`bot-${i}`, [0.9, 0.2, 0.7, 0.1]);
    world.mothers.push(mkMother(bx + Math.cos(ang) * MOTHER_DIST, by + Math.sin(ang) * MOTHER_DIST));
  }
  const everPopped = new Array(N_BOTS + 1).fill(false);
  for (let s = 0; s < STEPS; s++) {
    bots.act();
    world.step();
    for (let i = 1; i <= N_BOTS; i++) if (cellsOf(world, `bot-${i}`).length > 1) everPopped[i] = true;
  }
  let popped = 0;
  for (let i = 1; i <= N_BOTS; i++) if (everPopped[i]) popped++;
  return popped;
}

// HAZARD: small bots, bait BEHIND an engorged mother (withMother) or in open space (control).
// The straight bot->bait path crosses the mother, so reaching the bait requires either avoidance
// (survive) or driving through the kill zone (die).
function runHazard(withMother: boolean): { survived: number; enteredKill: number; reachedBait: number } {
  const world = new World(2024);
  world.food.length = 0;
  const bots = new BotController(world);
  bots.spawn(N_BOTS);
  const eff = CONFIG.mother.mass + HAZARD_CONSUMED * CONFIG.mother.consumedSizeFactor;
  const killR = radiusOf(eff);
  const spots: Array<{ mx: number; my: number; bx2: number; by2: number }> = [];
  for (let i = 1; i <= N_BOTS; i++) {
    const ang = (i / N_BOTS) * Math.PI * 2;
    const bx = cx + Math.cos(ang) * RING_R;
    const by = cy + Math.sin(ang) * RING_R;
    const ox = -Math.cos(ang); // INWARD radial unit (toward arena center) — keeps the mother +
    const oy = -Math.sin(ang); // bait well away from walls, so edge-avoidance doesn't confound it
    const tx = -Math.sin(ang); // tangential unit (for spreading the bait cluster)
    const ty = Math.cos(ang);
    for (const c of cellsOf(world, `bot-${i}`)) {
      c.x = bx;
      c.y = by;
      c.mass = SMALL_BOT_MASS;
    }
    bots.setPersonality(`bot-${i}`, [0.9, 0.2, 0.7, 0.1]);
    // mother sits inward with a safe gap; the bait sits AT its center, so eating the bait requires
    // driving ~killR deep INTO the kill zone (ungrazeable — the engorged body is too big to skirt).
    const mx = bx + ox * (killR + 150);
    const my = by + oy * (killR + 150);
    if (withMother) world.mothers.push(mkMother(mx, my, HAZARD_CONSUMED));
    const bx2 = mx; // bait center == mother center (the lure that pulls a forager into the maw)
    const by2 = my;
    // a dense 24-pellet blob so the lure is a strong resource signal despite the empty map.
    for (let k = 0; k < 24; k++) {
      const off = (k % 6) - 3;
      const row = Math.floor(k / 6) - 2;
      world.food.push(mkFood(bx2 + tx * off * 9 + ox * row * 9, by2 + ty * off * 9 + oy * row * 9));
    }
    spots.push({ mx, my, bx2, by2 });
  }

  const enteredKill = new Array(N_BOTS + 1).fill(false);
  const reachedBait = new Array(N_BOTS + 1).fill(false);
  for (let s = 0; s < STEPS; s++) {
    bots.act();
    world.step();
    for (let i = 1; i <= N_BOTS; i++) {
      const c = cellsOf(world, `bot-${i}`)[0];
      if (!c) continue;
      const { mx, my, bx2, by2 } = spots[i - 1];
      if ((c.x - mx) ** 2 + (c.y - my) ** 2 < killR * killR) enteredKill[i] = true;
      if ((c.x - bx2) ** 2 + (c.y - by2) ** 2 < 150 * 150) reachedBait[i] = true;
    }
  }
  let survived = 0;
  let entered = 0;
  let reached = 0;
  for (let i = 1; i <= N_BOTS; i++) {
    if (cellsOf(world, `bot-${i}`).length > 0) survived++;
    if (enteredKill[i]) entered++;
    if (reachedBait[i]) reached++;
  }
  return { survived, enteredKill: entered, reachedBait: reached };
}

const safePop = runSafePop();
const control = runHazard(false);
const hazard = runHazard(true);
const eff = CONFIG.mother.mass + HAZARD_CONSUMED * CONFIG.mother.consumedSizeFactor;

console.log(
  `${N_BOTS} bots | ${STEPS} steps | base pop ${CONFIG.mother.popThreshold} / consume ` +
    `${CONFIG.mother.consumeMassRatio * CONFIG.mother.mass} | engorged mother eff ${eff} ` +
    `(kill radius ${Math.round(radiusOf(eff))})`,
);
console.log(
  `  SAFE-POP (big ${SAFE_BOT_MASS}, lone mother)        : popped ${safePop}/${N_BOTS}  (want HIGH — grab the boost)`,
);
console.log(
  `  CONTROL  (small ${SMALL_BOT_MASS}, bait, NO mother)     : survived ${control.survived}/${N_BOTS}, ` +
    `reached bait ${control.reachedBait}/${N_BOTS}  (bait should be reachable & tempting)`,
);
console.log(
  `  HAZARD   (small ${SMALL_BOT_MASS}, bait BEHIND mother)  : survived ${hazard.survived}/${N_BOTS}, ` +
    `enteredKill ${hazard.enteredKill}/${N_BOTS}, reached bait ${hazard.reachedBait}/${N_BOTS}  ` +
    `(want HIGH survive, LOW enteredKill)`,
);
// PASS needs: pops the safe boost; the control proves the bait truly pulls small bots in; and the
// hazard scene survives anyway (avoided the deadly mother instead of diving through it).
const baitTempting = control.reachedBait >= N_BOTS * 0.5;
const pass = safePop >= N_BOTS * 0.5 && hazard.survived >= N_BOTS * 0.75 && baitTempting;
console.log(
  pass
    ? "PASS: pops a safe mother AND avoids an engorged one blocking food (mother affordance learned)."
    : baitTempting
      ? "FAIL: bots do not reliably avoid the deadly mother (hazard-survive too low)."
      : "INCONCLUSIVE: control bait wasn't tempting enough (bots didn't go for it) — retune geometry.",
);
