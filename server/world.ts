// Headless, deterministic game engine (v0.7 keystone).
//
// This is the game logic extracted from index.ts with three properties that make
// it trainable:
//   1. State is OWNED by the World instance (no module-level globals), so many
//      independent worlds can run in one process (parallel training rollouts).
//   2. Randomness comes from a SEEDED PRNG (this.rng), not Math.random(), so the
//      same seed + same inputs → the same trajectory (reproducible training +
//      golden tests against the Python sim).
//   3. Time is a VIRTUAL clock (this.now, advanced by step()), not Date.now(), so
//      buff/merge/respawn timers are deterministic and independent of wall-clock.
//
// step(actions) advances one tick and RETURNS events (deaths). It never touches
// sockets. The live server (index.ts) wraps a World, turns client messages into
// input, and turns returned events into socket messages. The trainer will wrap the
// same logic (ported to Python) and turn events into rewards.
//
// Tunable numbers still come from the shared CONFIG (the single source of truth).
import { CONFIG } from "../shared/config";
import { radiusOf, speedOf } from "../shared/math";
import { SpatialGrid } from "./spatial-grid";

// ---- seeded PRNG (mulberry32) -------------------------------------------------
// Tiny, fast, good-enough statistical quality for a game. Deterministic from a
// 32-bit integer seed. Returns a float in [0, 1) just like Math.random().
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- entity types (moved verbatim from index.ts) ------------------------------
export interface Cell {
  id: string;
  ownerId: string;
  x: number;
  y: number;
  mass: number;
  vx: number;
  vy: number;
  mergeAt: number;
  raged: boolean;
}

// Gameplay player state owned by the World. The socket lives in index.ts, keyed
// by this id — the World knows nothing about networking.
export interface WorldPlayer {
  id: string;
  name: string;
  color: string;
  targetX: number;
  targetY: number;
  splitWanted: boolean;
  ejectWanted: boolean;
  speedBuffUntil: number;
  antiAgingUntil: number;
  magnetUntil: number;
}

export interface ServerFood {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  friction: number;
  transient: boolean;
  source: Mother | null;
}

export interface MassBlob {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
}

export interface Virus {
  x: number;
  y: number;
  vx: number;
  vy: number;
  fedCount: number;
  lastFedAngle: number;
}

export interface Mother {
  x: number;
  y: number;
  spawnTimer: number;
  consumedMass: number;
  spawnedFood: number;
}

export interface SpeedCellEntity {
  x: number;
  y: number;
}
export interface Explosive {
  x: number;
  y: number;
}
export interface AntiAgingEntity {
  x: number;
  y: number;
}
export interface MagnetEntity {
  x: number;
  y: number;
}

