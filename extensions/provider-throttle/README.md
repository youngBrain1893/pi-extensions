# provider-throttle 扩展

按 **provider / model 维度**做 RPM 限流，并把上游返回的 429 反馈成后续请求的冷却时间。
目的是让订阅型 / 中转站 provider 不再「连着撞 429」。

配套扩展：[`custom-provider`](../custom-provider/)（同一个仓库，见 [仓库 README](../../)）。
本扩展会读取 `custom-provider.json` 里每个 provider 的 `rpm` / `windowMs` / `maxWaitMs` 字段，
所以两个扩展装在一起时，限流配置可以和 provider 配置放在同一个文件里。
另外，`/custom-provider-add <需求>` 可以由 agent 一并写好本扩展的 `models` 表
（详见 custom-provider 的同名章节）。

## 快速开始

1. 在**启动 pi 的目录**创建 `provider-throttle.json`，参考
   [provider-throttle.example.json](./provider-throttle.example.json)；或
2. 直接在 `custom-provider.json` 里给 provider 加 `"rpm": 8`。

```bash
/reload        # 或重启 pi
/provider-throttle          # 查看每个 provider/model 的窗口占用与冷却
```

配置查找顺序（第一个找到的文件生效）：

| 优先级 | 路径 |
|--------|------|
| 1 | `$PI_PROVIDER_THROTTLE_CONFIG` 指定的路径 |
| 2 | `./provider-throttle.json`（启动 pi 的当前工作目录） |
| 3 | `~/.pi/agent/provider-throttle.json` |
| 4 | `custom-provider.json` 里各 provider 的 `rpm` 字段（总是作为兜底读取） |

## 配置

```jsonc
{
  "default":      { "rpm": 60 },                                  // 兜底
  "providers":    { "codex101-hc-0.25": { "rpm": 8 },             // 按 provider
                    "codex101-*": { "rpm": 10 } },                //   支持 * 通配
  "models":       { "codex101-gemini/gemini-3.8-flash-high": {      // 按 provider/model
                      "rpm": 3, "maxWaitMs": 60000 } },           //   优先级最高
  "fallbackCooldownMs": 30000,   // 429 但无 Retry-After 时的默认冷却
  "maxCooldownMs": 300000,       // 冷却上限
  "status": true                 // footer 显示倒计时
}
```

每个限流窗口支持三个字段：

| 字段 | 默认 | 说明 |
|------|------|------|
| `rpm` | 不限 | 每分钟最多请求数。`0` 或缺省 = 该 provider/model 不限流 |
| `windowMs` | `60000` | 窗口长度。想按「每小时」限流就写 `3600000` 配合合适的 `rpm` |
| `maxWaitMs` | `90000` | 单次限流最多等待多久；**超限直接放行**，宁可撞一次 429 也不把用户卡住 |

匹配优先级：`models` 精确 → `models` 通配 → `providers` 精确 → `providers` 通配 →
`custom-provider.json` 的 `rpm` → `default`。`/provider-throttle` 会打印实际命中的来源
（如 `[models:codex101-gemini/gemini-3.8-flash-high]`）。

### 配额作用域（重要）

限流窗口按 **作用域** 划分，不是一律按模型拆：

| 规则位置 | 作用域 | limiter 标签 | 含义 |
|---|---|---|---|
| `models` 表 | model | `provider/model` | 该模型独占一份配额 |
| `providers` 表 | **provider** | `provider` | **同一 provider 的所有模型共享一份配额** |
| `default` | **provider** | `provider` | 同上 |
| `custom-provider.json` 的 `rpm` | **provider** | `provider` | 同上（字段写在 provider 条目上） |

也就是说 `providers: { "relay": { "rpm": 8 } }` 表示**整个 relay 账号**每分钟只有 8 次，
不是在 relay 的每个模型上各给 8 次。需要给某个模型单独限额时用 `models` 表。

```jsonc
{
  "providers": { "relay": { "rpm": 8 } },              // relay 全部模型共用 8/分钟
  "models":    { "relay/heavy": { "rpm": 2 } }         // relay/heavy 额外独占 2/分钟
}
```

### 跨进程共享

计数默认**写入文件共享**，不只是进程内存：

- 状态文件：`~/.pi/agent/provider-throttle-state.json`
  （可用 `$PI_PROVIDER_THROTTLE_STATE` 改路径，或设 `off` 关闭）
- 写入时机：每次真正发出请求后、以及 429 冷却建立/清除时
- 读取时机：`session_start`、`before_agent_start`、以及**每次发请求前**（同步其他进程的占用）
- 合并策略：时间戳并集去重、冷却取更晚的截止时间——宁可多算一次，也不要漏算
- 并发写用 read-merge-write，不做跨进程锁（陈旧锁检测的复杂度远超收益；极端情况只丢一两条记录）

效果：关掉 pi 再开、或同时开几个 pi / 后台 agent，共享同一份配额。
设 `"shared": false` 可退回进程内计数（测试或隔离场景用）。

