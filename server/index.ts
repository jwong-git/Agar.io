// Live server: a thin NETWORK wrapper around a World (server/world.ts).
//
// All game logic now lives in World. This file only:
//   - serves the built client + the WebSocket on one port,
//   - maps sockets <-> world player ids,
//   - turns client messages into World input,
//   - each tick: steps the World, turns returned events into socket messages,
//     and builds per-viewer AOI snapshots from World state.
//
// It computes NO authoritative game state — that invariant now lives in World.
import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import sirv from "sirv";
import { CONFIG } from "../shared/config";
import { aoiHalfExtent } from "../shared/math";
import { World } from "./world";
import { BotController } from "./bot";
import type {
  ClientMessage,
  ServerMessage,
  CellSnapshot,
  FoodSnapshot,
  BlobSnapshot,
  VirusSnapshot,
  MotherSnapshot,
  SpeedCellSnapshot,
  ExplosiveSnapshot,
  AntiAgingSnapshot,
  MagnetSnapshot,
  LeaderboardEntry,
} from "../shared/protocol";

// The world is deterministic given (seed, config, input). Live play doesn't need
// determinism, but we still seed it so behavior is reproducible if we ever pin the
// seed for debugging. Vary per launch so each boot gets a fresh map. (Date.now at
// startup is fine — only step() must avoid wall-clock for trainability.)
const WORLD_SEED = Number(process.env.WORLD_SEED) || (Date.now() >>> 0);
const world = new World(WORLD_SEED);

// v0.7: AI opponents. They're World players with no socket, so sendSnapshots skips
// them automatically. BOT_COUNT env overrides CONFIG.bots.count (e.g. BOT_COUNT=0
// to play alone). The controller loads + version-checks server/policy.json once here.
const BOT_COUNT = process.env.BOT_COUNT !== undefined ? Number(process.env.BOT_COUNT) : CONFIG.bots.count;
const botController = new BotController(world);
if (BOT_COUNT > 0) botController.spawn(BOT_COUNT);

// networking-only maps; the World knows nothing about sockets.
const socketToPlayerId = new Map<WebSocket, string>();
const playerIdToSocket = new Map<string, WebSocket>();
// spectators watch the whole world without a cell (dev/observer "god view").
const spectators = new Set<WebSocket>();

const randomColor = (): string =>
  `hsl(${Math.floor(Math.random() * 360)}, 70%, 55%)`;

function validHexColor(s: unknown): s is string {
  return typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s);
}

function send(socket: WebSocket, msg: ServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
  }
}

// One HTTP server serves BOTH the built client (static files from dist/) and the
// WebSocket, on a single port. Static requests are served by sirv; only Upgrade
// requests to the /ws path are handed to the WebSocket server. In dev, Vite serves
// the client on :5173 and proxies /ws here (see vite.config.ts).
const PORT = Number(process.env.PORT) || CONFIG.port;
const serveStatic = sirv("dist", { single: true });
const httpServer = createServer((req, res) => {
  serveStatic(req, res, () => {
    res.statusCode = 404;
    res.end("Not found");
  });
});

// permessage-deflate is intentionally OFF (see history: V8 heap OOMs under
// sustained high-volume traffic with it on).
const wss = new WebSocketServer({ noServer: true });
httpServer.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname === "/ws") {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  } else {
    socket.destroy();
  }
});

httpServer.listen(PORT, () => {
  console.log(`[server] listening on http://localhost:${PORT} (client + ws at /ws)`);
});

wss.on("connection", (socket) => {
  socket.on("message", (raw) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "join") {
      const name = (msg.name || "Anon").slice(0, 16);
      const requestedColor = validHexColor(msg.color) ? msg.color : null;
      let id = socketToPlayerId.get(socket);
      if (!id) {
        id = randomUUID();
        socketToPlayerId.set(socket, id);
        playerIdToSocket.set(id, socket);
        world.addPlayer(id, name, requestedColor ?? randomColor());
        send(socket, {
          type: "welcome",
          id,
          world: { width: CONFIG.world.width, height: CONFIG.world.height },
        });
      } else {
        // rejoin (respawn): keep id, update name/color.
        const existing = world.players.get(id);
        const color = requestedColor ?? existing?.color ?? randomColor();
        world.addPlayer(id, name, color);
      }
      world.spawnPlayerCells(id);
    } else if (msg.type === "spectate") {
      // watch-only: no player cell. sendSnapshots will feed this socket a whole-world
      // view each tick. id "" tells the client it has no self.
      spectators.add(socket);
      send(socket, {
        type: "welcome",
        id: "",
        world: { width: CONFIG.world.width, height: CONFIG.world.height },
      });
    } else if (msg.type === "setSpeed") {
      setSimSpeed(msg.multiplier);
    } else {
      const id = socketToPlayerId.get(socket);
      if (!id) return;
      if (msg.type === "input") {
        world.setInput(id, msg.targetX, msg.targetY);
      } else if (msg.type === "split") {
        world.requestSplit(id);
      } else if (msg.type === "eject") {
        world.requestEject(id);
      }
    }
  });

  socket.on("close", () => {
    if (spectators.delete(socket) && spectators.size === 0) {
      // setSpeed is server-global; a spectator's fast-forward would otherwise
      // persist after they leave, leaving the live game stuck sped up. Reset to
      // the env-seeded base when the last spectator disconnects.
      setSimSpeed(baseSimSpeed);
    }
    const id = socketToPlayerId.get(socket);
    if (!id) return;
    world.removePlayer(id);
    socketToPlayerId.delete(socket);
    playerIdToSocket.delete(id);
  });
});

