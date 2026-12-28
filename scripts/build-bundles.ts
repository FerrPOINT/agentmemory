import { build } from "tsdown";
import configs from "../tsdown.config.ts";

// Each config is already an independent bundle. Serial execution bounds the
// peak memory of Rolldown during a container build and preserves config order.
for (const config of configs) {
  await build({ ...config, config: false });
}
