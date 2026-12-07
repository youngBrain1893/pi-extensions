/**
 * 纯逻辑：跨进程共享的限流状态文件（快照的读写与合并）
 *
 * 为什么需要：限流如果只记在进程内存里，用户关掉 pi 再开、或者同时开几个 pi，
 * 每个进程各自从 0 开始计数，加起来照样会超过上游的真实配额（实测就是 429 的来源之一）。
 * 这里把「窗口内已发出的请求时间戳」和「冷却截止时间」落到一个 JSON 文件，
 * 各进程读改写共享同一份计数。
 *
 * 设计取舍：
 *   - 用「单文件 + 轮询重读」而不是锁：跨进程锁要做陈旧锁检测，复杂度远超收益。
 *     并发写入窗口只可能是几十毫秒，代价顶多是偶尔丢一两条记录（偏保守/偏宽松各半）。
 *   - 写入采用 read-merge-write：写之前重读一次再合并，减少丢记录的概率。
 *   - 文件损坏 / 不可读时不抛错，当作空状态（限流失效好过 pi 起不来）。
 */

/** 一个配额标签的持久化快照 */
export interface PersistedQuota {
  /** 窗口内请求时间戳（ms），升序 */
  stamps: number[];
  /** 冷却截止时间戳（ms），无冷却时缺省 */
  cooldownUntil?: number;
  /** 冷却原因 */
  cooldownReason?: string;
}

export interface PersistedState {
  /** 格式版本，便于以后迁移 */
  version: 1;
  /** quota label → 快照 */
  quotas: Record<string, PersistedQuota>;
}

const MAX_STAMPS = 500;

export function emptyState(): PersistedState {
  return { version: 1, quotas: {} };
}

/** 稳妥地把磁盘内容变成 PersistedState；任何异常都退化成空状态 */
export function parseState(raw: string): PersistedState {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return emptyState();
  }
  if (typeof data !== "object" || data === null) return emptyState();
  const quotasRaw = (data as { quotas?: unknown }).quotas;
  if (typeof quotasRaw !== "object" || quotasRaw === null) return emptyState();

  const quotas: Record<string, PersistedQuota> = {};
  for (const [label, value] of Object.entries(quotasRaw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as Record<string, unknown>;
    const stamps = Array.isArray(entry.stamps)
      ? entry.stamps
          .map((s) => Number(s))
          .filter((s) => Number.isFinite(s) && s > 0)
          .sort((a, b) => a - b)
          .slice(-MAX_STAMPS)
      : [];
    const quota: PersistedQuota = { stamps };
    if (typeof entry.cooldownUntil === "number" && Number.isFinite(entry.cooldownUntil)) {
      quota.cooldownUntil = entry.cooldownUntil;
    }
    if (typeof entry.cooldownReason === "string") quota.cooldownReason = entry.cooldownReason;
    if (quota.stamps.length || quota.cooldownUntil) quotas[label] = quota;
  }
  return { version: 1, quotas };
}

/**
 * 合并两份快照（磁盘上的与内存里的）。
 * 规则：
 *   - stamps 取并集去重后排序（宁可多算一次，也不要漏算导致撞 429）
 *   - 冷却取「更晚的截止时间」，与 WindowLimiter.penalize 语义一致
 */
export function mergeStates(base: PersistedState, incoming: PersistedState): PersistedState {
  const quotas: Record<string, PersistedQuota> = { ...base.quotas };
  for (const [label, inEntry] of Object.entries(incoming.quotas)) {
    const cur = quotas[label];
    if (!cur) {
      quotas[label] = { ...inEntry, stamps: [...inEntry.stamps] };
      continue;
    }
    const stamps = [...new Set([...cur.stamps, ...inEntry.stamps])].sort((a, b) => a - b).slice(-MAX_STAMPS);
    const untilA = cur.cooldownUntil ?? 0;
    const untilB = inEntry.cooldownUntil ?? 0;
    const merged: PersistedQuota = { stamps };
    if (untilA || untilB) {
      merged.cooldownUntil = Math.max(untilA, untilB);
      merged.cooldownReason = untilB >= untilA ? inEntry.cooldownReason : cur.cooldownReason;
    }
    quotas[label] = merged;
  }
  return { version: 1, quotas };
}

/** 序列化时丢掉已过期的时间戳，避免文件无限增长 */
export function compactState(
  state: PersistedState,
  expiryFor: (label: string) => number,
  now = Date.now(),
): PersistedState {
  const quotas: Record<string, PersistedQuota> = {};
  for (const [label, entry] of Object.entries(state.quotas)) {
    const cutoff = now - Math.max(1, expiryFor(label));
    const stamps = entry.stamps.filter((s) => s > cutoff);
    const cooldownUntil = entry.cooldownUntil && entry.cooldownUntil > now ? entry.cooldownUntil : undefined;
    if (!stamps.length && !cooldownUntil) continue;
    const compacted: PersistedQuota = { stamps };
    if (cooldownUntil) {
      compacted.cooldownUntil = cooldownUntil;
      if (entry.cooldownReason) compacted.cooldownReason = entry.cooldownReason;
    }
    quotas[label] = compacted;
  }
  return { version: 1, quotas };
}
