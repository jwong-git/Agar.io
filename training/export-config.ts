// Emits shared/config.ts → training/config.generated.json so the Python sim reads
// the SAME numbers as the TS game. shared/config.ts stays the single source of
// truth; never hand-edit numbers into Python. Re-run this at the start of every
// training run (and it should run in CI) so the JSON can never go stale.
//
// It also writes two version fingerprints used by the model-compatibility check
// (see docs/v0.7-rl-bots-plan.md → "Version safeguard"):
//   - configHash:    sha256 of the canonical config JSON. A SOFT signal — a brain
//                    trained against a different hash still runs but may be stale.
//   - The INTERFACE hash (obs layout + action set) is NOT here; it lives with the
//     obs/action code once that exists (a HARD signal — mismatch = must retrain).
//
// Run:  npx tsx training/export-config.ts
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CONFIG } from "../shared/config";

// stable stringify: sort keys so the hash is order-independent.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

const configHash = createHash("sha256").update(stableStringify(CONFIG)).digest("hex").slice(0, 16);

const payload = {
  __generated: "DO NOT EDIT — emitted by training/export-config.ts from shared/config.ts",
  __configHash: configHash,
  config: CONFIG,
};

const outPath = join(import.meta.dirname, "config.generated.json");
writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n");
console.log(`wrote ${outPath}`);
console.log(`configHash = ${configHash}`);