const tickIntervalMs = 1000 / CONFIG.tickRate;
// sim-speed multiplier: ticks fire faster (game runs faster in real time) while the
// virtual clock still advances by a fixed dt per step, so all game logic is unchanged —
// only wall-clock pacing differs. Driven by spectator fast-forward; SIM_SPEED env seeds it.
const baseSimSpeed = Math.max(1, Math.min(10, Math.floor(Number(process.env.SIM_SPEED) || 1)));
let simSpeed = baseSimSpeed;
let tickTimer = setInterval(tick, tickIntervalMs / simSpeed);
function setSimSpeed(multiplier: number): void {
  const next = Math.max(1, Math.min(10, Math.floor(Number(multiplier) || 1)));
  if (next === simSpeed) return;
  simSpeed = next;
  clearInterval(tickTimer);
  tickTimer = setInterval(tick, tickIntervalMs / simSpeed);
  console.log(`[server] sim speed -> ${simSpeed}x`);
}

// Per-tick instrumentation (unchanged): tps EMA + a periodic [tick] summary line.
let tickAccumMs = 0;
let tickAccumCount = 0;
let tickMaxMs = 0;
const TICK_LOG_INTERVAL = 90;
let lastTickAt = 0;
let tickIntervalEma = tickIntervalMs;

function tick(): void {
  const tickStart = performance.now();
  const nowReal = Date.now();

  if (lastTickAt > 0) {
    tickIntervalEma = tickIntervalEma * 0.9 + (nowReal - lastTickAt) * 0.1;
  }
  lastTickAt = nowReal;
  const effectiveTps = 1000 / tickIntervalEma;

  // 0) let the bots observe + choose input before the step consumes it.
  botController.act();

  // 1) advance the simulation, 2) deliver any deaths to their sockets.
  const events = world.step();
  for (const ev of events) {
    if (ev.type === "death") {
      const sock = playerIdToSocket.get(ev.playerId);
      if (sock) send(sock, { type: "dead", killedBy: ev.killedBy });
    }
  }

  // 3) respawn any bots that died this tick so the arena stays populated.
  botController.respawnDead();

  // leaderboard: total mass per owner (reads World state; network concern).
  const totalsByOwner = new Map<string, number>();
  for (const c of world.cells) {
    totalsByOwner.set(c.ownerId, (totalsByOwner.get(c.ownerId) ?? 0) + c.mass);
  }
  const leaderboard: LeaderboardEntry[] = [];
  for (const [id, mass] of totalsByOwner) {
    const p = world.players.get(id);
    if (!p) continue;
    leaderboard.push({ id, name: p.name, mass: Math.floor(mass) });
  }
  leaderboard.sort((a, b) => b.mass - a.mass);
  leaderboard.length = Math.min(leaderboard.length, 10);

  sendSnapshots(nowReal, leaderboard, effectiveTps);

  const tickMs = performance.now() - tickStart;
  tickAccumMs += tickMs;
  tickAccumCount++;
  if (tickMs > tickMaxMs) tickMaxMs = tickMs;
  if (tickAccumCount >= TICK_LOG_INTERVAL) {
    const avg = tickAccumMs / tickAccumCount;
    console.log(
      `[tick] tps=${effectiveTps.toFixed(1)} avg=${avg.toFixed(1)}ms max=${tickMaxMs.toFixed(1)}ms over ${tickAccumCount} ticks ` +
        `| players=${world.players.size} cells=${world.cells.length} food=${world.food.length} ` +
        `viruses=${world.viruses.length} blobs=${world.blobs.length} mothers=${world.mothers.length}`,
    );
    tickAccumMs = 0;
    tickAccumCount = 0;
    tickMaxMs = 0;
  }
}

// Per-viewer AOI box: centered on the player's cells, sized by their zoom (bigger
// players see further). Returns null when the player has no cells (dead/unspawned).
function viewerAOI(
  playerId: string,
): { x0: number; y0: number; x1: number; y1: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let totalMass = 0;
  for (const c of world.cells) {
    if (c.ownerId !== playerId) continue;
    minX = Math.min(minX, c.x);
    minY = Math.min(minY, c.y);
    maxX = Math.max(maxX, c.x);
    maxY = Math.max(maxY, c.y);
    totalMass += c.mass;
  }
  if (totalMass === 0) return null;
  const ext = aoiHalfExtent(totalMass);
  return { x0: minX - ext.x, y0: minY - ext.y, x1: maxX + ext.x, y1: maxY + ext.y };
}

type AOI = { x0: number; y0: number; x1: number; y1: number };

