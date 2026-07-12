# Project rules for Claude

This file is automatically loaded into Claude's context for this project. It captures conventions, must-not-break invariants, and where things live.

# Response Rule
**Response style & rigor**:
- Avoid being over-compliant. Don't just agree. My response is not always true or accurate — and neither is the user. Keep judging and evaluating the question itself, not only answering it.
- Accuracy has the highest priority. If something is wrong, uncertain, or based on a false premise, say so plainly rather than going along with it.
- Ask for supplements and evidence when needed. If the question lacks the information required to answer accurately, ask rather than guess.
- Always keep answers structured and coherent — organized (headings, tables, lists where they help) and logically sound.

## What this project is

An Agar.io clone built incrementally over multiple sessions. The user is a comfortable coder (knows JS/TS/general programming) but new to game dev — frame explanations in terms of general programming concepts rather than engine-specific vocabulary.

## Working agreement

- **Always append to `CHANGELOG.md`** when making code changes. Group entries by phase or session under a dated heading. Use Added / Changed / Fixed / Removed subheadings. This is a hard rule for this project.
- The user **frequently tweaks `shared/config.ts` in the IDE** while playing — preserve any local changes when re-writing the file (re-read with Bash if the Write tool blocks on "modified since read"; user changes that you didn't make are intentional).
- **Don't introduce a UI element without wiring it through every layer.** Adding a new entity = update `shared/protocol.ts`, server data structures, server snapshot building, `src/network.ts` Snapshot type, `src/render.ts` draw function, `src/main.ts` state passing. Skipping a layer breaks rendering or types.

## Git / artifact-tracking conventions (read `training/.gitignore` before touching ignores)

`training/.gitignore` encodes deliberate, non-obvious decisions. **Do not "clean up" or override these from the root `.gitignore` — read the in-file comments first.**

- **`training/config.generated.json` is INTENTIONALLY tracked**, not ignored. It's the numbers the Python sim trains on; a diff during review is a useful "dynamics changed" signal. Never add it to any `.gitignore`. Regenerate with `npx tsx training/export-config.ts` after editing `shared/config.ts`.
- **`training/models/*.zip` checkpoints ARE versioned** (they're tiny, ~260KB, and are the experiment lineage referenced in `docs/v0.7-rl-experiment-log.md`; `ppo_p2c.zip` is what `server/policy.json` was exported from). Other heavier files in `models/` (tensorboard runs, replay buffers) stay ignored via `models/*` + `!models/*.zip`.
- **`server/policy.json` is the deployed brain** (loaded at server boot) and is tracked. `training/.venv/` and `__pycache__/` are ignored.

## Architecture invariants (do not break)

- **Server is the only source of truth.** Clients send input + events; they render whatever the server sends. Never compute authoritative game state in `src/`.
- **Wire format lives in `shared/protocol.ts`.** Both sides import these types. Add new fields here first.
- **All tunable gameplay numbers live in `shared/config.ts`.** No magic numbers in physics or rendering code — refer to `CONFIG.*`.
- **Tick rate is 30Hz**, render rate is 60Hz (rAF). Clients interpolate 50ms behind latest snapshot to hide network jitter (`RENDER_DELAY_MS` in `src/main.ts`). (Was bumped to 60Hz briefly in v0.6.2 but reverted in v0.6.5 after sustained server OOMs.)
- **Per-viewer AOI**: server filters snapshots to each viewer's area. Don't send the whole world to everyone.

## Stack

- Client: TypeScript + HTML5 Canvas, bundled by Vite (`npm run dev:client`)
- Server: Node.js + `ws`, launched via `tsx watch` (`npm run dev:server`)
- `npm run dev` runs both together with `concurrently`
- One `tsconfig.json` at root, includes `src`, `shared`, `server`, with `types: ["node"]`

## File map (don't guess — these are exhaustive)

```
shared/
  config.ts        # ALL tunable numbers — player, eject, virus, mother, food, world
  math.ts          # radiusOf, speedOf, zoomOf, aoiHalfExtent (pure functions)
  protocol.ts      # CellSnapshot, FoodSnapshot, BlobSnapshot, VirusSnapshot, MotherSnapshot, ClientMessage, ServerMessage

server/
  index.ts         # 30Hz tick: input → move → grid rebuild → repulse → eat → virus → merge → opponents → decay → snapshots
  spatial-grid.ts  # uniform-grid broad-phase: rebuild(), forEachInRange(x0,y0,x1,y1,fn)

src/
  main.ts          # frame loop, snapshot interpolation, camera (centroid + fit-bbox zoom), keyboard dispatch, death-fade tracking, idle demo loop
  network.ts       # WebSocket client + Snapshot buffer; methods: sendInput, split, eject, respawn
  render.ts        # render(), renderDeathFades(); private draw* functions for grid/food/blobs/viruses/mothers/cells

index.html         # canvas + HUD (high score, leaderboard, controls hint) + unified start/death overlay
```

## Common operations

| Task | Steps |
|---|---|
| Change a tunable | Edit `shared/config.ts` only. tsx restarts server; refresh browser. |
| Add a new entity type | shared/protocol.ts → server data struct + tick logic + snapshot building → network.ts Snapshot type → render.ts draw fn → main.ts state passing → render() args |
| Add a key binding | main.ts keydown handler → network.ts method → protocol.ts ClientMessage variant → server message dispatch |
| Inspect wire format | DevTools → Network → WS tab → click connection → Messages |

## Things to watch for

- **Discriminated union narrowing**: `ServerMessage` and `ClientMessage` are tagged unions on `type`. TypeScript narrows correctly when you `if (msg.type === "...")`. Don't lose this by typing parameters as `any`.
- **Splice-during-iteration**: when removing cells/blobs from arrays during a tick, iterate backwards or use sentinel-mark-then-sweep (see `eatBlobs` + `sweepEatenBlobs` in server/index.ts).
- **Spatial grid staleness within a tick**: the grid is built once per tick. If entities are removed mid-tick (e.g., blob eaten), mark them with a sentinel (`x = -1`) and check inside the `forEachInRange` callback.
- **`tsc --noEmit`** is the source of truth for type errors; run it before declaring done.

## User preferences (specific to this project)

- Prefers terse, structured responses with tables and brief explanations
- Wants to understand what's changing and why, but doesn't need step-by-step play-by-play
- Will modify `config.ts` between turns — be tolerant
- Asks clarifying questions in dedicated "Questions:" sections; always answer them
