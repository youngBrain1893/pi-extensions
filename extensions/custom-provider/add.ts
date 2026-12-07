/**
 * add.ts — /custom-provider-add 的纯逻辑（不依赖 pi，可单测）
 *
 * 设计取舍：配置写入完全交给 agent 完成，本模块只做三件事——
 *   1. 定位要读/要写的两个配置文件路径（与两个扩展各自的查找顺序一致）；
 *   2. 把当前配置「脱敏」后 + schema 速查表 + 写入规则，组装成一段自包含的提示词；
 *   3. 提供文件 mtime 快照，供调用方判断 agent 是否真的改了配置。
 *
 * 好处：常见需求（加个中转站 / 加个模型 / 给模型限流）不用手写 JSON，
 * 也不用手动翻文档；复杂需求同样由 agent 按同一套规则处理。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RootConfig } from "./types.ts";

// ---------------------------------------------------------------------------
// 路径解析

// ---------------------------------------------------------------------------

export interface ConfigPaths {
  /** 已存在的 custom-provider.json（没有则 null） */
  customPath: string | null;
  /** custom-provider.json 不存在时应该在哪里创建 */
  customCreate: string;
  /** 已存在的 provider-throttle.json（没有则 null） */
  throttlePath: string | null;
  /** provider-throttle.json 不存在时应该在哪里创建 */
  throttleCreate: string;
}

export function resolveConfigPaths(
  env: Record<string, string | undefined>,
  cwd: string,
  home: string,
): ConfigPaths {
  const customCandidates = [
    env.PI_CUSTOM_PROVIDER_CONFIG?.trim(),
    join(cwd, "custom-provider.json"),
    join(home, ".pi", "agent", "custom-provider.json"),
  ].filter((p): p is string => Boolean(p));
  const throttleCandidates = [
    env.PI_PROVIDER_THROTTLE_CONFIG?.trim(),
    join(cwd, "provider-throttle.json"),
    join(home, ".pi", "agent", "provider-throttle.json"),
  ].filter((p): p is string => Boolean(p));
  return {
    customPath: customCandidates.find((p) => existsSync(p)) ?? null,
    customCreate: customCandidates[0] ?? join(cwd, "custom-provider.json"),
    throttlePath: throttleCandidates.find((p) => existsSync(p)) ?? null,
    throttleCreate: throttleCandidates[0] ?? join(cwd, "provider-throttle.json"),
  };
}

// ---------------------------------------------------------------------------
// 脱敏（提示词会进入对话记录，绝不能带出真实 key）
// ---------------------------------------------------------------------------

const SECRET_KEYS = new Set([
  "apikey",
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "token",
  "secret",
  "cookie",
  "password",
]);

/** 一眼就能认出来的常见 token 形式（即使键名不在 SECRET_KEYS 里也拦一道） */
const SECRET_VALUE_RE =
  /^(?:sk|sk-|nvapi-|AIza|AQ\.|ya29\.|ghp_|gho_|github_pat_|glpat-|xox[abprs]-|pk-|rk-)[A-Za-z0-9._-]{8,}$/;

/** $ENV / ${ENV} / !command 是引用不是明文，保留；其余一律 <redacted> */
function redactValue(key: string, value: string): string {
  const isReference = value.startsWith("$") || value.startsWith("!");
  if (!isReference && SECRET_VALUE_RE.test(value)) return "<redacted>";
  if (!isReference && SECRET_KEYS.has(key.toLowerCase())) return "<redacted>";
  return value;
}

function redactWalk(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => redactWalk(v, key));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactWalk(v, k);
    }
    return out;
  }
  if (typeof value === "string") return redactValue(key, value);
  return value;
}

/** 深拷贝配置并把敏感字段替换为 <redacted> */
export function redactConfig<T>(config: T): T {
  return redactWalk(config) as T;
}

// ---------------------------------------------------------------------------
// 当前状态摘要（给 agent 看的「事实」）
// ---------------------------------------------------------------------------

export function describeProvider(p: {
  id?: string;
  api?: string;
  baseUrl?: string;
  models?: unknown[];
  rpm?: number;
  windowMs?: number;
  maxWaitMs?: number;
}): string {
  const models = p.models?.length ?? 0;
  const api = p.api ?? "openai-completions";
  let host = p.baseUrl ?? "(missing baseUrl)";
  try {
    host = new URL(p.baseUrl ?? "").host || host;
  } catch {
    /* 保留原样 */
  }
  const limit =
    typeof p.rpm === "number"
      ? `, rpm=${p.rpm}/${Math.round((p.windowMs ?? 60000) / 1000)}s` +
        (p.maxWaitMs ? ` maxWait=${Math.round(p.maxWaitMs / 1000)}s` : "")
      : "";
  return `- ${p.id ?? "(no id)"} | api=${api} | ${host} | ${models} model(s)${limit}`;
}

export function describeConfig(config: RootConfig | null): string {
  if (!config) return "(none)";
  if (!config.providers?.length) return "(no providers configured)";
  return config.providers.map((p) => describeProvider(p)).join("\n");
}

