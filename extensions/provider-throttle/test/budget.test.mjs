// 验证：预算不会因 pi 的自动重试（agent_start / turn_start）而重置
const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pt-budget-"));
writeFileSync(join(dir, "provider-throttle.json"), JSON.stringify({
  providers: { mock: { rpm: 1, windowMs: 60000, maxWaitMs: 1500 } },
}));
process.env.PI_PROVIDER_THROTTLE_CONFIG = join(dir, "provider-throttle.json");
process.env.PI_PROVIDER_THROTTLE_STATE = join(dir, "state.json");
process.chdir(dir);

const jiti = createJiti(import.meta.url, { interopDefault: true });
const ext = jiti(new URL("../", import.meta.url).pathname + "index.ts");

const handlers = {};
ext.default({ on: (n, f) => (handlers[n] ||= []).push(f), registerCommand: () => {} });
let model = { provider: "mock", id: "chat" };
const ctx = { get model() { return model; }, signal: undefined, ui: { setStatus: () => {}, notify: () => {} } };
const call = async (n, e) => { for (const f of handlers[n] ?? []) await f(e, ctx); };

let fails = 0;
const ok = (n, c, x = "") => { if (c) console.log("ok  ", n); else { fails++; console.log("FAIL", n, x); } };

await call("input", {});                        // 用户输入：开启预算
const t0 = Date.now();
await call("before_provider_request", {});      // 第 1 次：立即通过（窗口未满）
ok("first request immediate", Date.now() - t0 < 200);

// 第 2 次必须撞上 rpm=1 的窗口；预算 1500ms → 等满预算后放行，而不是等 60s
const ms = () => Number(process.hrtime.bigint() / 1000000n);
const t1 = ms();
await call("before_provider_request", {});
const spent = ms() - t1;
ok("respects maxWaitMs budget", spent >= 900 && spent < 4000, `spent=${spent}ms`);

// 模拟 pi 自动重试：agent_start / turn_start 不得重置预算
await call("agent_start", {});
await call("turn_start", {});
const t2 = ms();
await call("before_provider_request", {});
const spent2 = ms() - t2;
ok("retry does not get a fresh budget", spent2 < 50, `spent=${spent2}ms`);

// 新的用户输入才重置预算：预算耗尽后请求是「立即放行」（0 等待），
// 重置后应重新进入等待循环（即使最后仍因预算到顶而放行，过程会有 sleep）。
await call("input", {});
const before3 = Number(process.hrtime.bigint() / 1000000n);
await call("before_provider_request", {});
const spent3 = Number(process.hrtime.bigint() / 1000000n) - before3;
ok("new user input restarts budget", spent3 >= 900, `spent=${spent3}ms`);

console.log(fails ? `\n${fails} FAILURES` : "\nALL PASS");
process.exit(fails ? 1 : 0);