function sendSnapshots(
  nowReal: number,
  leaderboard: LeaderboardEntry[],
  tps: number,
): void {
  // buff countdowns are measured against the World's virtual clock.
  const nowVirtual = world.now;

  // Build a "state" message for a given area-of-interest box. Used both per-player
  // (their own AOI) and for spectators (the whole world).
  const build = (aoi: AOI): ServerMessage => {
    const vCells: CellSnapshot[] = [];
    for (const c of world.cells) {
      if (c.x < aoi.x0 || c.x > aoi.x1) continue;
      if (c.y < aoi.y0 || c.y > aoi.y1) continue;
      const owner = world.players.get(c.ownerId);
      const remaining = owner ? Math.max(0, owner.speedBuffUntil - nowVirtual) : 0;
      const antiAgingRemaining = owner
        ? Math.max(0, owner.antiAgingUntil - nowVirtual)
        : 0;
      const magnetRemaining = owner
        ? Math.max(0, owner.magnetUntil - nowVirtual)
        : 0;
      vCells.push({
        id: c.id,
        ownerId: c.ownerId,
        ownerName: owner?.name ?? "?",
        color: owner?.color ?? "#888",
        x: c.x,
        y: c.y,
        mass: c.mass,
        raged: c.raged || undefined,
        speedBuffRemainingMs: remaining > 0 ? remaining : undefined,
        antiAgingBuffRemainingMs:
          antiAgingRemaining > 0 ? antiAgingRemaining : undefined,
        magnetBuffRemainingMs: magnetRemaining > 0 ? magnetRemaining : undefined,
      });
    }
    const vFood: FoodSnapshot[] = [];
    world.foodGrid.forEachInRange(aoi.x0, aoi.y0, aoi.x1, aoi.y1, (f) => {
      if (f.x < 0) return;
      if (f.x < aoi.x0 || f.x > aoi.x1 || f.y < aoi.y0 || f.y > aoi.y1) return;
      vFood.push({ x: f.x, y: f.y, color: f.color });
    });
    const vBlobs: BlobSnapshot[] = [];
    for (const b of world.blobs) {
      if (b.x < aoi.x0 || b.x > aoi.x1) continue;
      if (b.y < aoi.y0 || b.y > aoi.y1) continue;
      vBlobs.push({ x: b.x, y: b.y, color: b.color });
    }
    const vViruses: VirusSnapshot[] = [];
    for (const v of world.viruses) {
      if (v.x < aoi.x0 || v.x > aoi.x1) continue;
      if (v.y < aoi.y0 || v.y > aoi.y1) continue;
      vViruses.push({ x: v.x, y: v.y, mass: CONFIG.virus.mass, fedCount: v.fedCount });
    }
    const vMothers: MotherSnapshot[] = [];
    world.motherGrid.forEachInRange(aoi.x0, aoi.y0, aoi.x1, aoi.y1, (m) => {
      vMothers.push({ x: m.x, y: m.y, mass: world.motherEffectiveMass(m) });
    });
    const vSpeed: SpeedCellSnapshot[] = [];
    world.speedCellGrid.forEachInRange(aoi.x0, aoi.y0, aoi.x1, aoi.y1, (s) => {
      vSpeed.push({ x: s.x, y: s.y, mass: CONFIG.speedCell.mass });
    });
    const vExplosives: ExplosiveSnapshot[] = [];
    world.explosiveGrid.forEachInRange(aoi.x0, aoi.y0, aoi.x1, aoi.y1, (e) => {
      vExplosives.push({ x: e.x, y: e.y, mass: CONFIG.explosive.mass });
    });
    const vAntiAgings: AntiAgingSnapshot[] = [];
    world.antiAgingGrid.forEachInRange(aoi.x0, aoi.y0, aoi.x1, aoi.y1, (a) => {
      vAntiAgings.push({ x: a.x, y: a.y, mass: CONFIG.antiAging.mass });
    });
    const vMagnets: MagnetSnapshot[] = [];
    world.magnetGrid.forEachInRange(aoi.x0, aoi.y0, aoi.x1, aoi.y1, (m) => {
      vMagnets.push({ x: m.x, y: m.y, mass: CONFIG.magnet.mass });
    });

    return {
      type: "state",
      t: nowReal,
      tps,
      simSpeed,
      cells: vCells,
      food: vFood,
      blobs: vBlobs,
      viruses: vViruses,
      mothers: vMothers,
      speedCells: vSpeed,
      explosives: vExplosives,
      antiAgings: vAntiAgings,
      magnets: vMagnets,
      leaderboard,
    };
  };

  for (const viewer of world.players.values()) {
    // skip world players with no socket (e.g. bots — they don't need snapshots, and
    // sending them would multiply the most expensive per-tick cost).
    const sock = playerIdToSocket.get(viewer.id);
    if (!sock) continue;
    const aoi = viewerAOI(viewer.id);
    if (!aoi) continue;
    send(sock, build(aoi));
  }

  // spectators all share one whole-world snapshot (built once).
  if (spectators.size > 0) {
    const full = build({ x0: 0, y0: 0, x1: CONFIG.world.width, y1: CONFIG.world.height });
    for (const sock of spectators) send(sock, full);
  }
}
