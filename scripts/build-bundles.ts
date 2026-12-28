import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "tsdown";
import configs from "../tsdown.config.ts";

// A fresh process releases Rolldown's native allocations after each independent
// bundle. Preserve config order, including the original clean settings.
const index = process.argv[2];
if (index !== undefined) {
  const config = configs[Number(index)];
  if (!config) throw new Error("Unknown bundle configuration");
  await build({ ...config, config: false });
} else {
  for (const [position] of configs.entries()) {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), String(position)], {
      stdio: "inherit",
    });
    if (child.status !== 0) throw child.error ?? new Error(`Bundle ${position} failed`);
  }
}
