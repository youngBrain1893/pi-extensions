// 用假 pi API 驱动 index.ts：注册、/custom-provider-add 全流程（agent 写配置 → 自动热重载）
const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 拦截 setTimeout，测试里手动 flush，避免等待计时器拖着进程
const timers = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms) => {
  timers.push(fn);
  return 0;
};
const flushTimers = () => {
  while (timers.length) timers.shift()();
};

const jiti = createJiti(import.meta.url, { interopDefault: true });
const ext = jiti(new URL("../", import.meta.url).pathname + "index.ts");

let fails = 0;
const ok = (name, cond, extra = "") => {
  if (cond) console.log("ok  ", name);
  else {
    fails++;
    console.log("FAIL", name, extra);
  }
};

const dir = mkdtempSync(join(tmpdir(), "cp-idx-"));
const cfgPath = join(dir, "custom-provider.json");
writeFileSync(
  cfgPath,
  JSON.stringify({
    providers: [
      { id: "relay-x", baseUrl: "https://relay.example.com/v1", api: "openai-completions", models: [{ id: "gpt-4o" }] },
    ],
  }),
);
const throttlePath = join(dir, "provider-throttle.json");
process.env.PI_CUSTOM_PROVIDER_CONFIG = cfgPath;
process.chdir(dir);

// --- 假 pi API --------------------------------------------------------------
const handlers = {};
const commands = {};
const registered = []; // provider 注册调用
const unregistered = [];
const userMessages = [];
const notifications = [];
let availableCommands = ["custom-provider-add", "provider-throttle-reload"];
const pi = {
  on: (name, fn) => {
    (handlers[name] ||= []).push(fn);
    return () => {
      const i = (handlers[name] ?? []).indexOf(fn);
      if (i >= 0) handlers[name].splice(i, 1);
    };
  },
  registerCommand: (name, def) => {
    commands[name] = def;
  },
  registerProvider: (id, cfg) => registered.push([id, cfg]),
  unregisterProvider: (id) => unregistered.push(id),
  sendUserMessage: (content, options) => userMessages.push([content, options]),
  getCommands: () => availableCommands.map((name) => ({ name })),
};
const ctx = {
  cwd: dir,
  isIdle: () => true,
  ui: { notify: (m, lvl) => notifications.push([lvl, m]) },
};

await ext.default(pi);

// --- 启动注册 ---------------------------------------------------------------
ok(
  "startup registers provider",
  registered.length === 1 && registered[0][0] === "relay-x",
  JSON.stringify(registered),
);
ok(
  "model defaults filled",
  registered[0]?.[1]?.models?.[0]?.contextWindow === 128000 &&
    registered[0]?.[1]?.models?.[0]?.maxTokens === 4096,
  JSON.stringify(registered[0]?.[1]?.models?.[0]),
);
ok("add command registered", Boolean(commands["custom-provider-add"]));
ok(
  "all commands registered",
  ["custom-provider", "custom-provider-reload", "custom-provider-test", "custom-provider-sync", "custom-provider-add"].every(
    (c) => commands[c],
  ),
  Object.keys(commands).join(","),
);

// --- /custom-provider-add 空参数给用法 -------------------------------------
registered.length = 0;
await commands["custom-provider-add"].handler("", ctx);
ok(
  "empty args → usage, no agent turn",
  userMessages.length === 0 && notifications.some(([, m]) => String(m).includes("/custom-provider-add")),
);

// index.ts 里是 void settle()，拿不到 promise；调用后用宏任务把后续 flush 完
const settleNow = async () => {
  const fn = (handlers.agent_settled ?? [])[0];
  if (!fn) return;
  await fn({}, ctx);
  await new Promise((r) => realSetTimeout(r, 0));
};

// --- /custom-provider-add 完整流程 ------------------------------------------
const requirement = "给 relay-x 加模型 gemini-3.8-flash-high，每分钟限 3 次";
await commands["custom-provider-add"].handler(requirement, ctx);
ok("agent turn triggered", userMessages.length === 1 && !userMessages[0][1], JSON.stringify(userMessages));
const prompt = userMessages[0][0];
ok("prompt carries requirement", prompt.includes(requirement));
ok("prompt carries target file", prompt.includes(cfgPath));
ok("prompt mentions model-level throttle", prompt.includes("<providerId>/<modelId>"));
ok("agent_settled handler registered", (handlers.agent_settled ?? []).length === 1);

// agent 还没动文件 → 触发的 settle 不该重载（只排定时器）
registered.length = 0;
await settleNow();
ok("no reload before the agent writes", registered.length === 0, JSON.stringify(registered.map((r) => r[0])));
ok("retry timer armed", timers.length === 1);

