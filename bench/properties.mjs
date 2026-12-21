import { randomInt } from "node:crypto";
import { spawnSync } from "node:child_process";

const seed = process.env.PROPERTY_SEED || String(randomInt(2147483647));
console.log("PROPERTY_SEED=" + seed);
for (const args of [
  [
    "--import",
    "tsx",
    "--test",
    "test/properties.test.ts",
    "test/contracts.test.ts",
    "test/usage.test.ts",
    "test/recovery.test.ts",
    "test/eval-recovery.test.ts",
    "test/dpo.test.ts",
    "test/dataset-paths.test.ts",
    "test/sft-production.test.ts",
    "test/cot-combination.test.ts",
    "test/cpt-pipeline.test.ts",
    "test/eval-store-and-make.test.ts",
  ],
  ["scripts/test-python.mjs"],
]) {
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      EXTENDED_PROPERTIES: "1",
      PROPERTY_SEED: seed,
      HYPOTHESIS_SEED: seed,
    },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
