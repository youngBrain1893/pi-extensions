# custom-provider 扩展

为 pi 配置自定义中转站 / API 代理服务（one-api、new-api、自建网关、OpenAI/Anthropic 兼容服务等）。

> 本目录是 [`pi-custom-provider`](../../) 仓库的一部分：安装方式、跨设备同步见
> [仓库 README](../../)。目录在 pi 里的实际路径是 `~/.pi/agent/extensions/custom-provider/`
> （由仓库的 `install.sh` 软链或拷贝过去）。

## 快速开始

1. 在**启动 pi 的目录**（项目根目录）创建 `custom-provider.json`，参考
   [custom-provider.example.json](./custom-provider.example.json)。
2. 设置 API Key 环境变量（或直接在 `apiKey` 字段写死）。
3. 启动 pi（或 `/reload`），用 `/model` 选择新注册的模型。

配置查找顺序（第一个找到的文件生效）：

| 优先级 | 路径 |
|--------|------|
| 1 | `$PI_CUSTOM_PROVIDER_CONFIG` 环境变量指定的路径 |
| 2 | `./custom-provider.json`（启动 pi 的当前工作目录） |
| 3 | `~/.pi/agent/custom-provider.json`（全局兜底） |

## 配置结构

```jsonc
{
  "providers": [
    {
      // provider 唯一标识（必须）
      "id": "my-relay",
      // 显示名称
      "name": "我的中转站",
      // API 端点（必须）
      "baseUrl": "https://api.your-relay.com/v1",
      // API Key：支持 $ENV / ${ENV} / !command / 字面量（pi 负责解析）
      "apiKey": "$MY_RELAY_API_KEY",
      // 流式 API 类型，默认 "openai-completions"
      // 可选：anthropic-messages / openai-completions / openai-responses /
      //       mistral-conversations / google-generative-ai / ...（详见 pi 文档 custom-provider.md）
      "api": "openai-completions",
      // 自定义请求头（值同样支持 $ENV 语法）
      "headers": { "X-Custom-Header": "value" },
      // true 或 "/v1/models"：启动时 / /custom-provider-sync 时从服务端拉取最新模型列表，
      // 直接更新该 provider 的 models 并写回本地配置文件（与显式定义的 models 合并，同 id 以显式定义为准）
      "fetchModels": true,
      // 每分钟最多请求数（由配套的 provider-throttle 扩展执行限流）
      "rpm": 8,
      "windowMs": 60000,
      "maxWaitMs": 90000,
      // fetchModels 时服务端未返回上下文/最大输出的默认值
      "defaultContextWindow": 128000,
      "defaultMaxTokens": 4096,
      // 显式定义模型（可多个）
      "models": [
        {
          "id": "gpt-4o",
          "name": "GPT-4o",
          "reasoning": false,                 // 是否支持深度思考
          "input": ["text", "image"],
          "cost": { "input": 2.5, "output": 10, "cacheRead": 1.25, "cacheWrite": 2.5 },
          "contextWindow": 128000,
          "maxTokens": 4096
        }
      ]
    }
  ]
}
```

### 字段说明

- **provider 级**：`id`(必填)、`baseUrl`(必填)、`name`、`apiKey`、`api`、`authHeader`、`headers`、`models`、`fetchModels`、`defaultContextWindow`、`defaultMaxTokens`、`rpm`、`windowMs`、`maxWaitMs`。
- **model 级**：`id`(必填)、`name`、`api`、`baseUrl`、`reasoning`、`thinkingLevelMap`、`input`、`cost`、`contextWindow`、`maxTokens`、`headers`、`compat`。除 `id` 外均有默认值（cost 默认 0，contextWindow 默认 128000，maxTokens 默认 4096，reasoning 默认 false）。
- **apiKey 语法**（与 pi `models.json` 一致）：`$ENV_VAR` / `${ENV_VAR}` 读取环境变量，`$$` 输出字面量 `$`，`$!` 输出字面量 `!`，`!command` 执行命令取输出。

## 命令

| 命令 | 作用 |
|------|------|
| `/custom-provider` | 查看配置文件路径、已注册的 provider 及模型列表 |
| `/custom-provider-reload` | 重新读取 `./custom-provider.json` 并热更新（不访问网络） |
| `/custom-provider-test` | 逐个测试 provider 的连通性与鉴权（GET `{baseUrl}/models`），用于排查 401/403/404 |
| `/custom-provider-sync` | 刷新各 provider 的远端模型列表 → 写回本地配置 → 热更新注册（手动触发） |
| `/custom-provider-add <需求>` | 用自然语言加/改 provider、模型、rpm，**配置由 agent 代写** |

## 让 agent 代写配置：/custom-provider-add

「加个中转站 / 加个模型 / 给某个模型限流」这类需求手写 JSON 容易漏字段，
`/custom-provider-add` 把需求连同当前状态、schema 速查表、写入规则打包成一段提示词交给 agent，
由 agent 改完配置文件，本扩展再自动热重载：

```
/custom-provider-add 加一个中转站 https://relay.example.com/v1，OpenAI 兼容，限流 8 次/分
/custom-provider-add 给 relay-x 加模型 gemini-3.8-flash，每分钟限 3 次
/custom-provider-add 把 my-relay 的 rpm 改成 12
```