> 多个进程同时在飞时的等待可能收敛得慢一些（各自基于发请求前的快照算 delay），
> 但只要 `rpm` 不低于真实配额，就不会互相挤压出 429。

### footer 定时器与 stale ctx

footer 刷新是定时器驱动的，而捕获的 `ctx` 在 session 被替换 / `/reload` 之后会抛
"This extension ctx is stale"。早期版本在这里抛异常会把整个 pi 进程带崩
（`pi -p` 起 turn 的实测事故），现在所有对捕获 ctx 的 UI 访问都包了容错：
失败就停表并丢掉旧 ctx，等下一个事件带回新 ctx 再恢复显示。
回归测试见 `test/hooks.test.mjs` 末尾的 stale-ctx 段。

## 具体做了什么

1. **预防（滑动窗口）**：每次真正发请求前记一次账；窗口内已满 `rpm` 就先等最早的记录
   滚出窗口。等待过程中每 1 秒复查一次，用户随时可以 `Esc` 中断。
2. **自适应（429 冷却）**：收到 429 / 503 时读取响应头，把该 provider/model 冷却一段时间，
   冷却期内的请求统一排队，不再逐个撞墙。读取的顺序：
   `retry-after-ms` → `retry-after`（秒或 HTTP 日期）→ `x-ratelimit-reset-requests` /
   `x-ratelimit-reset-tokens`（`1s` / `6m0s` 这类格式）→ `x-ratelimit-reset`；
   都没有则用 `fallbackCooldownMs`。
3. **开新 turn 前等待**：只有 1 个请求冷却时，`before_provider_request` 已经足够；
   但用户「输入一条 → 立刻发」时，pi 会先走 `before_agent_start`，这里也等一次，
   避免撞完 429 还要再等 retry。

## 可用的 hook 与取舍

实现前逐个试过 pi 在 provider 请求链路上暴露的 hook：

| Hook | 能拿到 | 是否采用 | 原因 |
|------|--------|----------|------|
| `before_provider_request` | 序列化后的 payload | ✅ 核心 | 每次真实请求前触发一次（**重试也会重新触发**），是唯一的「放行闸门」。在这里 await 等待即可拦住请求 |
| `after_provider_response` | `status` + 响应头 | ✅ 核心 | 唯一能拿到 429 状态码与 `retry-after` 的地方；头可用性取决于 provider 实现 |
| `before_agent_start` | turn 起点 | ✅ 辅助 | 在「没有请求在飞」的场景（用户新输入）先等冷却结束 |
| `message_end` | assistant 消息 | ✅ 兜底 | 部分 provider 不暴露响应头，此时从 `errorMessage` 里认 `429 / rate limit / quota` |
| `session_start` / `model_select` | — | ✅ 状态 | 重载配置、刷新 footer、切模型时提示限额 |
| `before_provider_headers` | 请求头 | ❌ | 只能改头，不能拦请求；且重试复用同一份头，不能当闸门 |
| `provider_stream_event` | 每个流事件 | ❌ | 太晚（响应已开始流式输出），无法预防 429 |
| `cache_warming_decision` | 缓存预热决策 | ✅ 间接 | 返回 `{action:"stop"}` 可停掉预热请求——但本扩展不改它的行为，只是提醒：**prompt 缓存预热也占 rpm 配额**，限流很严时建议在 settings 里关掉缓存预热 |
| `registerProvider` + 自定义 `streamSimple` | 完整请求 | ❌ | 能精确控制，但要自己实现整套流式协议，破坏 `models.json` 覆盖与内置 API 行为，收益不匹配 |
| `retry.provider.maxRetries` 设置 | — | ❌ | pi 的 provider 级重试在 HTTP 层，扩展拿不到闸门；且官方建议保持 0，让 pi 把额度错误交给上层处理 |

### 实测发现的交互行为（重要）

用 mock provider 强制 429 + `retry-after: 2` 实测，请求时间线是：

```
t=3.2s   第 1 次请求 → 429          扩展记录冷却 2s
t=6.2s   第 2 次请求（pi 内部 retry）扩展按 2s 冷却放行 → 仍 429
t=63.2s  …                       扩展已用 fallback 冷却 30s + 窗口 60s 拦到 53s
```

结论：

- `before_provider_request` **确实能拦住 pi 的自动重试**（重试也会经过这个 hook），
  所以预防是有效的；
- 但冷却时长取的是「服务端值」和「窗口剩余」的**较大值**。如果 `rpm` 设得很小
  （例如 1 次/分钟），一次 429 之后的等待会由窗口决定，可能长达一分钟。
  想要「撞到 429 后快速重试」请把 `windowMs` 调小，或让 `rpm` 不要低于你的实际并发需求；
- 反过来，**不要把 `rpm` 设得比当前订阅的真实上限还低**，否则会出现上面这种「自己把自己锁住」
  的情况——`maxWaitMs`（默认 90s）是最后的兜底，超时后放行。

