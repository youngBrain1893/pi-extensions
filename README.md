# pi-extensions

个人 pi 资源仓库：**扩展（extensions）**、**技能（skills）**、**提示词模板（prompts）**、**主题（themes）** 放一起，用 git 跨设备同步。

收录的东西都经过本机验证；仓库里只有「资源代码」，不含任何真实 key 或运行状态。

## 目录结构

```text
pi-extensions/
├── extensions/            # pi 扩展（装到 ~/.pi/agent/extensions/<name>/）
│   ├── custom-provider/
│   └── provider-throttle/
├── skills/                # 技能（装到 ~/.pi/agent/skills/<name>/，含 SKILL.md）
├── prompts/               # 提示词模板（装到 ~/.pi/agent/prompts/<name>.md）
├── themes/                # 主题（装到 ~/.pi/agent/themes/<name>.json）
├── install.sh             # 软链 / 拷贝安装，四类资源统一处理
└── README.md
```

`skills/`、`prompts/`、`themes/` 目前是**占位目录**，用到再往里加内容；`install.sh` 会自动跳过空目录。

## 已收录

| 路径 | 说明 | 详细 |
|------|------|------|
| `extensions/custom-provider` | 从 `custom-provider.json` 注册自定义中转站 / API 代理，模型列表自动发现、连通性测试，`/custom-provider-add` 让 agent 代写配置 | [README](extensions/custom-provider/README.md) |
| `extensions/provider-throttle` | 按 provider / model 维度的 RPM 限流 + 429/Retry-After 冷却，跨进程共享配额，footer 显示用量 | [README](extensions/provider-throttle/README.md) |

两个扩展配套使用：provider 条目上的 `rpm`/`windowMs`/`maxWaitMs` 由 `custom-provider` 解析、`provider-throttle` 执行；model 级限流写在 `provider-throttle.json` 的 `models` 表。

## 安装

```bash
git clone <你的仓库地址> ~/Desktop/pi-extensions
cd ~/Desktop/pi-extensions
./install.sh            # 软链到 ~/.pi/agent/（默认，仓库即真源）
```

然后重启 pi 或执行 `/reload`。pi 通过目录名自动发现四类资源，**不需要**在 `settings.json` 注册。

其它选项：

```bash
./install.sh --copy       # 拷贝安装（仓库与安装副本独立）
./install.sh --status     # 查看每类资源的安装状态 / 是否与仓库一致
./install.sh --uninstall  # 卸载（只删安装目标，不动仓库）
```

> macOS 注意：如果仓库放在 `~/Desktop` 且开了 iCloud 云盘桌面优化，文件可能被「按需下载」，
> 软链会间歇性失效。那种环境用 `./install.sh --copy`，改完代码再跑一次同步。

## 新增一个资源（约定）

```bash
# 扩展
mkdir -p extensions/my-ext          # index.ts 为入口 + README.md + 可选 test/、*.example.json
# 技能
mkdir -p skills/my-skill            # SKILL.md 为入口（入口文件名必须是 SKILL.md）
# 提示词模板
#   直接放 prompts/my-template.md   （文件名即 /my-template 命令名）
# 主题
#   直接放 themes/my-theme.json
```

放好文件后跑一次 `./install.sh`（软链模式下其实立刻生效），再用 `./install.sh --status` 核对。
扩展建议照 `custom-provider` 的样子配一个 `test/`：纯逻辑单测 + 假 pi API 驱动真实 `index.ts`。

## 跨设备同步

```bash
# 新设备
git clone <仓库地址> && cd pi-extensions && ./install.sh
# 之后更新
git pull && ./install.sh        # 软链模式 pull 完即生效；--copy 模式需要重跑同步
```

下列文件是每台机器/每个项目本地的，被 `.gitignore` 挡住，不进仓库——换设备后另行准备：

```text
./custom-provider.json              项目级 provider 配置（含中转站地址）
./provider-throttle.json            项目级限流配置
~/.pi/agent/custom-provider.json    全局兜底 provider 配置
~/.pi/agent/provider-throttle.json  全局兜底限流配置
~/.pi/agent/provider-throttle-state.json   运行期状态（自动生成）
```

安全约定：

- `apiKey` 一律写成 `$ENV_VAR`（或 `!command`）引用，不要把明文 key 写进任何会进仓库的文件；
- 仓库里的 `*.example.json` 只能是占位值；
- 本地配置文件**完全遮盖**全局兜底（查找顺序「第一个找到的生效」），别新建只含个别条目的项目级文件。

## 测试

```bash
cd extensions/custom-provider && node test/run.mjs
cd extensions/provider-throttle && node test/run.mjs
```

纯逻辑模块不依赖 pi，测试通过 jiti 加载 TypeScript 直接跑；`custom-provider/test/index.test.mjs`
用一个假 pi API 驱动真实 `index.ts`，覆盖注册、`/custom-provider-add` 全流程（提示词内容、
agent 写完后的自动热重载、throttle 命令转交、重试放弃、stale ctx 容错）。
jiti 路径默认借用 pi 自带的副本，可用 `PI_JITI_PATH` 覆盖。

## 许可

[MIT](LICENSE)