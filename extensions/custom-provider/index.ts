/**
 * custom-provider — 自定义中转站 / API 代理服务配置扩展
 *
 * 通过 ./custom-provider.json 配置文件注册自定义 provider + models，
 * 支持常见的 OpenAI 兼容 / Anthropic 兼容中转站（one-api、new-api、自建网关、官方 API 等）。
 *
 * 配置查找顺序（第一个找到并成功解析的文件生效）：
 *   1. $PI_CUSTOM_PROVIDER_CONFIG 指定的文件路径
 *   2. ./custom-provider.json            （启动 pi 的当前工作目录）
 *   3. ~/.pi/agent/custom-provider.json  （全局兜底）
 *
 * 模型列表刷新（仅手动）：
 *   对配置中开启了 "fetchModels" 的 provider，执行 /custom-provider-sync 时
 *   请求该中转站的 GET {baseUrl}/models 拉取最新模型列表，
 *   合并后【写回本地 custom-provider.json 中该 provider 的 models 字段】（原子写入，无变化则跳过），
 *   并按最新列表重新注册 provider。
 *   注意：默认启动时【不】拉取，仅使用本地配置；需要更新时手动执行 /custom-provider-sync。
 *
 * 命令：
 *   /custom-provider          查看已注册的 provider / model 状态
 *   /custom-provider-reload   重新读取本地配置文件并热更新注册（不访问网络）
 *   /custom-provider-test     逐个测试 provider 的连通性与鉴权（GET {baseUrl}/models）
 *   /custom-provider-sync     刷新各 provider 的远端模型列表 → 写回本地配置 → 热更新注册
 *   /custom-provider-add      用自然语言加/改 provider、模型、rpm（agent 写配置，结束后自动热重载）
 *
 * 参考示例：同目录 custom-provider.example.json
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ADD_USAGE,
  buildAddPrompt,
  readJsonFile,
  redactConfig,
  resolveConfigPaths,
  stampIsNewer,
  stampOf,
  type ConfigPaths,
} from "./add.ts";
import { KNOWN_APIS, type ModelConfig, type ProviderConfig, type RootConfig } from "./types.ts";

const KNOWN_API_SET = KNOWN_APIS as readonly string[];

// ---------------------------------------------------------------------------
// Module state（单实例内保持，/reload 会重建实例）
// ---------------------------------------------------------------------------

const state: { configPath: string | null; registeredIds: Set<string> } = {
  configPath: null,
  registeredIds: new Set(),
};

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

function configCandidates(): string[] {
  const list: string[] = [];
  const envPath = process.env.PI_CUSTOM_PROVIDER_CONFIG;
  if (envPath) list.push(envPath);
  list.push(join(process.cwd(), "custom-provider.json"));
  list.push(join(homedir(), ".pi", "agent", "custom-provider.json"));
  return list;
}

function loadConfig(): { path: string; config: RootConfig } | null {
  for (const candidate of configCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      const config = JSON.parse(readFileSync(candidate, "utf8")) as RootConfig;
      if (!Array.isArray(config.providers)) {
        console.warn(`[custom-provider] ${candidate}: "providers" must be an array`);
        continue;
      }
      return { path: candidate, config };
    } catch (err) {
      console.warn(`[custom-provider] failed to parse ${candidate}: ${(err as Error).message}`);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 简单的 $ENV / ${ENV} / $$ 插值，仅用于 fetchModels 的鉴权请求（apiKey 本身仍由 pi 解析） */
function interpolate(value: string): string {
  return value.replace(/\$\$|\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, plain) => {
    if (match === "$$") return "$";
    return process.env[braced ?? plain] ?? "";
  });
}

function resolveApiKey(spec?: string): string {
  if (!spec) return "";
  if (spec.startsWith("!")) return ""; // !command 形式由 pi 解析，这里无法预取
  return interpolate(spec);
}

/** 删除值为 undefined 的键，保持注册配置干净 */
function clean<T extends Record<string, unknown>>(obj: T): T {
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) delete obj[key];
  }
  return obj;
}