/** 读取并解析 JSON；失败返回 null（调用方决定怎么提示） */
export function readJsonFile(path: string): { value: Record<string, unknown> } | { error: string } {
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// mtime 快照（判断 agent 是否真的动了配置）
// ---------------------------------------------------------------------------

export interface FileStamp {
  path: string;
  mtimeMs: number;
}

export function stampOf(path: string | null): FileStamp | null {
  if (!path) return null;
  try {
    return { path, mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

/** a 是否比 b 新（b 为 null 时表示「之前不存在」，新建文件算变化） */
export function stampIsNewer(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a) return false;
  if (!b) return true;
  return a.mtimeMs > b.mtimeMs;
}

// ---------------------------------------------------------------------------
// 提示词组装
// ---------------------------------------------------------------------------

export interface AddPromptInput {
  requirement: string;
  paths: ConfigPaths;
  config: RootConfig | null;
  configError: string | null;
  throttleConfig: Record<string, unknown> | null;
}

export const ADD_USAGE = `用法: /custom-provider-add <需求>

用自然语言描述要加/改什么，剩下的配置由 agent 完成。示例:
  /custom-provider-add 加一个中转站 https://relay.example.com/v1，OpenAI 兼容，限流 8 次/分
  /custom-provider-add 给 relay-x 加模型 gemini-3.8-flash，每分钟限 3 次
  /custom-provider-add 把 my-relay 的 rpm 改成 12`;

/** schema 速查表：写进提示词，省得 agent 去翻 README */
const SCHEMA_CHEATSHEET = `schema 速查:
- provider 必填: id(全局唯一) / baseUrl；可选 name/apiKey/api/headers/models/fetchModels/rpm/windowMs/maxWaitMs/defaultContextWindow/defaultMaxTokens
- api 常用值: openai-completions(默认) / anthropic-messages / openai-responses / mistral-conversations / google-generative-ai
- apiKey 用引用形式 "$ENV_VAR"(或 "!command")，不要写真 key；用户没给 key 就用 "$<PROVIDER_ID>_API_KEY" 占位
- fetchModels: true 表示中转站支持 GET {baseUrl}/models 自动发现模型（此时 models 可省略）
- model 必填: id；其余可选(name/reasoning/input/cost/contextWindow/maxTokens)，缺省 contextWindow=128000 maxTokens=4096 cost=0 reasoning=false input=["text"]
- 模型条目不要加 fetched 标记（那是 sync 用的内部字段）`;

const WRITE_RULES = `写入规则(必须遵守):
1. 只按需求增/改，绝不动其它 provider/model 条目，不重排 providers 数组。
2. 写严格 JSON、2 空格缩进；保留文件里已有的 "//" 注释键。
3. 已存在 provider 的 apiKey/headers 即使显示为 <redacted> 也保持原值不动（做局部 edit，不要整文件重写覆盖）。
4. 限流归属:
   - 只说 provider 级(如 "限流 8 次/分") → 写该 provider 条目上的 "rpm"(可选 windowMs/maxWaitMs)
   - 指定某个模型单独限额 → 必须写 provider-throttle.json 的 "models" 表，key 为 "<providerId>/<modelId>"，值 { "rpm": N, "windowMs"?, "maxWaitMs"? }
   - provider 已有 rpm 且需求要改 → 覆盖
5. 目标文件（重要，两个配置文件都适用）:
   - 上面列出的「已存在」路径就是当前生效的配置，直接编辑它；
   - 只有列出的路径是「不存在」时才按创建路径新建，顶层结构 { "providers": [ ... ] }；
   - 绝不要新建一个只含个别 provider 的项目级 custom-provider.json / provider-throttle.json：
     查找顺序是「第一个找到的生效」，项目级文件会【完全遮盖】全局兜底配置。
6. 汇报: 用一两句中文说明新增/修改了什么、限流写在哪里；不要输出任何 API key 明文。`;

export function buildAddPrompt(input: AddPromptInput): string {
  const { requirement, paths, config, configError, throttleConfig } = input;
  const lines: string[] = [];
  lines.push("[custom-provider-add] 请按下面的需求修改本地 provider 配置，并以普通助手回复收尾（不要调用任何命令）。");
  lines.push("");
  lines.push(`需求原文: ${requirement}`);
  lines.push("");
  lines.push("当前状态:");
  lines.push(
    `- custom-provider.json: ${paths.customPath ?? `不存在（新建到 ${paths.customCreate}）`}`,
  );
  if (configError) lines.push(`- 注意: 现有文件解析失败: ${configError}（先修复或重建该文件）`);
  lines.push(describeConfig(config));
  if (paths.throttlePath) {
    lines.push(`- provider-throttle.json: ${paths.throttlePath}`);
    lines.push(
      "  内容: " + JSON.stringify(throttleConfig ?? {}).slice(0, 2000),
    );
  } else {
    lines.push(`- provider-throttle.json: 不存在（只有需要 model 级限流时才新建到 ${paths.throttleCreate}）`);
  }
  lines.push("");
  lines.push(SCHEMA_CHEATSHEET);
  lines.push("");
  lines.push(WRITE_RULES);
  return lines.join("\n");
}