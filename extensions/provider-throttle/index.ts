/**
 * provider-throttle — 按 provider / model 维度的 RPM 限流 + 429 自适应冷却
 *
 * 动机：订阅型 / 中转站 provider 会在短时间内返回 429（rate limit / usage limit）。
 * pi 自带的 retry 会指数退避重试，但不会*预防*超额调用，也不会把 429 响应里的
 * Retry-After 反馈到后续请求上，于是很容易连续撞墙。
 *
 * 本扩展做两件事：
 *   1. 预防：每个 provider（或 provider/model）一个滑动窗口，超过 rpm 就在发请求前等待；
 *   2. 自适应：收到 429 / 503 时读 Retry-After 等响应头，把该 provider 冷却一段时间，
 *      冷却期内的请求全部排队等待，而不是一个个撞墙。
 *
 * 用到的 hook（详见 README「可用的 hook 与取舍」）：
 *   before_provider_request   ← 真正决定「发不发请求」的地方，等待 + 计数的核心
 *   after_provider_response   ← 读状态码与响应头，触发冷却
 *   before_agent_start        ← 没有其他请求时，开新 turn 前先等冷却结束
 *   message_end               ← 兜底：从错误文案里识别 429（响应头缺失时）
 *   session_start / model_select ← footer 状态、配置重载
 *
 * 配置：provider-throttle.json（查找顺序见 README），或直接用
 * custom-provider.json 里每个 provider 的 "rpm" 字段。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ThrottleConfig, clampCooldown, quotaLabel, resolveWindow, validateConfig } from "./config.ts";
import { WindowLimiter, formatMs, matchSpec, parseRetryAfter } from "./limiter.ts";
import { type PersistedState, compactState, emptyState, mergeStates, parseState } from "./store.ts";

const STATUS_KEY = "provider-throttle";
const DEFAULT_MAX_WAIT_MS = 90_000;

interface ProviderOverride {
  rpm?: number;
  windowMs?: number;
  maxWaitMs?: number;
}

interface State {
  configPath: string | null;
  config: ThrottleConfig;
  /** 来自 custom-provider.json 的按 provider 限流（providers[].rpm） */
  fromCustomProvider: Record<string, ProviderOverride>;
  customProviderPath: string | null;
  limiters: Map<string, WindowLimiter>;
  /** 正在等待名额的请求数（仅用于 footer） */
  waiting: number;
  /** 正在等待的 label，用于 footer 文案 */
  waitingQueued: string[];
  statusEnabled: boolean;
  notifyDir: string;
  wake: (() => void) | null;
  /**
   * 本回合已累计等待的毫秒数与开始时间。
   * 关键：上游持续 429 时 pi 的自动重试会无限循环，如果每次都重新计算 maxWaitMs，
   * 就会永远等下去（实测会卡死 —— 不报错也不退出）。所以超时就放行，
   * 让 429 自然暴露给用户。
   */
  turnWaitMs: number;
  turnStartedAt: number;
  /** 当前模型，用于 footer 展示 RPM 用量 */
  activeModel: { provider: string; id: string } | null;
  /** 当前模型命中的配额标签（provider 级规则下是 provider，而不是 provider/model） */
  activeQuota: string | null;
  /** 跨进程共享状态文件路径；null 表示禁用持久化 */
  storePath: string | null;
}

const state: State = {
  configPath: null,
  config: {},
  fromCustomProvider: {},
  customProviderPath: null,
  limiters: new Map(),
  waiting: 0,
  waitingQueued: [],
  turnWaitMs: 0,
  turnStartedAt: 0,
  activeModel: null,
  activeQuota: null,
  storePath: null,
  statusEnabled: true,
  notifyDir: "",
  wake: null,
};

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

function configCandidates(): string[] {
  const list: string[] = [];
  if (process.env.PI_PROVIDER_THROTTLE_CONFIG) list.push(process.env.PI_PROVIDER_THROTTLE_CONFIG);
  list.push(join(process.cwd(), "provider-throttle.json"));
  list.push(join(homedir(), ".pi", "agent", "provider-throttle.json"));
  return list;
}