/** 模型配置 → pi 的注册形态（剥离 fetched 等内部标记，补齐默认值） */
function normalizeModel(model: ModelConfig, provider: ProviderConfig): Record<string, unknown> {
  return clean({
    id: model.id,
    name: model.name ?? model.id,
    api: model.api ?? provider.api,
    baseUrl: model.baseUrl,
    reasoning: model.reasoning ?? false,
    thinkingLevelMap: model.thinkingLevelMap,
    input: model.input ?? ["text"],
    cost: {
      input: model.cost?.input ?? 0,
      output: model.cost?.output ?? 0,
      cacheRead: model.cost?.cacheRead ?? 0,
      cacheWrite: model.cost?.cacheWrite ?? 0,
    },
    contextWindow: model.contextWindow ?? 128000,
    maxTokens: model.maxTokens ?? 4096,
    headers: model.headers,
    compat: model.compat,
  });
}

// ---------------------------------------------------------------------------
// 模型列表刷新：直接更新已配置的 providers
// ---------------------------------------------------------------------------

/** 从 OpenAI 兼容的 GET {baseUrl}/models 拉取模型列表 */
async function fetchRemoteModels(provider: ProviderConfig): Promise<ModelConfig[]> {
  const path = typeof provider.fetchModels === "string" ? provider.fetchModels : "/models";
  const url = provider.baseUrl.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(provider.headers ?? {}),
  };
  const apiKey = resolveApiKey(provider.apiKey);
  if (apiKey && !Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  }
  const payload = (await res.json()) as {
    data?: Array<{ id: string; name?: string; context_window?: number; max_tokens?: number }>;
  };
  return (payload.data ?? []).map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    reasoning: false,
    input: ["text"] as Array<"text" | "image">,
    contextWindow: m.context_window ?? provider.defaultContextWindow ?? 128000,
    maxTokens: m.max_tokens ?? provider.defaultMaxTokens ?? 4096,
  }));
}

/**
 * 刷新单个 provider 的模型：
 * 拉取远端最新列表（带 fetched 标记）＋ 保留显式定义的 models（同 id 显式定义优先）。
 * 返回 null 表示该 provider 未启用 fetchModels。
 * 如果远端返回列表为空且本地有已拉取的模型，为了安全拒绝清空。
 */
async function refreshProviderModels(provider: ProviderConfig): Promise<ModelConfig[] | null> {
  if (!provider.fetchModels) return null;
  const fetched = await fetchRemoteModels(provider);
  
  // 安全保护：如果远端返回 0 个模型，但本地原本有 fetched 模型，防止远端抖动/异常导致全量误清空
  const existingFetchedCount = (provider.models ?? []).filter((m) => m.fetched).length;
  if (fetched.length === 0 && existingFetchedCount > 0) {
    throw new Error(`remote returned 0 models (keeping existing ${existingFetchedCount} fetched models for safety)`);
  }

  const explicit = (provider.models ?? []).filter((m) => !m.fetched);
  const byId = new Map<string, ModelConfig>();
  for (const m of fetched) byId.set(m.id, { ...m, fetched: true });
  for (const m of explicit) byId.set(m.id, m);
  return [...byId.values()];
}

/**
 * 刷新配置中所有启用 fetchModels 的 provider，直接更新其 models 字段。
 * 返回更新后的配置与是否有变化（用于决定是否写回本地文件）。
 * 单个 provider 拉取失败时保留其现有 models，不影响其它 provider。
 */
async function refreshConfiguredProviders(
  config: RootConfig,
  log: (msg: string) => void,
): Promise<{ config: RootConfig; changed: boolean }> {
  let changed = false;
  const providers = (config.providers ?? []).map((p) => ({ ...p, models: [...(p.models ?? [])] }));
  for (const provider of providers) {
    if (!provider.fetchModels) continue;
    const prev = provider.models ?? [];
    try {
      const merged = await refreshProviderModels(provider);
      if (!merged) continue;
      if (JSON.stringify(merged) !== JSON.stringify(prev)) {
        provider.models = merged;
        changed = true;
      }
      log(`provider "${provider.id}": refreshed ${merged.length} model(s) from ${provider.baseUrl}`);
    } catch (err) {
      log(
        `warning: provider "${provider.id}": fetch models failed: ${(err as Error).message} (keeping existing models)`,
      );
    }
  }
  return { config: { ...config, providers }, changed };
}

/** 原子写回本地配置文件；内容未变化时跳过写入。返回是否发生了写入 */
function writeConfigIfChanged(path: string, config: RootConfig): boolean {
  const json = JSON.stringify(config, null, 2) + "\n";
  const existing = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (existing === json) return false;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, json, "utf8");
  renameSync(tmp, path);
  return true;
}

