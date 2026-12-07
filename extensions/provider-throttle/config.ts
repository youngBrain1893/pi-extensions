/**
 * 纯逻辑：限流配置解析（provider 级 / model 级覆盖，支持通配）
 */

import { type WindowConfig, matchSpec } from "./limiter.ts";

export interface ThrottleConfig {
  /** 全局默认；provider / model 未命中任何规则时使用 */
  default?: WindowConfig;
  /** 按 provider id 匹配（精确 → 通配 → default） */
  providers?: Record<string, WindowConfig>;
  /** 按 provider/model 匹配，优先级高于 providers */
  models?: Record<string, WindowConfig>;
  /** 命中 429 但服务端没给 Retry-After 时的默认冷却，毫秒 */
  fallbackCooldownMs?: number;
  /** 429/503 冷却上限，防止服务端给出离谱的 retry-after */
  maxCooldownMs?: number;
  /** 是否把本扩展的限流状态显示在 footer，默认 true */
  status?: boolean;
  /**
   * 是否跨进程共享计数（写一个状态文件），默认 true。
   * 关掉的话每个 pi 进程各自从 0 开始计数，同时开多个 pi 时会超过上游配额。
   */
  shared?: boolean;
}

export interface ResolvedRule {
  /**
   * 命中的配置键，便于排查
   * （如 `models:relay/gpt-4o` / `providers:relay` / `default` / 未命中 = `none`）
   */
  source: string;
  window?: WindowConfig;
  /**
   * 配额作用域：
   *   `provider` → 同一 provider 的所有模型共享一份配额（providers / default 规则）
   *   `model`    → 单个 provider/model 独立配额（models 规则）
   * 未命中任何规则时返回 undefined（不限流）。
   */
  scope?: "provider" | "model";
}

export const DEFAULT_FALLBACK_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_COOLDOWN_MS = 15 * 60_000;

/** 精确匹配 → 通配匹配（`*` 支持任意位置，如 `relay-*`、`relay/*`） */
function matchKey(map: Record<string, WindowConfig> | undefined, key: string): { source: string; window: WindowConfig } | null {
  if (!map) return null;
  if (map[key]) return { source: key, window: map[key] };
  let best: { source: string; window: WindowConfig } | null = null;
  for (const [pattern, window] of Object.entries(map)) {
    if (!pattern.includes("*")) continue;
    // 最长（最具体）的模式优先
    if (matchSpec(pattern, key) && (!best || pattern.length > best.source.length)) {
      best = { source: pattern, window };
    }
  }
  return best;
}

export function resolveWindow(
  config: ThrottleConfig | null | undefined,
  provider: string,
  model: string,
): ResolvedRule {
  if (!config) return { source: "none" };
  const exact = matchKey(config.models, `${provider}/${model}`);
  if (exact) return { source: `models:${exact.source}`, window: exact.window, scope: "model" };
  const wildcardModel = matchKey(config.models, `${provider}/*`);
  if (wildcardModel) return { source: `models:${wildcardModel.source}`, window: wildcardModel.window, scope: "model" };
  const byProvider = matchKey(config.providers, provider);
  // providers 规则是 provider 级的整体配额：同 provider 的所有模型共享，不能拆成每模型一份
  if (byProvider) return { source: `providers:${byProvider.source}`, window: byProvider.window, scope: "provider" };
  if (config.default) return { source: "default", window: config.default, scope: "provider" };
  return { source: "none" };
}

/**
 * 配额标签：limiter 的 key。
 *   scope=model    → `provider/model`
 *   scope=provider → `provider`（同 provider 的各模型共用）
 */
export function quotaLabel(provider: string, model: string, scope: "provider" | "model" | undefined): string {
  return scope === "model" ? `${provider}/${model}` : provider;
}

export function clampCooldown(config: ThrottleConfig | null | undefined, requestedMs: number): number {
  const fallback = config?.fallbackCooldownMs ?? DEFAULT_FALLBACK_COOLDOWN_MS;
  const max = config?.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
  const base = requestedMs > 0 ? requestedMs : fallback;
  return Math.max(1000, Math.min(base, max));
}

/** 校验并归一化配置文件，返回问题列表（空数组 = 无问题） */
export function validateConfig(raw: unknown): { config: ThrottleConfig; problems: string[] } {
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null) {
    return { config: {}, problems: ["config root must be an object"] };
  }
  const input = raw as Record<string, unknown>;

  const readWindow = (value: unknown, where: string): WindowConfig | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "object" || value === null) {
      problems.push(`${where}: expected an object like { "rpm": 20 }`);
      return undefined;
    }
    const v = value as Record<string, unknown>;
    const window: WindowConfig = {};
    if (v.rpm !== undefined) {
      const rpm = Number(v.rpm);
      if (!Number.isFinite(rpm) || rpm < 0) problems.push(`${where}.rpm: expected a non-negative number`);
      else window.rpm = rpm;
    }
    if (v.windowMs !== undefined) {
      const ms = Number(v.windowMs);
      if (!Number.isFinite(ms) || ms <= 0) problems.push(`${where}.windowMs: expected a positive number`);
      else window.windowMs = ms;
    }
    if (v.maxWaitMs !== undefined) {
      const ms = Number(v.maxWaitMs);
      if (!Number.isFinite(ms) || ms < 0) problems.push(`${where}.maxWaitMs: expected a non-negative number`);
      else window.maxWaitMs = ms;
    }
    if (window.rpm === undefined) problems.push(`${where}: missing "rpm"`);
    return window;
  };

  const config: ThrottleConfig = {};
  config.default = readWindow(input.default, "default");
  config.fallbackCooldownMs = optionalNumber(input.fallbackCooldownMs, "fallbackCooldownMs", problems);
  config.maxCooldownMs = optionalNumber(input.maxCooldownMs, "maxCooldownMs", problems);
  if (typeof input.status === "boolean") config.status = input.status;
  if (typeof input.shared === "boolean") config.shared = input.shared;

  const readMap = (value: unknown, field: string): Record<string, WindowConfig> | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      problems.push(`${field}: expected an object keyed by name`);
      return undefined;
    }
    const out: Record<string, WindowConfig> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const window = readWindow(val, `${field}.${key}`);
      if (window) out[key] = window;
    }
    return Object.keys(out).length ? out : undefined;
  };
  config.providers = readMap(input.providers, "providers");
  config.models = readMap(input.models, "models");

  return { config, problems };
}

function optionalNumber(value: unknown, where: string, problems: string[]): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    problems.push(`${where}: expected a non-negative number`);
    return undefined;
  }
  return n;
}
