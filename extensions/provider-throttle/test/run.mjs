/**
 * 运行全部测试：node test/run.mjs
 * 需要 jiti（pi 自带一份，这里直接借用，避免额外依赖）
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.PI_JITI_PATH,
  "/Users/young/.nvm/versions/node/v24.14.1/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs",
].filter(Boolean);
const jitiPath = candidates.find((p) => existsSync(p));
if (!jitiPath) {
  console.error("jiti not found; set PI_JITI_PATH to .../jiti/lib/jiti.mjs");
  process.exit(2);
}
process.env.PI_JITI_PATH = jitiPath;

const files = ["limiter-window.test.mjs", "limiter-sliding.test.mjs", "limiter-cooldown.test.mjs", "hooks.test.mjs", "budget.test.mjs", "scope-shared.test.mjs"];
let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, [join(here, file)], { stdio: "inherit", env: process.env });
  if (result.status !== 0) failed++;
}
console.log(failed ? `\n${failed} test file(s) failed` : "\nall test files passed");
process.exit(failed ? 1 : 0);