// ---------------------------------------------------------------------------
// Provider 注册
// ---------------------------------------------------------------------------

async function registerProviders(
  pi: ExtensionAPI,
  config: RootConfig,
  log: (msg: string) => void,
): Promise<void> {
  const seen = new Set<string>();
  for (const provider of config.providers ?? []) {
    if (!provider?.id) {
      log("skip: provider missing \"id\"");
      continue;
    }
    if (seen.has(provider.id)) {
      log(`skip: duplicate provider "${provider.id}"`);
      continue;
    }
    seen.add(provider.id);

    if (!provider.baseUrl) {
      log(`skip: provider "${provider.id}" missing "baseUrl"`);
      continue;
    }
    if (provider.api && !KNOWN_API_SET.includes(provider.api)) {
      log(`warning: provider "${provider.id}" uses unknown api "${provider.api}"`);
    }

    const models = (provider.models ?? []).map((m) => normalizeModel(m, provider));
    if (models.length === 0) {
      log(`warning: provider "${provider.id}" has no models (use "models" or "fetchModels")`);
    }

    pi.registerProvider(
      provider.id,
      clean({
        name: provider.name ?? provider.id,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        api: provider.api ?? "openai-completions",
        authHeader: provider.authHeader,
        headers: provider.headers,
        models,
      }),
    );
    state.registeredIds.add(provider.id);
    log(`registered provider "${provider.id}" with ${models.length} model(s)`);
  }
}

/** 注销配置中已不存在的 provider */
function unregisterMissingProviders(pi: ExtensionAPI, config: RootConfig): void {
  const nextIds = new Set(
    (config.providers ?? []).map((p) => p.id).filter((id): id is string => Boolean(id)),
  );
  for (const id of state.registeredIds) {
    if (!nextIds.has(id)) {
      try {
        pi.unregisterProvider(id);
      } catch {
        /* ignore */
      }
    }
  }
  state.registeredIds.clear();
}

/**
 * 从指定路径热更新：注销消失的 provider + 按新配置重新注册。
 * 抛出的异常由调用方转成 ui 提示（配置写坏时不要让 pi 挂掉）。
 */
async function hotReload(pi: ExtensionAPI, path: string): Promise<string[]> {
  const config = JSON.parse(readFileSync(path, "utf8")) as RootConfig;
  if (!Array.isArray(config.providers)) {
    throw new Error(`"providers" must be an array in ${path}`);
  }
  unregisterMissingProviders(pi, config);
  state.configPath = path;
  const logs: string[] = [];
  await registerProviders(pi, config, (msg) => logs.push(msg));
  return logs;
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

/**
 * agent_settled 之类延后执行的回调里，ctx 可能已被 session 替换/reload 判失效
 * （ExtensionRunner.assertActive 会抛）。提示失败不能让 pi 崩掉，安静降级。
 */
function safeNotify(ctx: { ui: { notify: (m: string, t?: "info" | "warning" | "error") => void } }, message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    ctx.ui.notify(message, level);
  } catch {
    /* ctx 失效：这条提示丢了无所谓 */
  }
}

