// 用假 pi API 驱动 index.ts，验证 hook 注册 + 限流/冷却主流程
const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pt-"));
const cfgPath = join(dir, "provider-throttle.json");
writeFileSync(cfgPath, JSON.stringify({
  providers: { "relay-x": { rpm: 2, windowMs: 60000, maxWaitMs: 60000 } },
  models: { "relay-x/slow": { rpm: 0 } },
  fallbackCooldownMs: 2000,
}));
process.env.PI_PROVIDER_THROTTLE_CONFIG = cfgPath;
process.env.PI_PROVIDER_THROTTLE_STATE = join(dir, "state.json");
process.chdir(dir);

const jiti = createJiti(import.meta.url, { interopDefault: true });
const ext = jiti(new URL("../", import.meta.url).pathname + "index.ts");

const handlers = {};
const commands = {};
const statuses = [];
const notifications = [];
const LOGS = [];
const _log = console.log;
console.log = (m) => { LOGS.push(String(m)); };
const pi = {
  on: (name, fn) => { (handlers[name] ||= []).push(fn); return () => {}; },
  registerCommand: (name, def) => { commands[name] = def; },
};
let model = { provider: "relay-x", id: "fast" };
const ctx = {
  get model() { return model; },
  signal: undefined,
  ui: {
    setStatus: (k, v) => statuses.push([k, v]),
    notify: (m, lvl) => notifications.push([lvl, m]),
  },
};
ext.default(pi);

const call = async (name, event) => {
  for (const fn of handlers[name] ?? []) await fn(event, ctx);
};
let fails = 0;
const ok = (n, cond, extra = "") => { if (cond) _log("ok  ", n); else { fails++; _log("FAIL", n, extra); } };

ok("hooks registered", ["before_provider_request","after_provider_response","before_agent_start","message_end","session_start","model_select"].every(h => handlers[h]), Object.keys(handlers).join(","));
ok("commands registered", ["provider-throttle","provider-throttle-reload","provider-throttle-clear"].every(c => commands[c]), Object.keys(commands).join(","));

// rpm=2：前两次立即通过
let t0 = Date.now();
await call("before_provider_request", { type: "before_provider_request", payload: {} });
await call("before_provider_request", { type: "before_provider_request", payload: {} });
ok("two requests fast", Date.now() - t0 < 100);

// footer 常态就应显示当前模型的 RPM 用量（已用/上限）
const rpmSeen = () => statuses.map(([, v]) => String(v)).filter((v) => /\d+\/2 rpm/.test(v));
ok("footer shows rpm usage", rpmSeen().length > 0, JSON.stringify(statuses.slice(-3)));

// 第三次必须等待（这里把 maxWait 记为 60s，所以会真的等）——用 abort 提前结束
const ac = new AbortController();
ctx.signal = ac.signal;
const waiting = call("before_provider_request", { type: "before_provider_request", payload: {} });
await new Promise(r => setTimeout(r, 250));
ok("third request is throttled", LOGS.some((m) => m.includes("throttled")), JSON.stringify(notifications));
ok("footer shows limit wait", statuses.some(([k, v]) => k === "provider-throttle" && String(v).includes("⏳ wait")), JSON.stringify(statuses.slice(-3)));
ok("footer keeps rpm rating while throttled", statuses.some(([k, v]) => k === "provider-throttle" && String(v).includes("rpm")), JSON.stringify(statuses.slice(-3)));
ac.abort();
await waiting;
// 第三请求被 abort 后（未发送），窗口仍是满的 → footer 应显示 full 倒计时
ok("footer shows full countdown", statuses.some(([k, v]) => k === "provider-throttle" && /⏳ full/.test(String(v))), JSON.stringify(statuses.slice(-4)));
ctx.signal = undefined;

// 不受限的 model（rpm 0）不应被等待，footer 也不应显示 rpm 用量
model = { provider: "relay-x", id: "slow" };
t0 = Date.now();
statuses.length = 0;
await call("before_provider_request", { type: "before_provider_request", payload: {} });
ok("rpm:0 model not throttled", Date.now() - t0 < 100);
ok("rpm:0 model has no rpm badge", !statuses.some(([, v]) => String(v).includes("rpm")), JSON.stringify(statuses));

// 429 触发冷却，计入 fallbackCooldownMs=2000
model = { provider: "relay-x", id: "fast" };
await call("after_provider_response", { type: "after_provider_response", status: 429, headers: {} });
ok("429 set cooldown", LOGS.some((m) => m.includes("cooling down 2s")), JSON.stringify(notifications.slice(-1)));

// Retry-After 优先
await call("after_provider_response", { type: "after_provider_response", status: 429, headers: { "retry-after": "5" } });
ok("retry-after honoured", LOGS.some((m) => m.includes("cooling down 5s")), JSON.stringify(notifications.slice(-1)));

// 成功响应清除冷却
await call("after_provider_response", { type: "after_provider_response", status: 200, headers: {} });
const statusCmd = commands["provider-throttle-reload"];
await statusCmd.handler("", ctx);

// 命令
await commands["provider-throttle"].handler("", ctx);
ok("status command lists limiters", notifications.at(-1)[1].includes("relay-x: 2/1m"), notifications.at(-1)[1]);
await commands["provider-throttle-clear"].handler("", ctx);
ok("clear cooldowns", notifications.at(-1)[1].includes("cleared"));

// message_end 兜底识别
await call("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" } });
await commands["provider-throttle"].handler("", ctx);
ok("message_end fallback cooldown", /cooling/.test(notifications.at(-1)[1]), notifications.at(-1)[1]);

// ---------------------------------------------------------------------------
// 回归：session 被替换 / /reload 后，footer 定时器还在跑 → setStatus 抛 stale 错
// （真实事故：pi -p 命令起 turn 后进程被这个定时器带崩）
// ---------------------------------------------------------------------------
{
  let stale = false;
  const ui = ctx.ui;
  ctx.ui = {
    ...ui,
    setStatus: (k, v) => {
      if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
      statuses.push([k, v]);
    },
  };
  model = { provider: "relay-x", id: "fast" };
  statuses.length = 0;
  await call("before_provider_request", { type: "before_provider_request", payload: {} });
  ok("stale: footer armed before going stale", statuses.length > 0, JSON.stringify(statuses.slice(-2)));

  stale = true;
  const callsBefore = statuses.length;
  // 等 footer 自己的 1s 定时器自然触发：以前这里会抛出未捕获异常把进程带崩
  await new Promise((r) => setTimeout(r, 1200));
  ok("stale: timer tick did not crash", true);
  ok("stale: no further writes after failure", statuses.length === callsBefore, JSON.stringify(statuses.slice(-2)));

  // ctx 恢复后应能重新显示（stopStatus 只是丢掉旧 ctx，不是永久禁用）。
  // 用 429 冷却造一个「一定有东西可显示」的状态，避免依赖窗口占用数。
  stale = false;
  statuses.length = 0;
  await call("after_provider_response", { type: "after_provider_response", status: 429, headers: { "retry-after": "5" } });
  ok("stale: recovers with a live ctx", statuses.some(([k, v]) => k === "provider-throttle" && /cool/.test(String(v))), JSON.stringify(statuses.slice(-2)));
  ctx.ui = ui;
}

const clog = _log;
clog(fails ? `\n${fails} FAILURES` : "\nALL PASS (incl. stale-ctx regression)");
process.exit(fails ? 1 : 0);