流程：

1. 定位两个配置文件（`custom-provider.json` / `provider-throttle.json`，按各自的查找顺序）；
2. 读取当前配置并**脱敏**（`apiKey` 等只认 `$ENV` / `!command` 引用，字面 key 一律 `<redacted>`）；
3. 组装提示词：需求原文 + 当前 provider 摘要 + schema 速查表 + 限流归属规则；
4. `pi.sendUserMessage()` 起一个 turn，agent 按规则写配置（严格 JSON、保留 `//` 注释键、
   不动其它条目的 key/headers）；
5. `agent_settled` 后按文件 mtime 判断是否真写了：写了就热重载，
   若 `provider-throttle.json` 也变了则转交 `/provider-throttle-reload`。

目标文件规则（重要）：**改当前生效的那份配置**。查找顺序是「第一个找到的生效」，
所以项目级文件存在时会完全遮盖全局兜底——本命令不会去新建一个只含个别 provider 的项目级文件
（那会让你在这个项目里丢掉其它全部 provider）。只有两个位置都没有配置文件时，才在启动目录新建。

> 实测（RPC 模式 + `stepfun-ai/step-5-preview`）：agent 读配置 → `edit` 增量加模型 → 新建
> `provider-throttle.json` 写 model 级限流 → 扩展自动重载（`registered provider ... 2 model(s)`）
> → 自动转交 `/provider-throttle-reload`，三步通知齐全。

其它行为：

- **不会访问网络**；agent 只改本地配置文件。
- 配置文件被写坏（JSON 语法错）时，重载失败会提示，不会让 pi 崩掉。
- session 被替换 / `/reload` 之后延后执行的提示与重载都做了容错（pi 的旧 ctx 会抛 stale 错）。
- agent 什么都没改时不重载、不报错，安静放弃（最多重试 6 次，约 13 秒）。

限流写在哪一级，agent 按规则决定：

| 需求说法 | 写到哪 |
|----------|--------|
| “限流 8 次/分”（没说模型） | provider 条目上的 `rpm`（可选 `windowMs`/`maxWaitMs`） |
| “给某模型限 3 次/分” | `provider-throttle.json` 的 `models` 表，key 为 `<providerId>/<modelId>` |

不带参数执行 `/custom-provider-add` 会打印用法。
提示词与实现细节见 [`add.ts`](./add.ts)，测试见 [`test/`](./test)。

## 模型列表刷新（/custom-provider-sync 手动触发）

对配置中开启了 `fetchModels` 的 provider，执行 `/custom-provider-sync` 时：

1. 请求该中转站的 `GET {baseUrl}/models` 拉取最新模型列表；
2. 与显式定义的 `models` 合并（**同 id 以显式定义为准**）；
3. 把合并结果**写回本地 `custom-provider.json` 中该 provider 的 `models` 字段**（原子写入，内容无变化则跳过）；
4. 按最新列表重新注册 provider。

这样中转站新增/下架模型时，执行一次 `/custom-provider-sync` 即可直接同步本地配置和已注册的 providers。

> **默认启动时不拉取**：启动时仅使用本地配置文件，不访问网络，保证离线可用、启动快速。需要更新时手动执行 `/custom-provider-sync`。

行为细节：
- 拉取成功的模型会带上 `"fetched": true` 标记写回本地文件；下次刷新时这些模型会被远端最新结果**整体替换**，始终跟踪远端。
- 想让某个模型固定住（不被远端覆盖）、或给它自定义 cost/reasoning 等参数：把它的 `fetched` 标记删掉（或直接手动定义同 id 模型），即为显式定义，**优先保留**。
- 单个 provider 拉取失败（网络错误 / 401 / 非 2xx）：保留其现有 models 继续使用，只打印警告，不影响其它 provider，也不会破坏本地文件。

## 限流（配合 provider-throttle 扩展）

provider 条目可加三个限流字段，由 [`provider-throttle`](../provider-throttle/) 扩展读取并执行：

| 字段 | 默认 | 说明 |
|------|------|------|
| `rpm` | 不限 | 每分钟最多请求数 |
| `windowMs` | 60000 | 窗口长度 |
| `maxWaitMs` | 90000 | 单次最多等待多久，超时直接放行 |

只装本扩展不装 `provider-throttle` 时，这三个字段仅作记录，**不会生效**；
`/custom-provider` 会把它们显示为 `[8 req/60s]` 便于核对。
需要 model 级限流时请用 `provider-throttle.json` 的 `models` 表。

## 常见场景

**纯 OpenAI 兼容中转站（new-api / one-api 等）**：`api: "openai-completions"` + `fetchModels: true` 即可自动发现模型。

**Claude 中转**：`api: "anthropic-messages"`，并显式定义 Claude 模型（带 `reasoning: true` 和 `thinkingLevelMap` 可按需配置）。

**按项目隔离配置**：不同项目各自放一个 `custom-provider.json`，互不影响；全局兜底配置放在 `~/.pi/agent/custom-provider.json`。

## 卸载

如果是 `install.sh` 装的：`./install.sh --uninstall`；如果是手动软链，删掉
`~/.pi/agent/extensions/custom-provider` 这个链接即可，不影响其他配置。
