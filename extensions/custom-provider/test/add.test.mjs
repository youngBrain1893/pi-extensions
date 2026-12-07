// add.ts 纯逻辑：路径解析、脱敏、提示词组装、mtime 快照
const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const add = jiti(new URL("../", import.meta.url).pathname + "add.ts");

let fails = 0;
const ok = (name, cond, extra = "") => {
  if (cond) console.log("ok  ", name);
  else {
    fails++;
    console.log("FAIL", name, extra);
  }
};

// --- 路径解析：env > cwd > 全局 -------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "cp-add-"));
  const cwdFile = join(dir, "custom-provider.json");
  writeFileSync(cwdFile, "{}");
  const p = add.resolveConfigPaths({}, dir, "/home/u");
  ok("cwd config found", p.customPath === cwdFile, JSON.stringify(p));
  ok("no throttle file → create under cwd", p.throttlePath === null && p.throttleCreate === join(dir, "provider-throttle.json"));
  const envFile = join(dir, "pinned.json");
  writeFileSync(envFile, "{}");
  const e = add.resolveConfigPaths({ PI_CUSTOM_PROVIDER_CONFIG: envFile }, "/nowhere", "/home/u");
  ok("env pin wins", e.customPath === envFile, JSON.stringify(e));
  ok("pinned create path is the pin itself", e.customCreate === envFile, JSON.stringify(e));
  const e2 = add.resolveConfigPaths({ PI_CUSTOM_PROVIDER_CONFIG: join(dir, "nope.json") }, "/nowhere", "/home/u");
  ok("missing pinned file → create at pin", e2.customPath === null && e2.customCreate === join(dir, "nope.json"), JSON.stringify(e2));
  const g = add.resolveConfigPaths({}, "/nowhere", "/home/u");
  ok("nothing found → create under cwd", g.customPath === null && g.customCreate === join("/nowhere", "custom-provider.json"));
}

// --- 脱敏：引用保留，明文打码 ---------------------------------------------
{
  const cfg = {
    providers: [
      {
        id: "a",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "$RELAY_KEY", // 环境变量引用：保留（不是秘密）
        headers: { "X-Custom": "abc", "x-api-key": "sk-live-abcdef123456" },
        models: [{ id: "gpt-4o" }],
      },
      { id: "b", baseUrl: "https://b", apiKey: "nvapi-AAAAAAAAAAAAAAAAAAAA" },
      { id: "c", baseUrl: "https://c", apiKey: "!op read key" },
    ],
  };
  const r = add.redactConfig(cfg);
  ok("$ENV reference kept", r.providers[0].apiKey === "$RELAY_KEY", r.providers[0].apiKey);
  ok("!command reference kept", r.providers[2].apiKey === "!op read key", r.providers[2].apiKey);
  ok("literal header secret redacted", r.providers[0].headers["x-api-key"] === "<redacted>", JSON.stringify(r.providers[0].headers));
  ok("non-secret header kept", r.providers[0].headers["X-Custom"] === "abc");
  ok("nvapi literal redacted", r.providers[1].apiKey === "<redacted>", r.providers[1].apiKey);
  ok("model ids untouched", r.providers[0].models[0].id === "gpt-4o");
  ok("original object not mutated", cfg.providers[1].apiKey === "nvapi-AAAAAAAAAAAAAAAAAAAA");
}

// --- 提示词：需求、路径、schema、限流放置规则都在 ---------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "cp-prompt-"));
  const cfgPath = join(dir, "custom-provider.json");
  writeFileSync(cfgPath, JSON.stringify({ providers: [{ id: "relay-x", baseUrl: "https://relay.example.com", rpm: 8, models: [] }] }));
  const p = add.resolveConfigPaths({}, dir, "/home/u");
  const parsed = add.readJsonFile(cfgPath);
  ok("readJsonFile parses", "value" in parsed);
  const config = parsed.value;
  const broken = add.readJsonFile(join(dir, "missing.json"));
  ok("readJsonFile reports error", "error" in broken, JSON.stringify(broken));
  const prompt = add.buildAddPrompt({
    requirement: "给 relay-x 加模型 gemini-3.8-flash 每分钟限 3 次",
    paths: p,
    config,
    configError: null,
    throttleConfig: null,
  });
  ok("prompt carries requirement", prompt.includes("gemini-3.8-flash"), prompt.slice(0, 200));
  ok("prompt names target file", prompt.includes(cfgPath));
  ok("prompt lists existing provider", prompt.includes("relay-x"));
  ok("prompt mentions model-level throttle target", prompt.includes("provider-throttle.json") && prompt.includes("<providerId>/<modelId>"));
  ok("prompt mentions provider-level rpm field", prompt.includes('"rpm"'));
  ok("prompt forbids touching other providers", prompt.includes("绝不动其它 provider/model"));
  ok("prompt forbids printing keys", prompt.includes("不要输出任何 API key"));
  ok("prompt says no slash commands", prompt.includes("不要调用任何命令"));
  ok("prompt forbids shadowing global config", prompt.includes("完全遮盖") && prompt.includes("绝不要新建"));

  // 只有全局兜底存在时：提示词要把「编辑生效文件」说清楚，且目标就是该文件
  const prompt2 = add.buildAddPrompt({
    requirement: "加一个中转站 https://relay2.example.com/v1",
    paths: {
      customPath: "/home/u/.pi/agent/custom-provider.json",
      customCreate: "/nowhere/custom-provider.json",
      throttlePath: null,
      throttleCreate: "/nowhere/provider-throttle.json",
    },
    config: { providers: [] },
    configError: null,
    throttleConfig: null,
  });
  ok("fallback prompt names the effective file", prompt2.includes("/home/u/.pi/agent/custom-provider.json"), prompt2.slice(0, 300));
  ok("effective file exists → no create path offered", !prompt2.includes("/nowhere/custom-provider.json"), prompt2.slice(0, 400));
  ok("usage mentions rpm examples", add.ADD_USAGE.includes("限流"));
}

// --- mtime 快照 ------------------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "cp-stamp-"));
  const f = join(dir, "custom-provider.json");
  ok("missing file → null stamp", add.stampOf(f) === null);
  writeFileSync(f, "{}");
  const s1 = add.stampOf(f);
  ok("existing file → stamp", s1 && s1.path === f);
  await new Promise((r) => setTimeout(r, 15));
  writeFileSync(f, '{"x":1}');
  const s2 = add.stampOf(f);
  ok("rewrite is newer", add.stampIsNewer(s2, s1), `${s1?.mtimeMs} -> ${s2?.mtimeMs}`);
  ok("same stamp is not newer", !add.stampIsNewer(s1, s1));
  ok("created file is newer than null", add.stampIsNewer(s2, null));
  ok("null current is never newer", !add.stampIsNewer(null, s1));
}

console.log(fails ? `\n${fails} check(s) failed` : "\nadd.ts checks passed");
process.exit(fails ? 1 : 0);