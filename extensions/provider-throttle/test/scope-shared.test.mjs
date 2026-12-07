// 验证两件事：
//   1) provider 级规则是「同 provider 所有模型共享一份配额」，不是每模型一份
//   2) 计数跨进程持久化：另一个「进程」（另一份 jiti 加载实例）能读到已用量
const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
import { writeFileSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pt-scope-"));
const cfgPath = join(dir, "provider-throttle.json");
const statePath = join(dir, "state.json");
writeFileSync(cfgPath, JSON.stringify({
  providers: { "relay-x": { rpm: 2, windowMs: 60000, maxWaitMs: 1200 } },
  models: { "relay-x/special": { rpm: 1, windowMs: 60000, maxWaitMs: 1200 } },
}));
process.env.PI_PROVIDER_THROTTLE_CONFIG = cfgPath;
process.env.PI_PROVIDER_THROTTLE_STATE = statePath;
process.chdir(dir);

const extPath = new URL("../", import.meta.url).pathname + "index.ts";
/** 每次用一个全新的 jiti 实例 = 模拟「另一个 pi 进程」，模块状态不共享 */
const newProc = () => createJiti(import.meta.url, { interopDefault: true, moduleCache: false })(extPath);
const ext = newProc();

/** 造一个假 pi，返回 { handlers, ctx, setModel } */
function makePi(initialModel) {
  const handlers = {};
  const statuses = [];
  let model = initialModel;
  const pi = { on: (n, f) => (handlers[n] ||= []).push(f), registerCommand: () => {} };
  const ctx = {
    get model() { return model; },
    signal: undefined,
    ui: { setStatus: (k, v) => statuses.push([k, v]), notify: () => {} },
  };
  const call = async (n, e = {}) => { for (const f of handlers[n] ?? []) await f(e, ctx); };
  return { pi, handlers, statuses, call, setModel: (m) => { model = m; } };
}

let fails = 0;
const ok = (n, c, x = "") => { if (c) console.log("ok  ", n); else { fails++; console.log("FAIL", n, x); } };

// ---- 1) provider 级共享配额 ----
const A = makePi({ provider: "relay-x", id: "model-a" });
ext.default(A.pi);
A.setModel({ provider: "relay-x", id: "model-a" });
await A.call("session_start");
await A.call("before_provider_request");
await A.call("before_provider_request");
ok("model-a used its 2 slots", true);

// 换到同一 provider 的另一个模型：provider 级窗口应该已经满了
A.setModel({ provider: "relay-x", id: "model-b" });
const t0 = Date.now();
await A.call("before_provider_request");
const waited = Date.now() - t0;
// maxWaitMs=1200 → 真的进入等待循环；若配额独立则立即通过（~0ms）
ok("model-b shares provider quota (had to wait)", waited >= 900, `waited=${waited}ms`);

// models 规则仍然是独立配额
A.setModel({ provider: "relay-x", id: "special" });
const t1 = Date.now();
await A.call("before_provider_request");
ok("models rule keeps its own quota", Date.now() - t1 < 100, `waited=${Date.now() - t1}ms`);

// ---- 2) 跨进程（跨加载实例）共享计数 ----
ok("state file written", existsSync(statePath), statePath);
const disk = JSON.parse(readFileSync(statePath, "utf8"));
ok("state file has provider-level label", Boolean(disk.quotas["relay-x"]), JSON.stringify(Object.keys(disk.quotas)));
ok("state file has model-level label", Boolean(disk.quotas["relay-x/special"]), JSON.stringify(Object.keys(disk.quotas)));

// 新「进程」：重新加载模块 = 全新内存状态，应从文件恢复到已用量
const freshExt = newProc();
const B = makePi({ provider: "relay-x", id: "model-a" });
freshExt.default(B.pi);
await B.call("session_start");
const t2 = Date.now();
await B.call("before_provider_request");
const waited2 = Date.now() - t2;
ok("new process inherits used slots", waited2 >= 900, `waited=${waited2}ms`);

// 关掉共享后应完全独立
writeFileSync(cfgPath, JSON.stringify({
  shared: false,
  providers: { "relay-x": { rpm: 2, windowMs: 60000, maxWaitMs: 1200 } },
}));
const C = makePi({ provider: "relay-x", id: "model-a" });
const freshExt2 = newProc();
freshExt2.default(C.pi);
await C.call("session_start");
const t3 = Date.now();
await C.call("before_provider_request");
ok("shared:false ignores disk state", Date.now() - t3 < 100, `waited=${Date.now() - t3}ms`);

console.log(fails ? `\n${fails} FAILURES` : "\nALL PASS");
process.exit(fails ? 1 : 0);