function customProviderCandidates(): string[] {
  return [
    process.env.PI_CUSTOM_PROVIDER_CONFIG,
    join(process.cwd(), "custom-provider.json"),
    join(homedir(), ".pi", "agent", "custom-provider.json"),
  ].filter((p): p is string => Boolean(p));
}

function loadConfig(): { path: string | null; config: ThrottleConfig; problems: string[] } {
  for (const candidate of configCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      const raw = JSON.parse(readFileSync(candidate, "utf8"));
      const { config, problems } = validateConfig(raw);
      return { path: candidate, config, problems };
    } catch (err) {
      return { path: candidate, config: {}, problems: [`failed to parse: ${(err as Error).message}`] };
    }
  }
  return { path: null, config: {}, problems: [] };
}

/** 复用 custom-provider.json 的 per-provider 限流字段 */
function loadCustomProviderOverrides(): { path: string | null; overrides: Record<string, ProviderOverride> } {
  for (const candidate of customProviderCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      const raw = JSON.parse(readFileSync(candidate, "utf8")) as {
        providers?: Array<{ id?: string; rpm?: number; windowMs?: number; maxWaitMs?: number }>;
      };
      const overrides: Record<string, ProviderOverride> = {};
      for (const provider of raw.providers ?? []) {
        if (!provider?.id) continue;
        const entry: ProviderOverride = {};
        if (typeof provider.rpm === "number") entry.rpm = provider.rpm;
        if (typeof provider.windowMs === "number") entry.windowMs = provider.windowMs;
        if (typeof provider.maxWaitMs === "number") entry.maxWaitMs = provider.maxWaitMs;
        if (Object.keys(entry).length) overrides[provider.id] = entry;
      }
      return { path: candidate, overrides };
    } catch {
      return { path: candidate, overrides: {} };
    }
  }
  return { path: null, overrides: {} };
}

/** 重新读取配置；已存在的 limiter 立即按新配置生效（窗口计数保留） */
function applyConfig(): string[] {
  const loaded = loadConfig();
  state.configPath = loaded.path;
  state.config = loaded.config;
  const custom = loadCustomProviderOverrides();
  state.fromCustomProvider = custom.overrides;
  state.customProviderPath = custom.path;
  state.statusEnabled = state.config.status !== false;
  state.storePath = storeCandidates()[0] ?? null;
  if (state.config.shared === false) state.storePath = null;

  for (const limiter of state.limiters.values()) {
    // 标签可能就是纯 provider（provider 级规则），不能无脑按 `provider/model` 拆
    const window = limiter.label.includes("/")
      ? resolveQuota(...splitLabel(limiter.label)).window
      : resolveQuota(limiter.label, "").window;
    limiter.setConfig(window);
  }
  adoptQuotasFromStore();

  const problems = [...loaded.problems];
  if (!loaded.path && !custom.path) {
    problems.push(
      "no config found; throttling disabled (create ./provider-throttle.json or add \"rpm\" to custom-provider.json)",
    );
  }
  return problems;
}

function splitLabel(label: string): [string, string] {
  const index = label.indexOf("/");
  if (index < 0) return [label, ""];
  return [label.slice(0, index), label.slice(index + 1)];
}

/** 解析某个 provider/model 生效的窗口配置（provider-throttle.json 优先，其次 custom-provider.json） */
function windowFor(provider: string, model: string) {
  const rule = resolveWindow(state.config, provider, model);
  if (rule.window) return rule.window;
  let best: { pattern: string; override: ProviderOverride } | null = null;
  for (const [pattern, override] of Object.entries(state.fromCustomProvider)) {
    if (!matchSpec(pattern, provider)) continue;
    if (!best || pattern.length > best.pattern.length) best = { pattern, override };
  }
  return best?.override ?? {};
}

