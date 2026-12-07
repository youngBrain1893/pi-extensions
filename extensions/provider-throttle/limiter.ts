/**
 * 纯逻辑：滑动窗口 RPM 限流 + 429 冷却（不做任何 IO，便于单测）
 */

export interface WindowConfig {
  /** 每分钟允许的请求数；<=0 或缺省表示不限流 */
  rpm?: number;
  /** 窗口长度，默认 60000 */
  windowMs?: number;
  /** 触发限流时的最大等待毫秒数，超出则直接放行（避免卡死用户），默认 90000 */
  maxWaitMs?: number;
}

export interface CooldownState {
  /** 冷却结束时间戳（ms） */
  until: number;
  /** 冷却原因，便于 /provider-throttle 展示 */
  reason: string;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_WAIT_MS = 90_000;

export class WindowLimiter {
  private readonly stamps: number[] = [];
  private cooldown: CooldownState | null = null;

  constructor(
    readonly label: string,
    private cfg: WindowConfig,
  ) {}

  setConfig(cfg: WindowConfig): void {
    this.cfg = cfg;
    this.prune(Date.now());
  }

  get config(): WindowConfig {
    return this.cfg;
  }

  /** 精确匹配 provider/model 时使用（models 表支持 "*" 通配） */
  matches(spec: string): boolean {
    return matchSpec(spec, this.label);
  }

  /** 当前窗口内已占用名额（不含已过期） */
  used(now = Date.now()): number {
    this.prune(now);
    return this.stamps.length;
  }

  /** 距离可以再发一个请求还有多久（0 = 立即可发） */
  delayUntilSlot(now = Date.now()): number {
    const rpm = this.cfg.rpm ?? 0;
    const windowMs = this.cfg.windowMs ?? DEFAULT_WINDOW_MS;
    const cd = this.cooldownDelay(now);
    if (rpm <= 0) return cd;
    this.prune(now);
    if (this.stamps.length < rpm) return cd;
    // 要让窗口里降到 rpm-1 个，最早的那次记录必须滚出窗口（需要严格晚于它 + windowMs）
    const need = this.stamps.length - rpm + 1;
    const target = this.stamps[need - 1] ?? this.stamps[this.stamps.length - 1];
    return Math.max(cd, Math.max(1, target + windowMs - now));
  }

  cooldownDelay(now = Date.now()): number {
    if (!this.cooldown) return 0;
    const left = this.cooldown.until - now;
    if (left <= 0) {
      this.cooldown = null;
      return 0;
    }
    return left;
  }

  cooldownInfo(now = Date.now()): CooldownState | null {
    return this.cooldownDelay(now) > 0 ? this.cooldown : null;
  }

  /** 记录一次实际发出的请求 */
  record(now = Date.now()): void {
    this.prune(now);
    this.stamps.push(now);
  }

  /** 收到 429/503 时进入冷却 */
  penalize(ms: number, reason: string, now = Date.now()): void {
    const until = now + Math.max(0, ms);
    if (!this.cooldown || until > this.cooldown.until) {
      this.cooldown = { until, reason };
    }
  }

  /** 请求成功后清零冷却 */
  clearCooldown(): void {
    this.cooldown = null;
  }

  /** 导出快照（持久化到磁盘，跨进程共享） */
  snapshot(now = Date.now()): { stamps: number[]; cooldownUntil?: number; cooldownReason?: string } {
    this.prune(now);
    const out: { stamps: number[]; cooldownUntil?: number; cooldownReason?: string } = { stamps: [...this.stamps] };
    const info = this.cooldownInfo(now);
    if (info) {
      out.cooldownUntil = info.until;
      out.cooldownReason = info.reason;
    }
    return out;
  }

  /**
   * 从磁盘快照恢复（启动时 / 每个请求前同步）。
   * 采用「并集」而不是覆盖：另一个进程可能刚写入记录，覆盖会丢计数。
   */
  restore(stamps: number[], cooldown?: { until: number; reason?: string }, now = Date.now()): void {
    const windowMs = this.cfg.windowMs ?? DEFAULT_WINDOW_MS;
    const cutoff = now - windowMs;
    const incoming = stamps.filter((s) => Number.isFinite(s) && s > cutoff);
    if (incoming.length) {
      const merged = [...new Set([...this.stamps, ...incoming])].sort((a, b) => a - b);
      this.stamps.length = 0;
      this.stamps.push(...merged);
    }
    this.prune(now);
    if (cooldown && cooldown.until > now) {
      this.penalize(cooldown.until - now, cooldown.reason ?? "shared cooldown", now);
    }
  }

  private prune(now: number): void {
    const windowMs = this.cfg.windowMs ?? DEFAULT_WINDOW_MS;
    // 保留时间戳 > cutoff 的记录：位于窗口起点（now - windowMs）的那次记录已经算过期，
    // 否则恰好间隔一个窗口的两次请求会被算成「窗口内 2 次」。
    const cutoff = now - windowMs;
    let drop = 0;
    while (drop < this.stamps.length && this.stamps[drop] <= cutoff) drop++;
    if (drop > 0) this.stamps.splice(0, drop);
  }
}

/** 通配匹配：`*` 匹配任意字符序列（含 `/`） */
export function matchSpec(pattern: string, value: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(value);
}

/** 解析 Retry-After / retry-after-ms / x-ratelimit-reset-* 等头，返回毫秒 */
export function parseRetryAfter(headers: Record<string, string> | undefined, now = Date.now()): number {
  if (!headers) return 0;
  const get = (name: string): string | undefined => {
    const direct = headers[name];
    if (direct !== undefined) return direct;
    const lower = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) return headers[key];
    }
    return undefined;
  };
  const numeric = (name: string): number | undefined => {
    const raw = get(name);
    if (raw === undefined) return undefined;
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) ? value : undefined;
  };

  const ms = numeric("retry-after-ms");
  if (ms !== undefined) return Math.max(0, ms);

  const raw = get("retry-after");
  if (raw !== undefined) {
    const seconds = Number.parseFloat(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }

  for (const name of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const rawReset = get(name);
    if (!rawReset) continue;
    const parsed = parseDuration(rawReset);
    if (parsed !== undefined) return parsed;
  }

  const reset = numeric("x-ratelimit-reset");
  if (reset !== undefined) {
    // 可能是 epoch 秒，也可能是「还剩多少秒」
    const delta = reset > 1e12 ? reset - now : reset > 1e9 ? reset * 1000 - now : reset * 1000;
    if (Number.isFinite(delta) && delta > 0 && delta < 24 * 3600_000) return delta;
  }
  return 0;
}

/** "1s" / "6m0s" / "120ms" / "1h2m3s" -> ms */
export function parseDuration(raw: string): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const plain = Number.parseFloat(text);
  if (Number.isFinite(plain) && /^\d+(\.\d+)?$/.test(text)) return plain * 1000;
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let total = 0;
  let matched = false;
  for (const m of text.matchAll(re)) {
    matched = true;
    const value = Number.parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    total += unit === "ms" ? value : unit === "s" ? value * 1000 : unit === "m" ? value * 60_000 : value * 3_600_000;
  }
  return matched ? total : undefined;
}

/** 把毫秒格式化成便于阅读的时长 */
export function formatMs(ms: number): string {
  if (ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const total = Math.ceil(ms / 1000);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes}m${seconds}s` : `${minutes}m`;
}