export default async function (pi: ExtensionAPI) {
  // 启动阶段同步注册（async factory，pi 会等待完成，模型在 --list-models 时即可见）
  // 注意：启动时【不】拉取远端模型列表，仅使用本地配置；需要更新时执行 /custom-provider-sync
  const loaded = loadConfig();
  const config: RootConfig = loaded?.config ?? { providers: [] };
  const configPath = loaded?.path ?? null;

  state.configPath = configPath;
  if (config.providers?.length) {
    await registerProviders(pi, config, (msg) => console.log(`[custom-provider] ${msg}`));
  }

  // 状态查看
  pi.registerCommand("custom-provider", {
    description: "Show custom provider config status (./custom-provider.json)",
    handler: async (_args, ctx) => {
      const loaded = loadConfig();
      const lines: string[] = [];
      lines.push(`config: ${loaded?.path ?? state.configPath ?? "not found (./custom-provider.json)"}`);
      const providers = loaded?.config.providers ?? [];
      if (providers.length === 0) {
        lines.push("no custom providers configured");
      }
      for (const provider of providers) {
        if (!provider?.id) continue;
        const models = provider.models ?? [];
        const limit =
          typeof provider.rpm === "number"
            ? ` [${provider.rpm} req/${Math.round((provider.windowMs ?? 60000) / 1000)}s${
                provider.maxWaitMs ? `, max wait ${Math.round(provider.maxWaitMs / 1000)}s` : ""
              }]`
            : "";
        lines.push(`- ${provider.id}: ${models.length} model(s)${limit}`);
        for (const m of models) lines.push(`    ${m.id} ${m.fetched ? "(fetched)" : ""}`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // 本地重读热更新（不访问网络）
  pi.registerCommand("custom-provider-reload", {
    description: "Reload ./custom-provider.json and hot-update registered providers (no network)",
    handler: async (_args, ctx) => {
      const loaded = loadConfig();
      if (!loaded) {
        ctx.ui.notify("[custom-provider] config file not found", "error");
        return;
      }
      try {
        const logs = await hotReload(pi, loaded.path);
        ctx.ui.notify(`[custom-provider] reloaded from ${loaded.path}\n${logs.join("\n")}`, "info");
      } catch (err) {
        ctx.ui.notify(`[custom-provider] reload failed: ${(err as Error).message}`, "error");
      }
    },
  });

  // 刷新模型列表：直接更新已配置的 providers，并写回本地配置文件
  pi.registerCommand("custom-provider-sync", {
    description: "Refresh models of configured providers from their relays and update local config",
    handler: async (_args, ctx) => {
      const loaded = loadConfig();
      if (!loaded) {
        ctx.ui.notify("[custom-provider] config file not found", "error");
        return;
      }
      if (!loaded.config.providers?.some((p) => p.fetchModels)) {
        ctx.ui.notify('[custom-provider] no provider has "fetchModels" enabled', "warning");
        return;
      }
      const logs: string[] = [];
      const { config: refreshed, changed } = await refreshConfiguredProviders(loaded.config, (m) =>
        logs.push(m),
      );
      if (changed) {
        writeConfigIfChanged(loaded.path, refreshed);
        logs.push(`local config updated: ${loaded.path}`);
      }
      unregisterMissingProviders(pi, refreshed);
      state.configPath = loaded.path;
      await registerProviders(pi, refreshed, (m) => logs.push(m));
      ctx.ui.notify(
        `[custom-provider] synced (${changed ? "local config updated" : "no change"})\n${logs.join("\n")}`,
        "info",
      );
    },
  });

  // 连通性/鉴权诊断：逐个 provider 请求 GET {baseUrl}/models 并报告状态码
  pi.registerCommand("custom-provider-test", {
    description: "Test connectivity and auth for each configured provider (GET {baseUrl}/models)",
    handler: async (_args, ctx) => {
      const loaded = loadConfig();
      const providers = loaded?.config.providers ?? [];
      if (providers.length === 0) {
        ctx.ui.notify("[custom-provider] no providers configured", "error");
        return;
      }
      const results: string[] = [];
      for (const p of providers) {
        if (!p?.id || !p.baseUrl) {
          results.push(`- (invalid entry: missing id/baseUrl)`);
          continue;
        }
        const path = typeof p.fetchModels === "string" ? p.fetchModels : "/models";
        const url = p.baseUrl.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
        const apiKey = resolveApiKey(p.apiKey);
        const headers: Record<string, string> = { ...(p.headers ?? {}) };
        if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
        const masked = apiKey ? `${apiKey.slice(0, 7)}...${apiKey.slice(-4)}` : "(empty)";
        try {
          const res = await fetch(url, { headers });
          let snippet = "";
          try {
            snippet = (await res.text()).slice(0, 160).replace(/\s+/g, " ");
          } catch {
            /* ignore */
          }
          results.push(
            `- ${p.id}\n` +
              `    GET ${url}\n` +
              `    auth: Bearer ${masked}\n` +
              `    -> HTTP ${res.status}${res.ok ? " OK" : ""}\n` +
              `    ${snippet}`,
          );
        } catch (err) {
          results.push(`- ${p.id}\n    GET ${url}\n    error: ${(err as Error).message}`);
        }
      }
      ctx.ui.notify(`[custom-provider] test results:\n${results.join("\n")}`, "info");
    },
  });

  // 自然语言加/改 provider / model / rpm：
  // 组装上下文提示词 → 交给 agent 写配置 → agent 结束后自动热重载。
  // 为什么不让本扩展自己写："常见添加"的表述千变万化（模型名、限流值、放哪一级），
  // 让agent按同一套 schema 规则处理，比在本扩展里堆 fragile 解析器更稳。
  pi.registerCommand("custom-provider-add", {
    description:
      "Add/update a provider, model, or rpm rule from a natural-language requirement (the agent writes the config)",
    handler: async (args, ctx) => {
      const requirement = args.trim();
      if (!requirement) {
        ctx.ui.notify(ADD_USAGE, "info");
        return;
      }

      const paths: ConfigPaths = resolveConfigPaths(process.env, ctx.cwd, homedir());
      let config: RootConfig | null = null;
      let configError: string | null = null;
      if (paths.customPath) {
        const parsed = readJsonFile(paths.customPath);
        if ("value" in parsed) config = parsed.value as unknown as RootConfig;
        else configError = parsed.error;
      }
      let throttleConfig: Record<string, unknown> | null = null;
      if (paths.throttlePath) {
        const parsed = readJsonFile(paths.throttlePath);
        if ("value" in parsed) throttleConfig = parsed.value;
      }

      // 提示词里的配置必须脱敏：对话记录/日志不该出现真实 key
      const prompt = buildAddPrompt({
        requirement,
        paths,
        config: config ? redactConfig(config) : null,
        configError,
        throttleConfig: throttleConfig ? redactConfig(throttleConfig) : null,
      });

      // 记录改动前的 mtime，用于判断 agent 是否真的动了配置。
      // 用「目标路径」而不是「已存在路径」：文件本来不存在、被 agent 新建也算变化。
      const customTarget = paths.customPath ?? paths.customCreate;
      const throttleTarget = paths.throttlePath ?? paths.throttleCreate;
      const beforeCustom = stampOf(customTarget);
      const beforeThrottle = stampOf(throttleTarget);

      // 空闲时直接发（会自动起一个 turn）；正在流式时排队到当前 turn 之后
      if (ctx.isIdle()) {
        pi.sendUserMessage(prompt);
      } else {
        pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      }
      safeNotify(
        ctx,
        `[custom-provider-add] 需求已交给 agent 处理: ${requirement}\n` +
          `目标文件: ${paths.customPath ?? paths.customCreate}`,
      );

      // agent 结束后自动热重载。不调 ctx.reload()：事件处理器没有这个方法，
      // 且整进程 reload 太重；自己重读配置注册即可（配置写坏时只提示不崩）。
      let attempts = 0;
      let unsubscribe: (() => void) | null = null;
      const settle = async (): Promise<void> => {
        if (attempts >= 6) {
          unsubscribe?.();
          return;
        }
        attempts += 1;
        const afterCustom = stampOf(customTarget);
        if (!stampIsNewer(afterCustom, beforeCustom)) {
          // 还没写到（可能在等上一个 turn 结束），稍后重试；放弃也不报错
          setTimeout(() => void settle(), attempts === 1 ? 1500 : 3000);
          return;
        }
        unsubscribe?.();
        try {
          const logs = await hotReload(pi, customTarget);
          safeNotify(
            ctx,
            `[custom-provider] add 完成，已自动重载 ${customTarget}\n${logs.join("\n")}`,
          );
        } catch (err) {
          safeNotify(
            ctx,
            `[custom-provider] add 后重载失败: ${(err as Error).message}\n` +
              "请检查 JSON 是否合法，然后手动 /custom-provider-reload",
            "error",
          );
          return;
        }
        // provider-throttle.json 变了：本扩展无权替它热重载，转交它自己的命令
        const afterThrottle = stampOf(throttleTarget);
        const hasThrottleCommand = pi
          .getCommands()
          .some((c) => c.name === "provider-throttle-reload");
        if (stampIsNewer(afterThrottle, beforeThrottle) && hasThrottleCommand) {
          try {
            pi.sendUserMessage("/provider-throttle-reload", { expandPromptTemplates: true });
          } catch {
            /* runtime 已失效：不再重载 throttle，用户手动 /reload 也能恢复 */
          }
        }
      };
      unsubscribe = pi.on("agent_settled", () => {
        void settle();
      });
    },
  });

  // 仅启动时提醒一次：未找到配置文件
  pi.on("session_start", (_event, ctx) => {
    if (state.configPath) return;
    ctx.ui.notify(
      "[custom-provider] config not found: create ./custom-provider.json " +
        "(see ~/.pi/agent/extensions/custom-provider/custom-provider.example.json)",
      "warning",
    );
  });
}