/**
 * 解析 provider/model 对应的配额标签与配置。
 *
 * 关键语义：
 *   - `models` 规则 → 单个模型独立配额（标签 `provider/model`）
 *   - `providers` / `default` / custom-provider.json 的 rpm → **provider 级整体配额**，
 *     同 provider 的所有模型共用一份（标签就是 `provider`）
 * 之前一律拆成 `provider/model`，等于把 provider 限额乘以了模型数。
 */
function resolveQuota(provider: string, model: string): { label: string; window: ProviderOverride } {
  const rule = resolveWindow(state.config, provider, model);
  if (rule.window) return { label: quotaLabel(provider, model, rule.scope), window: rule.window };

  let best: { pattern: string; override: ProviderOverride } | null = null;
  for (const [pattern, override] of Object.entries(state.fromCustomProvider)) {
    if (!matchSpec(pattern, provider)) continue;
    if (!best || pattern.length > best.pattern.length) best = { pattern, override };
  }
  // custom-provider.json 里的 rpm 写在 provider 条目上，同样是 provider 级整体限制
  return { label: provider, window: best?.override ?? {} };
}

function limiterFor(provider: string, model: string): WindowLimiter {
  const { label, window } = resolveQuota(provider, model);
  const existing = state.limiters.get(label);
  if (existing) return existing;
  const limiter = new WindowLimiter(label, window);
  state.limiters.set(label, limiter);
  return limiter;
}

// ---------------------------------------------------------------------------
// 跨进程共享状态
// ---------------------------------------------------------------------------

function storeCandidates(): string[] {
  if (process.env.PI_PROVIDER_THROTTLE_STATE === "off") return [];
  if (process.env.PI_PROVIDER_THROTTLE_STATE) return [process.env.PI_PROVIDER_THROTTLE_STATE];
  return [join(homedir(), ".pi", "agent", "provider-throttle-state.json")];
}

function readStore(): PersistedState {
  if (!state.storePath || !existsSync(state.storePath)) return emptyState();
  try {
    return parseState(readFileSync(state.storePath, "utf8"));
  } catch {
    return emptyState();
  }
}

/**
 * 把内存状态写回磁盘（read-merge-write，减少并发覆盖丢记录）。
 * 写失败静默忽略：只影响跨进程共享，不能让 pi 报错。
 */
function writeStore(): void {
  if (!state.storePath) return;
  try {
    const expiryFor = (label: string): number => state.limiters.get(label)?.config.windowMs ?? 60_000;
    const now = Date.now();
    const mine: PersistedState = { version: 1, quotas: {} };
    for (const limiter of state.limiters.values()) mine.quotas[limiter.label] = limiter.snapshot(now);
    const merged = compactState(mergeStates(readStore(), mine), expiryFor, now);
    mkdirSync(dirname(state.storePath), { recursive: true });
    writeFileSync(state.storePath, JSON.stringify(merged));
  } catch {
    // 忽略：持久化失败不应打断请求
  }
}

/** 从磁盘同步其他进程发出的请求与冷却 */
function syncFromStore(): void {
  if (!state.storePath) return;
  const disk = readStore();
  const now = Date.now();
  for (const [label, quota] of Object.entries(disk.quotas)) {
    const limiter = state.limiters.get(label);
    if (!limiter) continue;
    limiter.restore(quota.stamps, quota.cooldownUntil ? { until: quota.cooldownUntil, reason: quota.cooldownReason } : undefined, now);
  }
}

