// Rule-based bot — training scaffolding + RUNTIME FALLBACK.
//
// This is NOT the shipped AI (that's the learned policy in policy.json). It exists
// so the live server can fill bot slots when policy.json is missing or fails its
// version check, and as a behavioral baseline. A near-identical rule set lives in
// the Python trainer as the bootstrap opponent (see training/env.py); the two are
// allowed to drift because the scripted bot is just a sparring partner, not the
// product.
//
// It's a pure function: read World state for one bot, return the same input fields a
// human produces (targetX/targetY + an optional split). No internal state.
import { CONFIG } from "../shared/config";
import { radiusOf } from "../shared/math";
import type { World, Cell } from "./world";

export interface ScriptedDecision {
  targetX: number;
  targetY: number;
  split: boolean;
}

// How far (in cell radii) the bot reacts to things. Kept simple and generous.
const VISION = 900;

export function scriptedInput(world: World, botId: string): ScriptedDecision | null {
  // gather the bot's own cells: centroid (where it "is") + its biggest cell (what
  // it can eat/threaten with) + total mass.
  let cx = 0;
  let cy = 0;
  let count = 0;
  let myMax = 0;
  let biggest: Cell | null = null;
  for (const c of world.cells) {
    if (c.ownerId !== botId) continue;
    cx += c.x;
    cy += c.y;
    count++;
    if (c.mass > myMax) {
      myMax = c.mass;
      biggest = c;
    }
  }
  if (count === 0 || !biggest) return null; // dead / unspawned
  cx /= count;
  cy /= count;

  const visionSq = VISION * VISION;

  // --- 1) FLEE: nearest predator that could eat my biggest cell ---------------
  // --- 4/5) ATTACK: nearest prey my biggest cell could eat --------------------
  let threat: Cell | null = null;
  let threatDistSq = Infinity;
  let prey: Cell | null = null;
  let preyDistSq = Infinity;
  for (const c of world.cells) {
    if (c.ownerId === botId) continue;
    const dx = c.x - cx;
    const dy = c.y - cy;
    const dSq = dx * dx + dy * dy;
    if (dSq > visionSq) continue;
    // predator: its mass ≥ my biggest × eatRatio → it can eat me
    if (c.mass >= myMax * CONFIG.player.eatRatio) {
      if (dSq < threatDistSq) {
        threatDistSq = dSq;
        threat = c;
      }
    } else if (myMax >= c.mass * CONFIG.player.eatRatio) {
      // prey: my biggest ≥ its mass × eatRatio → I can eat it
      if (dSq < preyDistSq) {
        preyDistSq = dSq;
        prey = c;
      }
    }
  }

  // --- 2) POP-DODGE: a virus I'm big enough to pop on, sitting in my path ------
  // (only matters once viruses are enabled; harmless when world.viruses is empty)
  let dangerVirusX = 0;
  let dangerVirusY = 0;
  let dangerVirus = false;
  if (myMax >= CONFIG.virus.popThreshold) {
    let bestSq = visionSq;
    world.virusGrid.forEachInRange(cx - VISION, cy - VISION, cx + VISION, cy + VISION, (v) => {
      const dx = v.x - cx;
      const dy = v.y - cy;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestSq) {
        bestSq = dSq;
        dangerVirusX = v.x;
        dangerVirusY = v.y;
        dangerVirus = true;
      }
    });
  }

  // Decide a heading. Priority: flee > dodge virus > attack > eat food > wander.
  if (threat) {
    // run directly away from the predator.
    return { targetX: 2 * cx - threat.x, targetY: 2 * cy - threat.y, split: false };
  }

  if (dangerVirus) {
    // sidestep the virus: aim perpendicular to the bot→virus direction.
    const dx = dangerVirusX - cx;
    const dy = dangerVirusY - cy;
    return { targetX: cx - dy, targetY: cy + dx, split: false };
  }

  if (prey) {
    // chase. Split toward prey if it's close enough that a split lands the kill
    // and splitting is legal (enough mass, under the cell cap).
    const canSplit =
      myMax >= CONFIG.player.splitMinMass &&
      count < CONFIG.player.maxCells &&
      preyDistSq < (radiusOf(myMax) * 4) ** 2;
    return { targetX: prey.x, targetY: prey.y, split: canSplit };
  }

  // --- 6) EAT: head for the nearest food pellet -------------------------------
  let foodX = cx;
  let foodY = cy;
  let foundFood = false;
  let bestFoodSq = visionSq;
  world.foodGrid.forEachInRange(cx - VISION, cy - VISION, cx + VISION, cy + VISION, (f) => {
    if (f.x < 0) return;
    const dx = f.x - cx;
    const dy = f.y - cy;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestFoodSq) {
      bestFoodSq = dSq;
      foodX = f.x;
      foodY = f.y;
      foundFood = true;
    }
  });
  if (foundFood) return { targetX: foodX, targetY: foodY, split: false };

  // --- 7) WANDER: drift toward world center if nothing is interesting ----------
  return { targetX: CONFIG.world.width / 2, targetY: CONFIG.world.height / 2, split: false };
}