// 模拟 agent 写完配置（新模型 + 新 rpm），并新建了 provider-throttle.json
await new Promise((r) => realSetTimeout(r, 15));
writeFileSync(
  cfgPath,
  JSON.stringify({
    providers: [
      {
        id: "relay-x",
        baseUrl: "https://relay.example.com/v1",
        api: "openai-completions",
        rpm: 8,
        models: [{ id: "gpt-4o" }, { id: "gemini-3.8-flash-high" }],
      },
    ],
  }),
);
writeFileSync(throttlePath, JSON.stringify({ models: { "relay-x/gemini-3.8-flash-high": { rpm: 3 } } }));

userMessages.length = 0;
registered.length = 0;
await settleNow();
ok("hot reload re-registers provider", registered.length === 1 && registered[0][0] === "relay-x", JSON.stringify(registered));
ok(
  "new model registered",
  registered[0]?.[1]?.models?.some((m) => m.id === "gemini-3.8-flash-high"),
  JSON.stringify(registered[0]?.[1]?.models),
);
ok("throttle reload delegated", userMessages.some(([c, o]) => c === "/provider-throttle-reload" && o?.expandPromptTemplates === true), JSON.stringify(userMessages));
ok("settle handler unsubscribed", (handlers.agent_settled ?? []).length === 0);
ok("user notified about reload", notifications.some(([, m]) => String(m).includes("已自动重载")));

// --- throttle 扩展不存在时不发命令 -----------------------------------------
const cfg2 = join(dir, "second.json");
writeFileSync(cfg2, JSON.stringify({ providers: [{ id: "p2", baseUrl: "https://p2.example.com", models: [] }] }));
process.env.PI_CUSTOM_PROVIDER_CONFIG = cfg2;
userMessages.length = 0;
registered.length = 0;
availableCommands = ["custom-provider-add"];
await commands["custom-provider-add"].handler("随便加点什么", ctx);
await new Promise((r) => realSetTimeout(r, 15));
writeFileSync(cfg2, JSON.stringify({ providers: [{ id: "p2", baseUrl: "https://p2.example.com", models: [{ id: "m1" }] }] }));
writeFileSync(join(dir, "provider-throttle.json"), JSON.stringify({ models: {} }));
await settleNow();
ok("reload still happens", registered.some(([id]) => id === "p2"));
ok(
  "no throttle command → nothing sent",
  userMessages.every(([c]) => c !== "/provider-throttle-reload"),
  JSON.stringify(userMessages),
);

// --- 配置文件找不到时 error 提示 --------------------------------------------
// loadConfig 有全局兜底：需要同时换 HOME 和 cwd 才可能“找不到”
const realHome = process.env.HOME;
const realCwd = process.cwd();
process.env.HOME = mkdtempSync(join(tmpdir(), "cp-home-"));
delete process.env.PI_CUSTOM_PROVIDER_CONFIG;
process.chdir(mkdtempSync(join(tmpdir(), "cp-empty-")));
await commands["custom-provider-reload"].handler("", ctx);
ok("missing config → error notify", notifications.some(([lvl, m]) => lvl === "error" && String(m).includes("config file not found")), JSON.stringify(notifications.slice(-2)));
process.env.HOME = realHome;
process.chdir(realCwd);

// --- 未写文件时放弃，不无限重试 --------------------------------------------
process.env.PI_CUSTOM_PROVIDER_CONFIG = cfg2;
userMessages.length = 0;
await commands["custom-provider-add"].handler("只问不改", ctx);
userMessages.length = 0;
for (let i = 0; i < 10; i++) {
  await settleNow();
  flushTimers();
}
ok("gives up after retries", (handlers.agent_settled ?? []).length === 0);
ok("no reload when nothing changed", userMessages.length === 0, JSON.stringify(userMessages));

// --- ctx 失效时安静降级（真实事故：stale ctx 让 pi -p 进程崩掉）---------------
{
  const ui = ctx.ui;
  ctx.ui = {
    ...ui,
    notify: () => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    },
  };
  const cfg3 = join(dir, "third.json");
  writeFileSync(cfg3, JSON.stringify({ providers: [{ id: "p3", baseUrl: "https://p3.example.com", models: [] }] }));
  process.env.PI_CUSTOM_PROVIDER_CONFIG = cfg3;
  userMessages.length = 0;
  registered.length = 0;
  let threw = null;
  try {
    await commands["custom-provider-add"].handler("随便加点什么", ctx);
    await new Promise((r) => realSetTimeout(r, 15));
    writeFileSync(cfg3, JSON.stringify({ providers: [{ id: "p3", baseUrl: "https://p3.example.com", models: [{ id: "m9" }] }] }));
    await settleNow();
  } catch (err) {
    threw = err;
  }
  ok("stale ctx: add handler does not throw", threw === null, String(threw));
  ok("stale ctx: reload still happened", registered.some(([id]) => id === "p3"), JSON.stringify(registered.map((r) => r[0])));
  ctx.ui = ui;
}

globalThis.setTimeout = realSetTimeout;
console.log(fails ? `\n${fails} check(s) failed` : "\nindex.ts checks passed");
process.exit(fails ? 1 : 0);