/** 把磁盘上已有、但本进程还没创建的配额载入内存（新进程启动时用） */
function adoptQuotasFromStore(): void {
  if (!state.storePath) return;
  const disk = readStore();
  const now = Date.now();
  for (const label of Object.keys(disk.quotas)) {
    if (state.limiters.has(label)) continue;
    // label 可能是 `provider/model`（models 规则）或纯 `provider`（provider 级规则）。
    // 两种都要重新解析一次配置，否则恢复出来的 limiter 会丢失 rpm/maxWaitMs。
    const window = label.includes("/")
      ? resolveQuota(...splitLabel(label)).window
      : resolveQuota(label, "").window;
    const limiter = new WindowLimiter(label, window);
    const quota = disk.quotas[label];
    limiter.restore(
      quota.stamps,
      quota.cooldownUntil ? { until: quota.cooldownUntil, reason: quota.cooldownReason } : undefined,
      now,
    );
    state.limiters.set(label, limiter);
  }
}

// ---------------------------------------------------------------------------
// 等待
// ---------------------------------------------------------------------------

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    // 定时器必须保持引用：unref 后若整个进程只剩这个定时器（例如 pi 还在等 provider），
    // 事件循环会直接退出，等待静默失效。
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 等到 limiter 可以发请求。返回是否真的等过（用于 footer 与日志）。
 * maxWaitMs 超限则直接放行：宁可撞一次 429，也不要把用户卡死。
 */
async function waitForSlot(limiter: WindowLimiter, signal: AbortSignal | undefined, notify?: (msg: string) => void) {
  const maxWait = limiter.config.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const start = Date.now();
  let waited = false;
  let notified = false;

  while (true) {
    if (signal?.aborted) return { waited, aborted: true };
    const delay = limiter.delayUntilSlot();
    if (delay <= 0) return { waited, aborted: false };

    // 注意：这里要比较「本次真正会 sleep 的时长」，不能比 delay 本身。
    // delay 可能是整个窗口（60s），一上来就比 delay 会让 maxWaitMs < 60s 永远立即放弃。
    const slice = Math.min(delay, 1000);
    const spentThisRequest = Date.now() - start;
    if (spentThisRequest + slice > maxWait || state.turnWaitMs + slice > maxWait) {
      const spent = Math.max(spentThisRequest, state.turnWaitMs);
      notify?.(`${limiter.label}: giving up after ${formatMs(spent)} (still limited) — sending anyway`);
      refreshStatus();
      return { waited, aborted: false, skipped: true };
    }

    if (!notified && delay > 1500) {
      notified = true;
      notify?.(`${limiter.label}: throttled, waiting ${formatMs(delay)}`);
      refreshStatus();
    }
    waited = true;
    const before = Date.now();
    await sleep(slice, signal);
    state.turnWaitMs += Date.now() - before;
  }
}

/** 当前所有限流器中最早的解除时间（ms 时间戳） */
function earliestRelease(now = Date.now()): number {
  let earliest = 0;
  for (const limiter of state.limiters.values()) {
    const delay = limiter.delayUntilSlot(now);
    if (delay <= 0) continue;
    const at = now + delay;
    if (!earliest || at < earliest) earliest = at;
  }
  return earliest;
}

/** 把当前模型对应的窗口用量格式化成 `3/8`（已用/上限）；不限流返回 null */
function rpmBadge(now = Date.now()): string | null {
  const label = state.activeQuota;
  if (!label) return null;
  const limiter = state.limiters.get(label);
  if (!limiter) return null;
  const rpm = limiter.config.rpm ?? 0;
  if (rpm <= 0) return null;
  const windowMs = limiter.config.windowMs ?? 60_000;
  const used = limiter.used(now);
  const span = windowMs === 60_000 ? `${rpm}` : `${rpm}/${Math.round(windowMs / 1000)}s`;
  return `${used}/${span}`;
}

// ---------------------------------------------------------------------------
// footer 状态
// ---------------------------------------------------------------------------

let statusTimer: ReturnType<typeof setTimeout> | null = null;
let statusCtx: ExtensionContext | null = null;
let lastStatusText = "";

