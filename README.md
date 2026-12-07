# pi-custom-provider

两个 [pi](https://github.com/earendil-works/pi) 扩展，打包在一个仓库里，方便跨设备同步：

| 扩展 | 干什么 |
|------|--------|
| [`custom-provider`](extensions/custom-provider/) | 从 `custom-provider.json` 注册自定义中转站 / API 代理（one-api、new-api、自建网关、OpenAI/Anthropic 兼容服务），支持模型列表自动发现与手动刷新 |
| [`provider-throttle`](extensions/provider-throttle/) | 按 provider / model 维度做 RPM 限流，把上游 429/Retry-After 反馈成冷却时间，跨进程共享配额，footer 常驻显示用量 |

两个扩展是配套的：provider 条目上的 `rpm` / `windowMs` / `maxWaitMs` 由 `custom-provider` 解析展示，由
`provider-throttle` 真正执行；model 级限流写在 `provider-throttle.json` 的 `models` 表。

## 安装

```bash
git clone <你的仓库地址> ~/src/pi-custom-provider   # 或放在任何顺手的位置
cd ~/src/pi-custom-provider
./install.sh            # 软链到 ~/.pi/agent/extensions/（默认，仓库即真源）
```

然后重启 pi 或执行 `/reload`。其它选项：

```bash
./install.sh --copy       # 拷贝安装（仓库与安装副本独立）
./install.sh --status     # 查看当前安装的是软链还是拷贝、是否与仓库一致
./install.sh --uninstall  # 卸载（只删安装目标，不动仓库）
```

pi 通过目录名自动发现 `~/.pi/agent/extensions/<name>/`，**不需要**在 `settings.json` 里注册。

> macOS 注意：如果仓库放在 `~/Desktop` 且开了 iCloud 云盘桌面优化，文件可能被「按需下载」，
> 软链会间歇性失效。那种环境用 `./install.sh --copy`，改完代码再跑一次同步。

## 快速开始

1. 在启动 pi 的目录按示例写配置（也可以放在全局兜底路径）：

```bash
cp extensions/custom-provider/custom-provider.example.json ./custom-provider.json
# 编辑：填 baseUrl、apiKey 用 $ENV_VAR 引用形式、可加 "rpm": 8
```

2. 不需要手写 JSON 的话，直接用子命令让 agent 代写：

```text
/custom-provider-add 加一个中转站 https://relay.example.com/v1，OpenAI 兼容，限流 8 次/分
/custom-provider-add 给 relay-x 加模型 gemini-3.8-flash，每分钟限 3 次
```

扩展会把当前状态（脱敏）、schema 速查表、限流归属规则打包给 agent，agent 改完配置后自动热重载。
详见 [custom-provider README 的同名章节](extensions/custom-provider/README.md#让-agent-代写配置custom-provider-add)。

3. 常用命令：

| 命令 | 作用 |
|------|------|
| `/custom-provider` | 查看已注册的 provider / 模型 |
| `/custom-provider-add <需求>` | agent 代写：加/改 provider、模型、rpm |
| `/custom-provider-reload` | 重读配置热更新（不访问网络） |
| `/custom-provider-test` | 逐个测试连通性与鉴权（`GET {baseUrl}/models`） |
| `/custom-provider-sync` | 从远端刷新模型列表并写回本地配置 |
| `/provider-throttle` | 查看每个 provider/model 的窗口占用与冷却 |
| `/provider-throttle-reload` / `-clear` | 重读限流配置 / 立刻清除全部冷却 |

## 换设备 / 跨设备同步

仓库里**只有扩展代码**（`index.ts` 等 + 示例配置 + 测试）。下列文件是每台机器/每个项目本地的，
被 `.gitignore` 挡住，不会进仓库——换设备后另行准备：

```text
./custom-provider.json          项目级配置（含中转站地址；apiKey 用 $ENV / !command 引用）
./provider-throttle.json        项目级限流配置
~/.pi/agent/custom-provider.json        全局兜底配置
~/.pi/agent/provider-throttle.json      全局兜底限流配置
~/.pi/agent/provider-throttle-state.json  运行期状态（自动生成）
```

```bash
# 新设备
git clone <仓库地址> && cd pi-custom-provider && ./install.sh
# 之后更新
git pull && ./install.sh        # 软链模式其实 pull 完就生效，--copy 模式才需要重跑
```

安全约定：
- `apiKey` 一律写成 `$ENV_VAR`（或 `!command`）引用，不要把明文 key 写进任何会进仓库的文件；
- `custom-provider.example.json` / `provider-throttle.example.json` 只能是占位值；
- `/custom-provider-add` 的提示词会脱敏（字面 key → `<redacted>`），但 agent 输出到对话里的内容仍建议自己过目。

## 测试

```bash
cd extensions/custom-provider && node test/run.mjs
cd extensions/provider-throttle && node test/run.mjs
```

纯逻辑模块不依赖 pi，测试通过 jiti 加载 TypeScript 直接跑；`custom-provider/test/index.test.mjs`
用一个假 pi API 驱动真实 `index.ts`，覆盖注册、`/custom-provider-add` 全流程（提示词内容、
agent 写完后的自动热重载、throttle 命令转交、重试放弃）。
jiti 路径默认借用 pi 自带的副本，可用 `PI_JITI_PATH` 覆盖。

## 目录结构

```text
extensions/
├── custom-provider/        # index.ts + add.ts + types.ts（/custom-provider-add 的纯逻辑）
│   ├── README.md
│   ├── custom-provider.example.json
│   └── test/
└── provider-throttle/      # index.ts + config.ts / limiter.ts / store.ts
    ├── README.md
    ├── provider-throttle.example.json
    └── test/
```

## 许可

[MIT](LICENSE)