### 已知限制

- 跨进程共享是「发请求前读快照 + 发完后写回」，不是实时锁：多个 pi 同时启动的第一波请求
  可能都看到同一个旧快照而同时放行（窗口内最多超出一个请求）。要完全严格需要外部网关。
- 状态文件损坏时退化为「不限流」而不是报错（`parseState` 对外层做容错），
  宁可偶尔漏算也不让 pi 起不来。
- 429 冷却记在**配额标签**上：provider 级规则下，一个模型撞到 429 会让整个 provider 冷却，
  这是故意的——配额通常是 provider 账号级的。
- 响应头可用性取决于 provider 实现：`google-generative-ai`、部分中转站的
  `openai-completions` 可能不返回 `retry-after`，此时靠 `fallbackCooldownMs`。

## 命令

| 命令 | 作用 |
|------|------|
| `/provider-throttle` | 列出每个 provider/model 的窗口占用、冷却剩余、命中的配置来源 |
| `/provider-throttle-reload` | 重新读取配置文件（不必 `/reload`），已存在的窗口计数保留 |
| `/provider-throttle-clear` | 立刻清除所有冷却（额度提前恢复时用） |

footer 常驻展示两件事：**当前 RPM 用量** + **是否进入 limit 等待**。

```
⇄ 1/3 rpm                        ← 正常（已用/上限）
⇄ 3/3 rpm · ⏳ full 42s          ← 窗口已满，下一请求要等（倒计时每秒递减）
⇄ 3/3 rpm · ⏳ wait 42s (2 queued) ← 请求正卡在等名额，显示还剩多久
⇄ 3/3 rpm · ⏳ cool 12s          ← 429 冷却中（冷却的是其他 provider 时带标签）
```

等待状态优先级：正在等名额（`wait`，含冷却时间）> 冷却（`cool`）> 窗口已满（`full`）。
等待/冷却结束后自动回到纯用量展示；当前配额 `rpm` 为 0 / 未限流时整块隐藏。

## 与 custom-provider 配合

`custom-provider.json` 的 provider 条目支持这三个额外字段（由 `custom-provider` 扩展解析、
`provider-throttle` 执行）：

```jsonc
{
  "id": "codex101-hc-0.25",
  "baseUrl": "https://codex101.cf-cdn.site/v1",
  "apiKey": "$CODEX101_KEY",
  "rpm": 8,             // 每分钟最多 8 次
  "windowMs": 60000,    // 可选
  "maxWaitMs": 90000,   // 可选
  "models": [ ... ]
}
```

注意：`custom-provider.json` 里只有 provider 级 `rpm`；需要 model 级限流时请用
`provider-throttle.json` 的 `models` 表（两处同时存在时以 `provider-throttle.json` 为准）。

## 装/卸

本扩展是一个目录（`index.ts` + `config.ts` / `limiter.ts` / `store.ts` 三个纯逻辑模块），
pi 自动发现，无需在 `settings.json` 注册。安装方式见 [仓库 README](../../)
（`install.sh` 软链/拷贝到 `~/.pi/agent/extensions/provider-throttle/`）；
删除该目录即可完全卸载。

## 测试

```bash
node test/run.mjs
```

- `test/limiter-window.test.mjs`：配置匹配（精确 / 通配 / default）、`Retry-After` 解析、`clampCooldown`
- `test/limiter-sliding.test.mjs`：滑动窗口计数与放行时机
- `test/limiter-cooldown.test.mjs`：429 冷却（取最长、可清除、可无窗口生效）
- `test/budget.test.mjs`：等待预算（不能被自动重试重置、`maxWaitMs` 生效）
- `test/scope-shared.test.mjs`：配额作用域（provider 级共享 vs model 级独占）+ 跨进程继承已用量
- `test/hooks.test.mjs`：用假 pi API 驱动 `index.ts`，验证 hook 注册、限流、footer、命令、`message_end` 兜底

这批测试实际捕获了 4 个真实缺陷：

1. `clearCooldownIfExpired` 未定义（重载配置时抛错）；
2. footer 面对排队请求时缺少 label 文案；
3. `sleep` 的定时器被 `unref()`，导致只剩等待定时器时事件循环退出、等待静默失效；
4. `maxWaitMs` 与整个窗口 `delay` 比较，导致小 `maxWaitMs` 永远立即放弃；
5. provider 级规则被拆成每模型一份配额（限额被乘以模型数）；
6. 恢复共享状态时纯 provider 标签按 `provider/model` 误拆，丢失 `rpm`/`maxWaitMs`。

纯逻辑模块（`limiter.ts` / `config.ts`）不依赖 pi，测试直接通过 jiti 加载 TypeScript。
jiti 路径默认借用 pi 自带的副本，可用 `PI_JITI_PATH` 覆盖。

另有一次真实 pi + mock provider 的端到端验证（见上文「实测发现的交互行为」），
它确认了 `before_provider_request` 能拦住 pi 自身的自动重试。