/**
 * session 被替换 / /reload 之后，捕获的旧 ctx 会抛 "stale ctx" 错误
 * （ExtensionRunner.assertActive）。footer 刷新是定时器驱动的，一旦在这里抛异常，
 * 整个 pi 进程会被带崩（实测：pi -p 命令起 turn 后进程直接退出）。
 * 所以所有对捕获 ctx 的 UI 访问都必须安静失败，并停表等新 ctx。
 */
function stopStatus(): void {
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  statusCtx = null;
  lastStatusText = "";
}

/** 安全地写 footer；ctx 失效时返回 false（并已停表） */
function trySetStatus(text: string | undefined): boolean {
  const active = statusCtx;
  if (!active) return false;
  try {
    active.ui.setStatus(STATUS_KEY, text);
    return true;
  } catch {
    stopStatus();
    return false;
  }
}

function refreshStatus(ctx?: ExtensionContext | null): void {
  if (ctx) statusCtx = ctx;
  const active = statusCtx;
  if (!active) return;

  const clear = () => {
    if (lastStatusText && trySetStatus(undefined)) lastStatusText = "";
  };
  if (!state.statusEnabled) return clear();

  const now = Date.now();
  const cooling = [...state.limiters.values()]
    .map((limiter) => ({ limiter, info: limiter.cooldownInfo(now) }))
    .filter((entry) => entry.info !== null) as Array<{
    limiter: WindowLimiter;
    info: { until: number; reason: string };
  }>;

  // 常态（无冷却、无等待）也要显示当前模型的 RPM 用量，所以不能提前返回
  const badge = rpmBadge(now);
  const activeLimiter = state.activeQuota ? state.limiters.get(state.activeQuota) : undefined;
  if (cooling.length === 0 && state.waiting === 0 && !badge) {
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
    return clear();
  }

  // 第一段：当前配额的用量（已用/上限）
  const usage = badge ? `⇄ ${badge} rpm` : "";

  // 第二段：是否进入 limit 等待（优先级：正在等名额 > 429 冷却 > 窗口已满）
  let limit: string;
  if (state.waiting > 0) {
    // 请求正卡在 waitForSlot：显示还要等多久（含冷却）
    const queued = state.waitingQueued[0];
    const limiter = (queued && state.limiters.get(queued)) || activeLimiter;
    limit = `⏳ wait ${formatMs(limiter ? limiter.delayUntilSlot(now) : 0)}`;
  } else if (cooling.length > 0) {
    // 没有请求在等，但配额在冷却：下一次请求会撞墙
    const parts = cooling
      .sort((a, b) => a.info.until - b.info.until)
      .slice(0, 2)
      .map((c) =>
        (c.limiter.label === state.activeQuota ? "" : `${c.limiter.label} `) + formatMs(c.info.until - now),
      );
    limit = `⏳ cool ${parts.join(" · ")}`;
  } else if (activeLimiter) {
    // 窗口已满：下一次请求必须等 oldest 滚出窗口
    const delay = activeLimiter.delayUntilSlot(now);
    limit = delay > 0 ? `⏳ full ${formatMs(delay)}` : "";
  } else {
    limit = "";
  }

  const queued = state.waiting > 1 ? ` (${state.waiting} queued)` : "";
  const text = [usage, limit].filter(Boolean).join(" · ") + queued;

  if (!text) {
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
    return clear();
  }
  if (text !== lastStatusText) {
    if (!trySetStatus(text)) return;
    lastStatusText = text;
  }

  if (statusTimer) clearTimeout(statusTimer);
  const release = earliestRelease(now);
  statusTimer = setTimeout(() => refreshStatus(), release ? Math.min(Math.max(release - Date.now(), 250), 1000) : 1000);
  (statusTimer as unknown as { unref?: () => void }).unref?.();
}

// ---------------------------------------------------------------------------
// 429 兜底识别（响应头缺失时从错误文案里认出来）
// ---------------------------------------------------------------------------

const RATE_LIMIT_TEXT = /(429|rate[ _-]?limit|too many requests|quota|usage limit|overloaded)/i;