// Events returned by step(). The live server turns deaths into socket "dead"
// messages; the trainer turns them into reward signals.
export type WorldEvent = { type: "death"; playerId: string; killedBy: string | null };

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export class World {
  // ---- state (public so index.ts can build snapshots; treat as read-only) ----
  readonly players = new Map<string, WorldPlayer>();
  readonly cells: Cell[] = [];
  readonly food: ServerFood[] = [];
  readonly blobs: MassBlob[] = [];
  readonly viruses: Virus[] = [];
  readonly mothers: Mother[] = [];
  readonly speedCells: SpeedCellEntity[] = [];
  readonly explosives: Explosive[] = [];
  readonly antiAgings: AntiAgingEntity[] = [];
  readonly magnets: MagnetEntity[] = [];

  private readonly speedCellRespawnQueue: number[] = [];
  private readonly explosiveRespawnQueue: number[] = [];
  private readonly antiAgingRespawnQueue: number[] = [];
  private readonly magnetRespawnQueue: number[] = [];

  // virtual clock in ms, advanced by step(). Replaces Date.now() for all timers.
  now = 0;
  private readonly tickIntervalMs = 1000 / CONFIG.tickRate;
  private readonly dt = 1 / CONFIG.tickRate;

  private nextCellId = 1;
  private bonusFoodCount = 0;
  private readonly rng: () => number;

  // collected during a step(), returned to the caller, reset each step.
  private events: WorldEvent[] = [];

  readonly foodGrid: SpatialGrid<ServerFood>;
  readonly blobGrid: SpatialGrid<MassBlob>;
  readonly virusGrid: SpatialGrid<Virus>;
  readonly motherGrid: SpatialGrid<Mother>;
  readonly speedCellGrid: SpatialGrid<SpeedCellEntity>;
  readonly explosiveGrid: SpatialGrid<Explosive>;
  readonly antiAgingGrid: SpatialGrid<AntiAgingEntity>;
  readonly magnetGrid: SpatialGrid<MagnetEntity>;

  constructor(seed: number) {
    this.rng = mulberry32(seed);

    const W = CONFIG.world.width;
    const H = CONFIG.world.height;
    const cs = CONFIG.spatialGridCellSize;
    this.foodGrid = new SpatialGrid<ServerFood>(W, H, cs);
    this.blobGrid = new SpatialGrid<MassBlob>(W, H, cs);
    this.virusGrid = new SpatialGrid<Virus>(W, H, cs);
    this.motherGrid = new SpatialGrid<Mother>(W, H, cs);
    this.speedCellGrid = new SpatialGrid<SpeedCellEntity>(W, H, cs);
    this.explosiveGrid = new SpatialGrid<Explosive>(W, H, cs);
    this.antiAgingGrid = new SpatialGrid<AntiAgingEntity>(W, H, cs);
    this.magnetGrid = new SpatialGrid<MagnetEntity>(W, H, cs);

    for (let i = 0; i < CONFIG.food.count; i++) this.food.push(this.spawnFood());
    for (let i = 0; i < CONFIG.virus.count; i++) this.viruses.push(this.spawnVirus());
    for (let i = 0; i < CONFIG.mother.count; i++) this.mothers.push(this.spawnMother());
    for (let i = 0; i < CONFIG.speedCell.count; i++) this.speedCells.push(this.spawnSpeedCell());
    for (let i = 0; i < CONFIG.explosive.count; i++) this.explosives.push(this.spawnExplosive());
    for (let i = 0; i < CONFIG.antiAging.count; i++) this.antiAgings.push(this.spawnAntiAging());
    for (let i = 0; i < CONFIG.magnet.count; i++) this.magnets.push(this.spawnMagnet());
  }

  // ---- helpers ----------------------------------------------------------------
  private newCellId(): string {
    return `c${this.nextCellId++}`;
  }

  private randomColor(): string {
    return `hsl(${Math.floor(this.rng() * 360)}, 70%, 55%)`;
  }

  private randomPosition(): { x: number; y: number } {
    const margin = 200;
    return {
      x: margin + this.rng() * (CONFIG.world.width - 2 * margin),
      y: margin + this.rng() * (CONFIG.world.height - 2 * margin),
    };
  }

  private randomFoodFriction(): number {
    const { foodFrictionMin, foodFrictionMax } = CONFIG.mother;
    return foodFrictionMin + this.rng() * (foodFrictionMax - foodFrictionMin);
  }

  private spawnFood(): ServerFood {
    return {
      x: this.rng() * CONFIG.world.width,
      y: this.rng() * CONFIG.world.height,
      vx: 0,
      vy: 0,
      color: this.randomColor(),
      friction: CONFIG.mother.foodFrictionMin,
      transient: false,
      source: null,
    };
  }

  private spawnVirus(): Virus {
    const margin = 150;
    return {
      x: margin + this.rng() * (CONFIG.world.width - 2 * margin),
      y: margin + this.rng() * (CONFIG.world.height - 2 * margin),
      vx: 0,
      vy: 0,
      fedCount: 0,
      lastFedAngle: 0,
    };
  }

  private spawnMother(): Mother {
    const margin = 300;
    return {
      x: margin + this.rng() * (CONFIG.world.width - 2 * margin),
      y: margin + this.rng() * (CONFIG.world.height - 2 * margin),
      spawnTimer: CONFIG.mother.spawnInterval,
      consumedMass: 0,
      spawnedFood: 0,
    };
  }

  private spawnAt(margin: number): { x: number; y: number } {
    return {
      x: margin + this.rng() * (CONFIG.world.width - 2 * margin),
      y: margin + this.rng() * (CONFIG.world.height - 2 * margin),
    };
  }
  private spawnSpeedCell(): SpeedCellEntity {
    return this.spawnAt(150);
  }
  private spawnExplosive(): Explosive {
    return this.spawnAt(150);
  }
  private spawnAntiAging(): AntiAgingEntity {
    return this.spawnAt(150);
  }
  private spawnMagnet(): MagnetEntity {
    return this.spawnAt(150);
  }

  motherEffectiveMass(m: Mother): number {
    return CONFIG.mother.mass + m.consumedMass * CONFIG.mother.consumedSizeFactor;
  }

  // ---- player lifecycle / input (called by index.ts between steps) ------------
  addPlayer(id: string, name: string, color: string): WorldPlayer {
    let player = this.players.get(id);
    if (!player) {
      player = {
        id,
        name,
        color,
        targetX: 0,
        targetY: 0,
        splitWanted: false,
        ejectWanted: false,
        speedBuffUntil: 0,
        antiAgingUntil: 0,
        magnetUntil: 0,
      };
      this.players.set(id, player);
    } else {
      player.name = name;
      player.color = color;
    }
    return player;
  }

  removePlayer(id: string): void {
    for (let i = this.cells.length - 1; i >= 0; i--) {
      if (this.cells[i].ownerId === id) this.cells.splice(i, 1);
    }
    this.players.delete(id);
  }

  setInput(id: string, targetX: number, targetY: number): void {
    const p = this.players.get(id);
    if (!p) return;
    p.targetX = targetX;
    p.targetY = targetY;
  }

  requestSplit(id: string): void {
    const p = this.players.get(id);
    if (p) p.splitWanted = true;
  }

  requestEject(id: string): void {
    const p = this.players.get(id);
    if (p) p.ejectWanted = true;
  }

  // (re)spawn a single cell for a player at a random position, clearing any
  // existing cells and resetting their buffs.
  spawnPlayerCells(id: string): void {
    const player = this.players.get(id);
    if (!player) return;
    for (let i = this.cells.length - 1; i >= 0; i--) {
      if (this.cells[i].ownerId === id) this.cells.splice(i, 1);
    }
    const pos = this.randomPosition();
    this.cells.push({
      id: this.newCellId(),
      ownerId: id,
      x: pos.x,
      y: pos.y,
      mass: CONFIG.player.startMass,
      vx: 0,
      vy: 0,
      mergeAt: 0,
      raged: false,
    });
    player.targetX = pos.x;
    player.targetY = pos.y;
    player.speedBuffUntil = 0;
    player.antiAgingUntil = 0;
    player.magnetUntil = 0;
  }

  // ---- the tick ---------------------------------------------------------------
  // Advances the virtual clock by one tick, runs the full physics pipeline, and
  // returns the events that occurred (deaths). Order is identical to the old tick().
  step(): WorldEvent[] {
    this.events = [];
    this.now += this.tickIntervalMs;
    const now = this.now;

    for (const p of this.players.values()) {
      if (p.splitWanted) {
        this.doSplit(p, now);
        p.splitWanted = false;
      }
      if (p.ejectWanted) {
        this.doEject(p);
        p.ejectWanted = false;
      }
    }

    for (const c of this.cells) this.moveCell(c, now);

    for (const b of this.blobs) {
      b.x += b.vx * this.dt;
      b.y += b.vy * this.dt;
      b.vx *= CONFIG.eject.friction;
      b.vy *= CONFIG.eject.friction;
      if (Math.abs(b.vx) < 1) b.vx = 0;
      if (Math.abs(b.vy) < 1) b.vy = 0;
      b.x = clamp(b.x, 0, CONFIG.world.width);
      b.y = clamp(b.y, 0, CONFIG.world.height);
    }
    for (const v of this.viruses) {
      v.x += v.vx * this.dt;
      v.y += v.vy * this.dt;
      v.vx *= CONFIG.virus.friction;
      v.vy *= CONFIG.virus.friction;
      if (Math.abs(v.vx) < 1) v.vx = 0;
      if (Math.abs(v.vy) < 1) v.vy = 0;
      v.x = clamp(v.x, 0, CONFIG.world.width);
      v.y = clamp(v.y, 0, CONFIG.world.height);
    }

    for (const m of this.mothers) {
      m.spawnTimer -= this.tickIntervalMs;
      if (m.spawnTimer <= 0) {
        this.motherSpawnFood(m);
        m.spawnTimer = CONFIG.mother.spawnInterval;
      }
    }

    for (const f of this.food) {
      if (f.vx === 0 && f.vy === 0) continue;
      f.x += f.vx * this.dt;
      f.y += f.vy * this.dt;
      f.vx *= f.friction;
      f.vy *= f.friction;
      if (f.vx * f.vx + f.vy * f.vy < 100) {
        f.vx = 0;
        f.vy = 0;
      }
      if (f.x <= 0) {
        f.x = 0;
        f.vx = 0;
        f.vy = 0;
      } else if (f.x >= CONFIG.world.width) {
        f.x = CONFIG.world.width;
        f.vx = 0;
        f.vy = 0;
      }
      if (f.y <= 0) {
        f.y = 0;
        f.vx = 0;
        f.vy = 0;
      } else if (f.y >= CONFIG.world.height) {
        f.y = CONFIG.world.height;
        f.vx = 0;
        f.vy = 0;
      }
    }

    for (let i = this.speedCellRespawnQueue.length - 1; i >= 0; i--) {
      if (now >= this.speedCellRespawnQueue[i]) {
        this.speedCells.push(this.spawnSpeedCell());
        this.speedCellRespawnQueue.splice(i, 1);
      }
    }
    for (let i = this.explosiveRespawnQueue.length - 1; i >= 0; i--) {
      if (now >= this.explosiveRespawnQueue[i]) {
        this.explosives.push(this.spawnExplosive());
        this.explosiveRespawnQueue.splice(i, 1);
      }
    }
    for (let i = this.antiAgingRespawnQueue.length - 1; i >= 0; i--) {
      if (now >= this.antiAgingRespawnQueue[i]) {
        this.antiAgings.push(this.spawnAntiAging());
        this.antiAgingRespawnQueue.splice(i, 1);
      }
    }
    for (let i = this.magnetRespawnQueue.length - 1; i >= 0; i--) {
      if (now >= this.magnetRespawnQueue[i]) {
        this.magnets.push(this.spawnMagnet());
        this.magnetRespawnQueue.splice(i, 1);
      }
    }

    this.foodGrid.rebuild(this.food);
    this.blobGrid.rebuild(this.blobs);
    this.virusGrid.rebuild(this.viruses);
    this.motherGrid.rebuild(this.mothers);
    this.speedCellGrid.rebuild(this.speedCells);
    this.explosiveGrid.rebuild(this.explosives);
    this.antiAgingGrid.rebuild(this.antiAgings);
    this.magnetGrid.rebuild(this.magnets);

    this.repelSiblings(now);
    this.feedViruses();
    this.applyMagnet(now);
    this.eatFood();
    this.sweepEatenFood();
    this.eatBlobs();
    this.sweepEatenBlobs();
    this.eatMothers(now);
    this.eatSpeedCells(now);
    this.eatExplosives(now);
    this.eatAntiAgings(now);
    this.eatMagnets(now);
    this.handleVirusCollisions(now);
    this.handleRageContacts(now);
    this.mergeSiblings(now);
    this.eatOpponents();

    for (const c of this.cells) {
      const owner = this.players.get(c.ownerId);
      let rate = CONFIG.player.decayRate;
      if (owner && now < owner.antiAgingUntil) {
        rate *= CONFIG.antiAging.decayMultiplier;
      }
      c.mass *= 1 - rate * this.dt;
      if (c.mass < CONFIG.player.minMass) c.mass = CONFIG.player.minMass;
    }

    return this.events;
  }

  // emit a death event if `ownerId` has no cells left. Called after any removal.
  private checkDeath(ownerId: string, killedBy: string | null): void {
    const stillAlive = this.cells.some((c) => c.ownerId === ownerId);
    if (!stillAlive) {
      this.events.push({ type: "death", playerId: ownerId, killedBy });
    }
  }

  private moveCell(c: Cell, now: number): void {
    const owner = this.players.get(c.ownerId);
    if (!owner) return;

    c.x += c.vx * this.dt;
    c.y += c.vy * this.dt;
    c.vx *= CONFIG.player.splitFriction;
    c.vy *= CONFIG.player.splitFriction;
    if (Math.abs(c.vx) < 1) c.vx = 0;
    if (Math.abs(c.vy) < 1) c.vy = 0;

    const dx = owner.targetX - c.x;
    const dy = owner.targetY - c.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 1) {
      let mult = 1;
      if (now < owner.speedBuffUntil) mult *= CONFIG.speedCell.speedMultiplier;
      if (c.raged) mult *= CONFIG.explosive.rageSpeedMultiplier;
      const speed = speedOf(c.mass) * mult;
      const step = Math.min(speed * this.dt, dist);
      c.x += (dx / dist) * step;
      c.y += (dy / dist) * step;
    }

    const r = radiusOf(c.mass);
    c.x = clamp(c.x, r, CONFIG.world.width - r);
    c.y = clamp(c.y, r, CONFIG.world.height - r);
  }

  private repelSiblings(now: number): void {
    const byOwner = new Map<string, Cell[]>();
    for (const c of this.cells) {
      const list = byOwner.get(c.ownerId);
      if (list) list.push(c);
      else byOwner.set(c.ownerId, [c]);
    }
    for (const own of byOwner.values()) {
      for (let i = 0; i < own.length; i++) {
        const a = own[i];
        const ar = radiusOf(a.mass);
        for (let j = i + 1; j < own.length; j++) {
          const b = own[j];
          const eitherRaged = a.raged || b.raged;
          if (!eitherRaged && now >= a.mergeAt && now >= b.mergeAt) continue;
          const br = radiusOf(b.mass);
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          const minD = ar + br;
          if (d >= minD) continue;
          const overlap = minD - d;
          const ux = d > 0 ? dx / d : 1;
          const uy = d > 0 ? dy / d : 0;
          const totalMass = a.mass + b.mass;
          const pushA = (b.mass / totalMass) * overlap;
          const pushB = (a.mass / totalMass) * overlap;
          a.x -= ux * pushA;
          a.y -= uy * pushA;
          b.x += ux * pushB;
          b.y += uy * pushB;
        }
      }
    }
  }

  private eatFood(): void {
    for (const c of this.cells) {
      const r = radiusOf(c.mass);
      const rSq = r * r;
      this.foodGrid.forEachInRange(c.x - r, c.y - r, c.x + r, c.y + r, (f) => {
        if (f.x < 0) return;
        const dx = f.x - c.x;
        const dy = f.y - c.y;
        if (dx * dx + dy * dy <= rSq) {
          c.mass += CONFIG.food.mass;
          if (f.transient) {
            f.x = -1;
          } else {
            f.x = this.rng() * CONFIG.world.width;
            f.y = this.rng() * CONFIG.world.height;
            f.vx = 0;
            f.vy = 0;
            f.color = this.randomColor();
          }
        }
      });
    }
  }

  private eatBlobs(): void {
    for (const c of this.cells) {
      const r = radiusOf(c.mass);
      const rSq = r * r;
      this.blobGrid.forEachInRange(c.x - r, c.y - r, c.x + r, c.y + r, (b) => {
        if (b.x < 0) return;
        const dx = b.x - c.x;
        const dy = b.y - c.y;
        if (dx * dx + dy * dy <= rSq) {
          c.mass += CONFIG.eject.blobMass;
          b.x = -1;
        }
      });
    }
  }

  private sweepEatenBlobs(): void {
    for (let i = this.blobs.length - 1; i >= 0; i--) {
      if (this.blobs[i].x < 0) this.blobs.splice(i, 1);
    }
  }

  private sweepEatenFood(): void {
    for (let i = this.food.length - 1; i >= 0; i--) {
      const f = this.food[i];
      if (f.x < 0) {
        if (f.source) {
          f.source.spawnedFood = Math.max(0, f.source.spawnedFood - 1);
        } else if (f.transient) {
          this.bonusFoodCount = Math.max(0, this.bonusFoodCount - 1);
        }
        this.food.splice(i, 1);
      }
    }
  }

  private feedViruses(): void {
    for (const b of this.blobs) {
      if (b.x < 0) continue;
      const vr = radiusOf(CONFIG.virus.mass);
      this.virusGrid.forEachInRange(b.x - vr, b.y - vr, b.x + vr, b.y + vr, (v) => {
        if (b.x < 0) return;
        const dx = b.x - v.x;
        const dy = b.y - v.y;
        if (dx * dx + dy * dy <= vr * vr) {
          v.fedCount++;
          v.lastFedAngle = Math.atan2(b.vy, b.vx);
          b.x = -1;
          if (v.fedCount >= CONFIG.virus.feedThreshold) {
            v.fedCount = 0;
            if (this.viruses.length < CONFIG.virus.maxCount) {
              this.viruses.push({
                x: v.x,
                y: v.y,
                vx: Math.cos(v.lastFedAngle) * CONFIG.virus.shootVelocity,
                vy: Math.sin(v.lastFedAngle) * CONFIG.virus.shootVelocity,
                fedCount: 0,
                lastFedAngle: 0,
              });
            }
          }
        }
      });
    }
  }

  private mintMotherFood(m: Mother, speed: number, counted: boolean): void {
    const angle = this.rng() * Math.PI * 2;
    this.food.push({
      x: m.x,
      y: m.y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      color: this.randomColor(),
      friction: this.randomFoodFriction(),
      transient: true,
      source: counted ? m : null,
    });
    if (!counted) this.bonusFoodCount++;
  }

  private motherSpawnFood(m: Mother): void {
    const baseR = radiusOf(CONFIG.mother.mass);
    const effR = radiusOf(this.motherEffectiveMass(m));
    const speed = CONFIG.mother.foodInitialVelocity * (effR / baseR);

    for (let i = 0; i < CONFIG.mother.foodPerSpawn; i++) {
      if (m.spawnedFood >= CONFIG.mother.maxSpawnedFood) break;
      this.mintMotherFood(m, speed, true);
      m.spawnedFood++;
    }

    let bonus = Math.floor(m.consumedMass * CONFIG.mother.foodPerConsumedMass);
    if (bonus < 1 && m.consumedMass > 0) bonus = 1;
    if (bonus > 0) {
      m.consumedMass = Math.max(0, m.consumedMass - bonus * CONFIG.mother.foodMassCost);
      for (let i = 0; i < bonus; i++) {
        if (this.bonusFoodCount >= CONFIG.mother.maxTotalBonusFood) break;
        this.mintMotherFood(m, speed, false);
      }
    }
  }

  private eatMothers(now: number): void {
    for (let mi = this.mothers.length - 1; mi >= 0; mi--) {
      const m = this.mothers[mi];
      const effMass = this.motherEffectiveMass(m);
      const mr = radiusOf(effMass);
      const mrSq = mr * mr;
      const consumeThreshold = CONFIG.mother.consumeMassRatio * effMass;
      const popThreshold = CONFIG.mother.popThreshold * (effMass / CONFIG.mother.mass);
      for (let ci = this.cells.length - 1; ci >= 0; ci--) {
        const c = this.cells[ci];
        const dx = c.x - m.x;
        const dy = c.y - m.y;
        if (dx * dx + dy * dy > mrSq) continue;

        if (c.mass >= popThreshold) {
          this.popCell(c, effMass, now);
          this.mothers[mi] = this.spawnMother();
          break;
        } else if (c.mass < consumeThreshold) {
          m.consumedMass += c.mass * CONFIG.mother.consumeConvertRate;
          this.cells.splice(ci, 1);
          this.checkDeath(c.ownerId, "Mother");
        }
      }
    }
  }

  private eatSpeedCells(now: number): void {
    const sr = radiusOf(CONFIG.speedCell.mass);
    for (let si = this.speedCells.length - 1; si >= 0; si--) {
      const s = this.speedCells[si];
      for (const c of this.cells) {
        const reach = Math.max(radiusOf(c.mass), sr);
        const dx = c.x - s.x;
        const dy = c.y - s.y;
        if (dx * dx + dy * dy <= reach * reach) {
          const owner = this.players.get(c.ownerId);
          if (owner) owner.speedBuffUntil = now + CONFIG.speedCell.buffDurationMs;
          this.speedCells.splice(si, 1);
          this.speedCellRespawnQueue.push(now + CONFIG.speedCell.respawnInterval);
          break;
        }
      }
    }
  }

  private eatExplosives(now: number): void {
    const er = radiusOf(CONFIG.explosive.mass);
    for (let ei = this.explosives.length - 1; ei >= 0; ei--) {
      const e = this.explosives[ei];
      for (const c of this.cells) {
        if (c.mass < CONFIG.explosive.consumableMinMass) continue;
        const reach = Math.max(radiusOf(c.mass), er);
        const dx = c.x - e.x;
        const dy = c.y - e.y;
        if (dx * dx + dy * dy <= reach * reach) {
          c.raged = true;
          this.explosives.splice(ei, 1);
          this.explosiveRespawnQueue.push(now + CONFIG.explosive.respawnInterval);
          break;
        }
      }
    }
  }

  private eatAntiAgings(now: number): void {
    const ar = radiusOf(CONFIG.antiAging.mass);
    for (let ai = this.antiAgings.length - 1; ai >= 0; ai--) {
      const a = this.antiAgings[ai];
      for (const c of this.cells) {
        if (c.mass < CONFIG.antiAging.consumableMinMass) continue;
        const reach = Math.max(radiusOf(c.mass), ar);
        const dx = c.x - a.x;
        const dy = c.y - a.y;
        if (dx * dx + dy * dy <= reach * reach) {
          const owner = this.players.get(c.ownerId);
          if (owner) owner.antiAgingUntil = now + CONFIG.antiAging.buffDurationMs;
          this.antiAgings.splice(ai, 1);
          this.antiAgingRespawnQueue.push(now + CONFIG.antiAging.respawnInterval);
          break;
        }
      }
    }
  }

  private eatMagnets(now: number): void {
    const mr = radiusOf(CONFIG.magnet.mass);
    for (let mi = this.magnets.length - 1; mi >= 0; mi--) {
      const mg = this.magnets[mi];
      for (const c of this.cells) {
        if (c.mass < CONFIG.magnet.consumableMinMass) continue;
        const reach = Math.max(radiusOf(c.mass), mr);
        const dx = c.x - mg.x;
        const dy = c.y - mg.y;
        if (dx * dx + dy * dy <= reach * reach) {
          const owner = this.players.get(c.ownerId);
          if (owner) owner.magnetUntil = now + CONFIG.magnet.buffDurationMs;
          this.magnets.splice(mi, 1);
          this.magnetRespawnQueue.push(now + CONFIG.magnet.respawnInterval);
          break;
        }
      }
    }
  }

  private applyMagnet(now: number): void {
    const buffed = this.cells.filter((c) => {
      const o = this.players.get(c.ownerId);
      return o ? now < o.magnetUntil : false;
    });
    if (buffed.length === 0) return;

    const mult = CONFIG.magnet.pullRadiusMultiplier;
    for (const c of buffed) {
      const range = radiusOf(c.mass) * mult;
      const rangeSq = range * range;
      this.foodGrid.forEachInRange(c.x - range, c.y - range, c.x + range, c.y + range, (f) => {
        const dx = c.x - f.x;
        const dy = c.y - f.y;
        const dSq = dx * dx + dy * dy;
        if (dSq > rangeSq) return;
        for (const other of buffed) {
          if (other === c) continue;
          const odx = other.x - f.x;
          const ody = other.y - f.y;
          const oDSq = odx * odx + ody * ody;
          if (oDSq >= dSq) continue;
          const oRange = radiusOf(other.mass) * mult;
          if (oDSq <= oRange * oRange) return;
        }
        f.x += dx * CONFIG.magnet.pullLerp;
        f.y += dy * CONFIG.magnet.pullLerp;
      });
    }
  }

  private handleRageContacts(now: number): void {
    const contactsByRaged = new Map<Cell, Cell[]>();
    for (const raged of this.cells) {
      if (!raged.raged) continue;
      const rr = radiusOf(raged.mass);
      const victims: Cell[] = [];
      for (const other of this.cells) {
        if (other === raged) continue;
        if (other.ownerId === raged.ownerId) continue;
        const or = radiusOf(other.mass);
        const sum = rr + or;
        const dx = raged.x - other.x;
        const dy = raged.y - other.y;
        if (dx * dx + dy * dy <= sum * sum) victims.push(other);
      }
      if (victims.length > 0) contactsByRaged.set(raged, victims);
    }

    for (const [raged, victims] of contactsByRaged) {
      for (const v of victims) {
        v.mass *= 0.8;
        this.fragmentCell(v, now);
      }
      this.fragmentCell(raged, now);
    }
  }

  private fragmentCell(c: Cell, now: number): void {
    const idx = this.cells.indexOf(c);
    if (idx < 0) return;
    const totalMass = c.mass;
    const ownerId = c.ownerId;
    const x = c.x;
    const y = c.y;
    this.cells.splice(idx, 1);

    const ownerCount = this.cells.filter((cc) => cc.ownerId === ownerId).length;
    const slotsLeft = CONFIG.player.maxCells - ownerCount;
    const pieces = Math.min(CONFIG.explosive.explodePieces, slotsLeft);
    if (pieces <= 0) {
      this.checkDeath(ownerId, null);
      return;
    }

    const weights: number[] = [];
    let sumW = 0;
    for (let i = 0; i < pieces; i++) {
      const w = 0.5 + this.rng();
      weights.push(w);
      sumW += w;
    }

    for (let i = 0; i < pieces; i++) {
      const mass = (weights[i] / sumW) * totalMass;
      const angle = (i / pieces) * Math.PI * 2 + this.rng() * 0.3;
      this.cells.push({
        id: this.newCellId(),
        ownerId: ownerId,
        x: x,
        y: y,
        mass: Math.max(CONFIG.player.minMass, mass),
        vx: Math.cos(angle) * 700 * (0.8 + this.rng() * 0.4),
        vy: Math.sin(angle) * 700 * (0.8 + this.rng() * 0.4),
        mergeAt: now + CONFIG.player.mergeCooldownBase,
        raged: false,
      });
    }
  }

  private doSplit(player: WorldPlayer, now: number): void {
    const own = this.cells.filter((c) => c.ownerId === player.id);
    if (own.length === 0) return;
    if (own.length >= CONFIG.player.maxCells) return;

    own.sort((a, b) => b.mass - a.mass);
    let total = own.length;
    for (const c of own) {
      if (total >= CONFIG.player.maxCells) break;
      if (c.mass < CONFIG.player.splitMinMass) continue;
      const dx = player.targetX - c.x;
      const dy = player.targetY - c.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const newMass = c.mass / 2;
      c.mass = newMass;
      const cooldown =
        CONFIG.player.mergeCooldownBase + newMass * CONFIG.player.mergeCooldownPerMass;
      c.mergeAt = now + cooldown;
      this.cells.push({
        id: this.newCellId(),
        ownerId: c.ownerId,
        x: c.x,
        y: c.y,
        mass: newMass,
        vx: ux * CONFIG.player.splitVelocity,
        vy: uy * CONFIG.player.splitVelocity,
        mergeAt: now + cooldown,
        raged: c.raged,
      });
      total++;
    }
  }

  private doEject(player: WorldPlayer): void {
    const required = Math.max(
      CONFIG.eject.minCellMass,
      CONFIG.player.minMass + CONFIG.eject.costMass,
    );
    for (const c of this.cells) {
      if (c.ownerId !== player.id) continue;
      if (c.mass < required) continue;
      const dx = player.targetX - c.x;
      const dy = player.targetY - c.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const r = radiusOf(c.mass);
      c.mass -= CONFIG.eject.costMass;
      this.blobs.push({
        x: c.x + ux * (r + CONFIG.eject.radius + 2),
        y: c.y + uy * (r + CONFIG.eject.radius + 2),
        vx: ux * CONFIG.eject.initialVelocity,
        vy: uy * CONFIG.eject.initialVelocity,
        color: player.color,
      });
    }
  }

  private handleVirusCollisions(now: number): void {
    const vr = radiusOf(CONFIG.virus.mass);
    for (let i = this.cells.length - 1; i >= 0; i--) {
      const c = this.cells[i];
      if (c.mass < CONFIG.virus.popThreshold) continue;
      const cr = radiusOf(c.mass);
      let hit: Virus | null = null;
      this.virusGrid.forEachInRange(c.x - cr, c.y - cr, c.x + cr, c.y + cr, (v) => {
        if (hit) return;
        const dx = c.x - v.x;
        const dy = c.y - v.y;
        const limit = cr - vr * 0.5;
        if (limit > 0 && dx * dx + dy * dy <= limit * limit) hit = v;
      });
      if (hit) {
        const idx = this.viruses.indexOf(hit);
        if (idx >= 0) {
          this.popCell(c, CONFIG.virus.mass, now);
          this.viruses.splice(idx, 1);
          this.viruses.push(this.spawnVirus());
        }
      }
    }
  }

  private popCell(c: Cell, addedMass: number, now: number): void {
    const ownCount = this.cells.filter((x) => x.ownerId === c.ownerId).length;
    const freeSlots = CONFIG.player.maxCells - ownCount;
    if (freeSlots <= 0) {
      c.mass += addedMass;
      return;
    }
    const pieces = Math.min(freeSlots + 1, 8);
    const pieceMass = (c.mass + addedMass) / pieces;
    c.mass = pieceMass;
    c.mergeAt = now + CONFIG.player.mergeCooldownBase;
    for (let i = 1; i < pieces; i++) {
      const angle = (i / pieces) * Math.PI * 2;
      this.cells.push({
        id: this.newCellId(),
        ownerId: c.ownerId,
        x: c.x,
        y: c.y,
        mass: pieceMass,
        vx: Math.cos(angle) * 800,
        vy: Math.sin(angle) * 800,
        mergeAt: now + CONFIG.player.mergeCooldownBase,
        raged: false,
      });
    }
  }

  private mergeSiblings(now: number): void {
    let changed = true;
    while (changed) {
      changed = false;
      outer: for (let i = 0; i < this.cells.length; i++) {
        const a = this.cells[i];
        if (now < a.mergeAt) continue;
        if (a.raged) continue;
        for (let j = i + 1; j < this.cells.length; j++) {
          const b = this.cells[j];
          if (b.ownerId !== a.ownerId) continue;
          if (now < b.mergeAt) continue;
          if (b.raged) continue;
          const ar = radiusOf(a.mass);
          const br = radiusOf(b.mass);
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const limit = Math.max(ar, br);
          if (dx * dx + dy * dy < limit * limit) {
            const survivorIdx = a.mass >= b.mass ? i : j;
            const victimIdx = a.mass >= b.mass ? j : i;
            const survivor = this.cells[survivorIdx];
            const victim = this.cells[victimIdx];
            survivor.mass += victim.mass;
            this.cells.splice(victimIdx, 1);
            changed = true;
            break outer;
          }
        }
      }
    }
  }

  private eatOpponents(): void {
    for (let i = this.cells.length - 1; i >= 0; i--) {
      const victim = this.cells[i];
      for (const predator of this.cells) {
        if (predator === victim) continue;
        if (predator.ownerId === victim.ownerId) continue;
        if (predator.mass < victim.mass * CONFIG.player.eatRatio) continue;
        const pr = radiusOf(predator.mass);
        const dx = predator.x - victim.x;
        const dy = predator.y - victim.y;
        if (dx * dx + dy * dy < pr * pr) {
          predator.mass += victim.mass;
          this.cells.splice(i, 1);
          const killer = this.players.get(predator.ownerId);
          this.checkDeath(victim.ownerId, killer?.name ?? null);
          break;
        }
      }
    }
  }
}