function cooldownFromMessage(limiter: WindowLimiter, message: string): boolean {
  if (!RATE_LIMIT_TEXT.test(message)) return false;
  const ms = clampCooldown(state.config, 0);
  limiter.penalize(ms, "rate limited (no headers)");
  return true;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  state.notifyDir = join(homedir(), ".pi", "agent");
  const problems = applyConfig();
  const notify = (msg: string) => console.log(`[provider-throttle] ${msg}`);
  for (const problem of problems) if (problem.startsWith("failed") || problem.startsWith("no config")) notify(problem);

  // 决定「发不发请求」的唯一位置：等待 + 计数都在这里
  // 预算不能按 turn_start 或 agent_start 重置：pi 的自动重试每次都会重新触发
  // agent_start / turn_start（实测为 auto_retry_start → agent_start → turn_start），
  // 那样每轮重试都重新计算预算，上游持续 429 就会无限等待（实测卡死 200s+）。
  // 只有真正的用户输入才开启新预算。
  pi.on("input", () => {
    state.turnWaitMs = 0;
    state.turnStartedAt = Date.now();
  });

  pi.on("before_provider_request", async (_event, ctx) => {
    const model = ctx.model;
    if (!model) return;
    state.activeModel = { provider: model.provider, id: model.id };
    const limiter = limiterFor(model.provider, model.id);
    state.activeQuota = limiter.label;
    // 发请求前先同步其他 pi 进程刚发出的请求与冷却，否则各自计数等于没有共享
    syncFromStore();
    if ((limiter.config.rpm ?? 0) <= 0 && !limiter.cooldownInfo()) {
      refreshStatus(ctx);
      return;
    }

    state.waiting++;
    state.waitingQueued.push(limiter.label);
    refreshStatus(ctx);
    try {
      const result = await waitForSlot(limiter, ctx.signal, (msg) => notify(msg));
      if (result.aborted) return;
      limiter.record();
      writeStore();
      return;
    } finally {
      state.waiting = Math.max(0, state.waiting - 1);
      const index = state.waitingQueued.indexOf(limiter.label);
      if (index >= 0) state.waitingQueued.splice(index, 1);
      refreshStatus();
    }
  });

  // 读状态码与响应头 → 触发/解除冷却
  pi.on("after_provider_response", (event, ctx) => {
    const model = ctx.model;
    if (!model) return;
    const limiter = limiterFor(model.provider, model.id);
    if (event.status === 429 || event.status === 503) {
      const retryAfter = parseRetryAfter(event.headers);
      const ms = clampCooldown(state.config, retryAfter);
      limiter.penalize(ms, `HTTP ${event.status}${retryAfter > 0 ? ` retry-after ${formatMs(retryAfter)}` : ""}`);
      writeStore();
      notify(`${limiter.label}: HTTP ${event.status}, cooling down ${formatMs(ms)}`);
      refreshStatus(ctx);
      return;
    }
    // 成功响应说明限流已解除（2xx/3xx）
    if (event.status < 400) {
      limiter.clearCooldown();
      writeStore();
      refreshStatus(ctx);
    }
  });

  // 没有其他请求时，开新 turn 之前先等冷却结束，避免「输入一条 → 立刻 429」
  pi.on("before_agent_start", async (_event, ctx) => {
    syncFromStore();
    const release = earliestRelease();
    if (!release) return;
    const delay = release - Date.now();
    if (delay <= 0) return;
    const maxWait = Math.max(
      ...[...state.limiters.values()].map((l) => l.config.maxWaitMs ?? DEFAULT_MAX_WAIT_MS),
    );
    if (delay > maxWait) return;
    ctx.ui.notify(`[provider-throttle] waiting ${formatMs(delay)} before starting (rate limit cooldown)`, "info");
    await sleep(delay, ctx.signal);
    refreshStatus(ctx);
  });

  // 兜底：响应头缺失时，从 assistant 错误消息里认出限流
  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role?: string; stopReason?: string; errorMessage?: string };
    if (message.role !== "assistant" || message.stopReason !== "error" || !message.errorMessage) return;
    const model = ctx.model;
    if (!model) return;
    const limiter = limiterFor(model.provider, model.id);
    if (cooldownFromMessage(limiter, message.errorMessage)) {
      writeStore();
      refreshStatus(ctx);
    }
  });

  pi.on("session_start", (_event, ctx) => {
    applyConfig();
    if (ctx.model) {
      state.activeModel = { provider: ctx.model.provider, id: ctx.model.id };
      state.activeQuota = limiterFor(ctx.model.provider, ctx.model.id).label;
    }
    refreshStatus(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    const model = ctx.model;
    if (!model) return;
    state.activeModel = { provider: model.provider, id: model.id };
    const limiter = limiterFor(model.provider, model.id);
    state.activeQuota = limiter.label;
    if (limiter.config.rpm) {
      const scope = limiter.label.includes("/") ? "model" : "provider (shared across models)";
      ctx.ui.notify(
        `[provider-throttle] ${limiter.label}: ${limiter.config.rpm} req/${formatMs(limiter.config.windowMs ?? 60_000)} — ${scope}`,
        "info",
      );
    }
    refreshStatus(ctx);
  });

  // --- 命令 ---

  pi.registerCommand("provider-throttle", {
    description: "Show rate-limit status per provider/model and the effective config",
    handler: async (_args, ctx) => {
      const lines: string[] = [];
      lines.push(`config: ${state.configPath ?? "none"}`);
      lines.push(`custom-provider: ${state.customProviderPath ?? "none"}`);
      lines.push(`shared state: ${state.storePath ?? "off (per-process only)"}`);
      if (!state.limiters.size) {
        lines.push("no request seen yet in this session");
      } else {
        for (const limiter of [...state.limiters.values()].sort((a, b) => a.label.localeCompare(b.label))) {
          const rule = resolveWindow(state.config, ...splitLabel(limiter.label));
          const window = limiter.config;
          const rpm = window.rpm ? `${window.rpm}/${formatMs(window.windowMs ?? 60_000)}` : "unlimited";
          const used = window.rpm ? ` used ${limiter.used()}/${window.rpm}` : "";
          const scope = limiter.label.includes("/") ? "model" : "provider";
          const cd = limiter.cooldownInfo();
          lines.push(
            `- ${limiter.label}: ${rpm}${used} [${scope}${rule.source !== "none" ? `, ${rule.source}` : ""}]` +
              (cd ? ` | cooling ${formatMs(cd.until - Date.now())} (${cd.reason})` : ""),
          );
        }
      }
      ctx.ui.notify(`[provider-throttle]\n${lines.join("\n")}`, "info");
    },
  });

  pi.registerCommand("provider-throttle-reload", {
    description: "Reload provider-throttle.json (and custom-provider.json rpm fields) without /reload",
    handler: async (_args, ctx) => {
      const loadedProblems = applyConfig();
      refreshStatus(ctx);
      const lines = [
        `config: ${state.configPath ?? "none"}`,
        `custom-provider: ${state.customProviderPath ?? "none"}`,
        ...(Object.keys(state.config.providers ?? {}).map((k) => `providers.${k}`)),
        ...(Object.keys(state.config.models ?? {}).map((k) => `models.${k}`)),
        ...loadedProblems,
      ].filter(Boolean);
      ctx.ui.notify(`[provider-throttle] reloaded\n${lines.join("\n")}`, "info");
    },
  });

  pi.registerCommand("provider-throttle-clear", {
    description: "Clear cooldowns for every provider (use when the quota reset early)",
    handler: async (_args, ctx) => {
      for (const limiter of state.limiters.values()) limiter.clearCooldown();
      writeStore();
      refreshStatus(ctx);
      ctx.ui.notify("[provider-throttle] cooldowns cleared", "info");
    },
  });
}

export type { ThrottleConfig };
