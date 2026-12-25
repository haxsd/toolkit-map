# 参考手册

首次配置前端请先看 [agent 接入指南](agent-integration.md)：全局与项目规则是不同接入范围，`setup -RulesFile` 只维护本地文件，Cursor 账号内的 User Rules 需要手工粘贴。Cursor `.mdc` 文件应先具备有效 frontmatter，`setup` 不生成该头部。

自 1.0.0 起，本页的 JSON result v2 与地图存储 v2 已冻结；兼容、弃用与状态枚举承诺见 [v1.0 契约冻结](contract.md)。

## 和其他工具的区别

| | 直接 PATH | mise / asdf | toolkit-map |
|---|---|---|---|
| 知道项目要求 | 否 | 是 | 是（读取常见声明） |
| 发现本机已有副本 | 只知道一个 | 只管自己安装的 | PATH、工具仓库、mise 安装目录、手工登记 |
| 返回可验证的绝对路径 | 否 | 部分场景 | 是（`version` + `verification` + `requirement`） |
| 需要安装 / 改 PATH | — | 需要 | 不需要（`install` 是单独的显式动作） |
| 覆盖场景 | 单版本 | 多版本 | 多版本 + Windows 上已有的多套工具 |

> toolkit-map 不替代 mise / asdf：它补齐"项目要求 → 本机哪个副本 → 绝对路径"这一链，安装仍交给版本管理器，或在明确需要时执行一次 `install`。

### 与 mise mcp、proto mcp 的关系

mise 和 proto 都自带 stdio MCP 服务器，agent 可以直接问它们：

- [`mise mcp`](https://mise.jdx.dev/mcp.html)：资源 `mise://tools` 列出项目激活的版本、请求的版本、安装路径、是否已安装和来自哪个配置文件（`?include_inactive=true` 时加上其他已装版本），另有 `mise://tasks`、`mise://env`、`mise://config`；工具 `list_commands`、`run_task`、`install_tool`。读取资源会求值项目的环境配置，`mise://env` 返回的是真实环境变量值，可能含密钥；未信任的项目可用 `MISE_SAFE=1`。
- [`proto mcp`](https://moonrepo.dev/docs/proto/commands/mcp)：工具 `install_tool`、`uninstall_tool`、`list_tool_versions`、`get_config`；资源 `proto://config`、`proto://env`、`proto://tools`。

| | mise mcp / proto mcp | toolkit-map |
|---|---|---|
| 看哪些副本 | 各自管理（安装）的工具 | PATH、工具仓库、mise 安装目录、手工登记，含没被版本管理器接管的副本 |
| 能否安装 | 能（`install_tool`） | MCP 不提供安装；`install` 只在命令行单独、明确执行 |
| 返回什么 | 管理器视角的版本与安装路径 | 按项目声明选出的、已验证的绝对路径；没有满足要求的副本时返回 `version_mismatch` |

两者可以同时接入：运行版本敏感命令前先 `toolkit_find`；返回 `version_mismatch` 时把缺口报告给用户，由用户决定是否用 mise / proto 安装。toolkit-map 的扫描本身也会读取 mise 的安装目录。

### Volta

Volta 官方 [README](https://github.com/volta-cli/volta) 已声明项目不再维护，现有功能预计继续可用，但不再修复新系统或生态变化带来的问题，并建议迁移到 mise。toolkit-map 仍识别 Volta 的 shim 与安装目录，已有 Volta 环境照常可查；不再为它新增适配。

## 示例

假设 PATH 上是 Node 16，机器另有 Node 22，项目声明需要 Node 22：

| 场景 | toolkit-map 返回 | agent 接着做什么 |
|---|---|---|
| 发现可验证的 Node 16、22 | 选择满足项目要求的 Node 22，返回绝对路径 | 用该路径调用工具 |
| 本次范围只发现 Node 16 | `version_mismatch`，不给错误版本的调用路径 | 报告缺口，明确需要时再安装 |
| 声明无法解释 | `requirement_unsupported` | 澄清要求或交给管理器，不猜版本 |

成功查询的关键字段（示例路径，不是你本机的清单）：

```json
{
  "ok": true,
  "status": "ok",
  "path": "C:\\tools\\node\\22\\node.exe",
  "version": "22.23.2",
  "verification": "verified",
  "requirement": { "version": "22", "scope": "project", "source": "C:\\project\\mise.toml" }
}
```

## 命令与结果

`map.ps1 <动作> [工具] [参数]`。完整地图动作支持 Windows PowerShell 5.1 和 PowerShell 7。

| 动作 | 参数 | 行为 |
|---|---|---|
| `setup` | `-Project <目录>`、`-RulesFile <文件>`、`-AutoUpdate` / `-NoAutoUpdate`、`-WhatIf` | 地图不存在时首次扫描；生成接入规则；写入维护策略（默认允许 agent 定向 `update`）；保留已有文件内容、修改前备份；重复执行幂等 |
| `doctor` | `-Project`、`-RulesFile`、`-Bundle` | 只读检查宿主、地图、新鲜度与接入文件；`-Bundle` 附带可提交 issue 的宿主/地图摘要 |
| `scan` | `-Throttle`（默认 min(8, CPU 数)） | 调用 census，合并仍存在的已有登记，再完整重扫；各候选的版本探测先并行跑完再按原顺序建图，`-Throttle 1` 为串行，结果相同；结果附带计量字段 probeStats（见“扫描内核”） |
| `status` | `-MaxAgeHours`（默认用 `setup` 写入的 `maxMapAgeHours`，未设置为 168，即 7 天） | 完整扫描年龄、最近更新、失效文件数、PATH 变化 |
| `find` | `<工具>`、`-Project`、`-Version`、`-SkipScan` | 只读：按当前或指定项目声明选择；不执行新候选、不写地图；只读发现的新候选保持未验证；不匹配不降级。返回 `maintenance`，给出地图年龄、待验证候选、建议动作和 `autoAllowed` |
| `add` | `<工具> -Path <文件>`、`-Version`、`-Note`、`-Prefer` | 登记已有副本；Version 是提示，不能把探测失败变成已验证；Prefer 保存路径偏好 |
| `update` | `[工具]` | 重探已有文件与新候选，不刷新完整扫描时间 |
| `install` | `<工具>@<版本>`、`-Url`、`-Sha256`、`-Via winget`、`-WingetId`、`-WhatIf` | 单独的明确安装动作；portable 版本验证后落仓库；安装器由包管理器管理 |
| `help` | — | 版本、动作与用法 |

通用：`-Json` 输出机器结果；`-MapFile` 覆盖地图路径；`-LockTimeoutSeconds` 控制更新锁等待（默认 60 秒，0–300）。

`find` 的只读契约：不执行新候选、不写地图（不改 `scannedAt` / `updatedAt`、候选列表或首选路径）。它可能只读发现候选元数据，但新候选保持 `unverified`，不会被默认选中；必须通过显式 `scan`（完整重扫）、`update <工具>`（只重探条目）或 `add`（登记已有副本）验证后，才可能进入选择。`-SkipScan` 可关闭这次只读发现。CLI 与 MCP 的维护边界一致。

`-AllowUnverified` 不再用于 `find`：严格只读查询仅返回已验证且指纹未变的候选，传入该参数会明确报错。`-AllowIdeHost` 允许已验证的 IDE / 编辑器内置运行时。conda 环境副本不作默认首选。

### 维护策略与 agent 自动维护

`setup` 会把维护策略写入地图的 `settings.maintenance`：未执行 `setup` 时 `autoUpdate=false`（不预授权）；`setup` 无参数默认写入 `autoUpdate=true`，`-NoAutoUpdate` 关闭定向更新授权；`autoScan=false` 默认保持不变；`maxMapAgeHours` 默认 168（7 天），`-MaxAgeHours` 显式修改，重跑 `setup` 不带该参数时保留已存值。完整扫描过期后，`find` 对最近一次定向 `update`（`checkedAt`）仍在过期时长内的工具不再重复搜索磁盘；找不到可用候选时照常搜索。

`find` 的结果包含 `maintenance`：

- `required`：没有可执行路径，必须先维护；`recommended`：当前路径可用，但地图有可维护项；
- `actions`：`update <tool>`、`scan`、`add`、`install` 等建议，每项带 `autoAllowed`；
- `policy`：当前维护策略；`map`：`scannedAt` / `ageHours` / `stale`；`pending`：新候选、变化候选、未验证候选的数量与路径。

agent 只在 `autoAllowed:true` 时自动执行对应动作（默认只有定向 `update`），执行后重试一次 `find`；`scan` / `add` / `install` 或 `autoAllowed:false` 时只向用户确认一次。`find` 本身仍不执行候选、不写地图。

## JSON 输出协议 v2

所有动作的 stdout 恰好一个 JSON 对象。成功退出码 0，失败或 doctor 需要处理时为 1。未知动作与异常同样输出结构化结果。

```jsonc
{
  "schemaVersion": 2,
  "action": "find",
  "ok": true,
  "status": "ok",
  "tool": "node",
  "requestedTool": "node",
  "found": true,
  "path": "C:\\tools\\node\\22\\node.exe",
  "version": "22.23.2",
  "verification": "verified",
  "reason": "requirement_match",
  "requirement": { "version": "22", "scope": "project", "source": "D:\\project\\mise.toml" },
  "invocation": { "executable": "C:\\tools\\node\\22\\node.exe", "arguments": [], "cwd": "D:\\project" },
  "candidates": [],
  "search": { "performed": false, "complete": false, "scope": ["map", "PATH", "warehouse", "mise-installs"] }
}
```

关键状态：

| status | 含义 |
|---|---|
| `ok` | 动作成功；find 默认返回已验证候选 |
| `planned` | WhatIf 计划，未执行变更或联网 |
| `already_available` | 已有合适的已验证副本，复用而不重复安装 |
| `unverified` | 保留的旧版状态；当前 `find` 不选择未验证候选 |
| `not_found` | 本次搜索范围未找到副本，不代表全盘不存在 |
| `no_usable_candidate` | 存在副本，但没有符合选择策略的可用候选 |
| `version_mismatch` | 没有满足要求的已验证副本，或下载版本不符 |
| `requirement_unsupported` | 声明/版本表达式无法判定；需显式版本或管理器处理 |
| `map_missing` / `map_corrupt` / `schema_unsupported` | 地图缺失、损坏或版本不支持；损坏文件不会被覆盖 |
| `map_busy` | 其他进程持有更新锁；可重试 |
| `checksum_unavailable` / `checksum_conflict` | 配方安装取不到官方 SHA256，或 `-Sha256` 与官方值不一致；未下载 |
| `version_unavailable` | 固定版本配方不提供所请求的版本；改用 `-Url` 与 `-Sha256` |
| `attention_required` | doctor 有检查项未通过 |
| `operation_failed` | 未分类异常；message 保留原因 |

`found` 表示选到了符合当前策略的候选。检查 `ok`、`verification` 和 `requirement` 后再执行。`search.complete:false` 明确表示不是穷尽全盘搜索。

完整状态枚举（含安装与输入错误）与兼容承诺见 [v1.0 契约冻结](contract.md) 和 [`schemas/statuses.json`](../schemas/statuses.json)。

## 声明与选择

优先级：`-Version` > 最近项目声明 > 父目录声明 > 全局声明。同一目录按优先级依次读取 21 种多生态声明：`mise.local.toml`、`.mise.local.toml`、`mise.toml`、`.mise.toml`、`.mise\config.toml`、`.tool-versions`、`.nvmrc`、`.node-version`、`.python-version`、`.java-version`、`.ruby-version`、`.bun-version`、`.terraform-version`、`.sdkmanrc`、`rust-toolchain.toml`、`rust-toolchain`、`package.json`（`engines.node`/`npm`/`pnpm`/`yarn`/`bun` 与 `packageManager`）、`composer.json`（`require.php`）、`pyproject.toml`（`requires-python`）、`go.mod`、`global.json`，最后回退到全局 `MISE_CONFIG_FILE` / `MISE_CONFIG_DIR` / `~/.config/mise/config.toml` / `%APPDATA%/mise/config.toml` / `~/.tool-versions`。

支持数值前缀（22、3.12）、完整版本、`||` 与 `;` 备选、数值通配符、`^`、`~`、PEP 440 `~=`（至少两段，如 `~=3.11` 与 `~=3.11.2`；单段 `~=3` 拒绝）和组合比较（`>=20 <23`）。逗号含义取决于内容：一旦任一侧带比较符、`^`、`~` 或 `~=`（如 `>=18,<22`、`~=3.11,!=3.11.0`）即按 AND 处理；两侧均为纯版本号（如 `20,22`）时仍按 OR 处理。latest/stable/system/any/* 表示不限制已验证版本，不会联网解析最新版本；LTS 别名等无法确定的要求会失败。带发行版前缀的 Java 要求必须能从候选路径或版本证实发行版。

部分版本比较遵循前缀范围：`<=22` 包含所有稳定的 22.x；`>22` 从 23.0.0 起；`=22.23` 包含稳定的 22.23.x。完整三段比较（如 `<=22.23.2`）仍按该版本边界判断。

读取器不实现完整 TOML / mise 语义。复杂工具表会报告不支持；includes、模板和环境专属配置等需交给管理器处理。二进制选择也不等同于加载项目完整环境。

例如 `[tools.node]`、`[[tools.node]]` 与复杂内联工具表返回 `requirement_unsupported`，不会忽略项目要求后退回全局版本；简单的顶层 `tools = { node = "22" }` 与 `tools.node = "22"` 已支持。复杂声明可改为支持的 `[tools]` 字符串声明，或明确提供 `-Version`。

选取步骤：排除 shim、不可用与未验证文件，以及默认不允许的 IDE / 编辑器自带 / conda-env 副本 → 筛选项目要求 → 显式路径偏好 → 无版本要求时优先实际 PATH 默认 → 其余来源与版本确定性排序。若 PATH 默认是 shim、环境内部路径或未验证文件，可返回其他已验证候选，但依据标为 `available_candidate`，不会冒充 PATH 默认。规范名称有偏好时，别名使用同一偏好，历史别名记录保留。用户偏好不能绕过版本要求和护栏。`-Version` 只覆盖版本声明，指定的 `-Project` 仍须存在，避免返回不存在的工作目录。

## MCP 适配器与跨平台 CLI

`mcp/server.mjs` 是零依赖的 Node 18+ stdio 适配器，提供三个严格只读的查询工具（另有三个默认预览的维护工具，见下）以及只读 Resource `toolkit://map/summary`。只读查询、`toolkit://map/summary` 与非 Windows 写动作默认走 `core/` 原生内核（不启动 PowerShell）；Windows 写动作默认走 `scripts/map.ps1 -Json`，可通过 `TOOLKIT_MAP_BACKEND=auto|core|powershell` 切换。同一套内核还通过 `bin/toolkit-map.mjs` 暴露跨平台 CLI（`node bin/toolkit-map.mjs quickstart|setup|status|find|why|check|doctor|scan|update|add --json`）：

| 工具 | 对应动作 | 说明 |
|---|---|---|
| `toolkit_find` | `find` | `tool` 必填；`project`、`version`、`compact` 可选（`compact:true` 将过多候选压缩至最多 5 条轻量项）；不执行新候选、不写地图；新候选需显式维护验证 |
| `toolkit_status` | `status` | 无参数 |
| `toolkit_doctor` | `doctor` | `project`、`rulesFile`、`bundle` 可选；`bundle:true` 返回用户名脱敏的诊断包 |

`toolkit://map/summary` 通过 `resources/list` / `resources/read` 提供，零 spawn 返回用户名脱敏后的地图新鲜度、逐规范工具摘要及告警，详情见 [MCP 接入](mcp.md#协议支持)。

返回的 `structuredContent` 是地图结果对象本身；`ok:false` 时 MCP 工具结果同时带 `isError:true`，不降级、不安装。

MCP 还提供显式维护工具（默认只预览，`confirm:true` 才请求执行，仍需客户端/用户授权）：

| 工具 | 对应动作 | 说明 |
|---|---|---|
| `toolkit_scan` | `scan` | 默认返回扫描预览；确认后完整重扫 |
| `toolkit_update` | `update` | 默认返回重探范围；确认后重探条目 |
| `toolkit_add` | `add` | 默认返回登记计划；确认后登记已有绝对路径 |

`confirm:true` 只是执行请求，不能证明操作者是人或已获用户授权；客户端必须向用户确认。执行 `scan` / `update` / `add` 会为取版本探测本机候选程序，必须取得明确授权。维护工具不安装工具、不改 PATH。详见 [MCP 维护工具](mcp.md#维护工具)。

协议同时支持旧会话 `initialize`（2024-11-05 至 2025-11-25）与新会话 `2026-07-28` 的 `server/discover`；stdio 每行一个 JSON-RPC 消息，stdout 不输出日志。配置位置、环境变量与排查见 [MCP 接入](mcp.md)。

### `why`：一屏解释命令解析链

`toolkit-map why <工具> [--project <目录>] [--version <要求>] [--json]` 回答“agent 直接敲这个命令会跑到哪一份、为什么、和项目要求差在哪”，是给人看的诊断视图，不参与 `find` 的选路：

- **解析链**：按 PATH 顺位列出每个命中（`pathIndex` 是 PATH 里的原始位置），第一个就是会被执行的；符号链接给出真实目标，指向同一文件的重复条目标 `sameAs`；
- **被遮蔽与不在 PATH 上的副本**：来自与 `find` 相同的发现范围，以及地图里已登记的副本；
- **项目要求**：与 `find` / `check` 同一套声明解析，`--version` 可显式覆盖；声明看不懂时照样给出解析链，状态为 `requirement_unsupported`；
- **一句话修复**：`fix` 字段，只给只读建议（用绝对路径、改用 PATH 上已有的别名、先安装），不替你改 PATH 或安装。

版本优先取地图里仍由磁盘背书的记录；否则按与 `scan` 相同的护栏执行一次版本探测（最多 12 个，shim、商店别名与环境内部副本不执行）。这一点与 `find`“不执行新候选”不同，所以 `why` 只在 CLI 提供、不进 MCP。不写地图、不改 PATH。

`verdict` 取值：`match`、`undeclared`、`shim`、`unknown`（退出码 0）；`mismatch`、`not_on_path`、`not_found`、`stub`、`broken`、`requirement_unsupported`（退出码 1）。`status` 沿用既有枚举（`ok` / `version_mismatch` / `not_found` / `no_usable_candidate` / `requirement_unsupported`）。终端下自动着色，`NO_COLOR` 关闭、`FORCE_COLOR` 强制，非终端输出纯文本。

## 地图存储 v2

```jsonc
{
  "schemaVersion": 2,
  "scannedAt": "2026-09-30T10:00:00+09:00",
  "updatedAt": "2026-09-30T10:05:00+09:00",
  "warehouse": "C:\\Users\\<用户>\\toolchains",
  "pathSnapshot": "扫描时的 PATH",
  "tools": {
    "node": {
      "preferred": "path-<规范化路径的 SHA256>",
      "preferredPath": "用户显式偏好的路径",
      "candidates": []
    }
  }
}
```

地图保存机器事实、路径偏好和维护策略（`settings.maintenance`）；项目选择在 find 时计算。`find` 不写地图；只有 `scan` / `update` / `add` 等维护动作会改动 `scannedAt` / `updatedAt` 和候选。读取 v1 地图时保留原首选路径作为迁移偏好和既有备注；写入时升级到 v2。需要重算默认排序时可重新登记目标路径或调整 preferredPath。未知未来格式不覆盖。

候选字段：

| 字段 | 含义 |
|---|---|
| `id` | 规范化绝对路径的稳定 SHA256 ID，同版本副本不会撞车 |
| `path`、`version`、`source` | 文件路径、实际版本（或登记提示）、来源 |
| `verification` | verified / unverified / unavailable / skipped |
| `usable` | verified 为 true，unavailable 为 false，其他为 null |
| `reachable` | 所在目录在 PATH 中；不代表该命令会赢得解析 |
| `isShim` | 间接层，不执行版本探测，不作首选 |
| `checkedAt`、`size`、`modifiedAt` | 验证时间与文件指纹；文件变化或旧格式时重新验证 |
| `registered`、`userNote`、`note` | 手工登记标识、用户备注与说明 |

探测只接受成功退出且可提取版本的输出。普通零字节文件不可用；商店执行别名不探测、状态 skipped。文件指纹是大小与修改时间，不是完整内容哈希。

完整扫描与局部更新分别计时。读改写全程持有同一登录会话中的命名 mutex，JSON 地图原子替换并作为权威文件；地图文件不能使用 `.md` 扩展名。Markdown 摘要仅在原文件不存在，或与上一张地图生成的摘要完全一致时才写入；原文件被修改、被占用或属于其他用途时会保留，并在结果的 `summaryWarning` 与标准错误中提示。摘要在独占句柄下更新，但与 JSON 不是联合事务；写入中断可能留下不完整摘要，JSON 不受此影响。

## 适配器与安装

统一仓库默认位于用户目录下的 `toolchains`，由 `TOOLCHAIN_ROOT` 覆盖；portable 暂存使用当前进程的 `TEMP`。管理器的数据/缓存目录不受 `TOOLCHAIN_ROOT` 控制。大工具下载前询问位置属于 agent 接入规则，CLI 不自动估算体积或交互拦截；详见 [存储与大工具安装](storage.md)。

`scripts/tools.json`（v2）在原有的 `aliases`、`warehouseNames`、`locations` 安装位置提示、`probe` 参数数组、可选 `versionPattern` 及 portable `recipes` 之外，新增 `classification`（`canonicalAliases`、`hostRuntimePatterns`、`managerSegments`）供 PowerShell 引擎与 `core/` 内核共同使用，确保宿主运行时与管理器目录分类规则单一来源、不漂移。未知工具仅尝试 `--version`；不盲试裸 `version`。为不支持该参数的工具添加适配器。

内置 GitHub portable：gh、jadx、rg（ripgrep 别名）、fd；固定版本：adb（platform-tools 37.0.1，官方带版本号的地址）。当前资产为 Windows x64。配方安装下载前必须取得官方 SHA256：配方钉死的值、GitHub 发布资产的 digest 或上游校验文件（gh 的 checksums.txt、rg 的 .sha256）；都取不到时返回 `checksum_unavailable`，需用 `-Sha256` 给出从官方核实的值，且与官方值冲突时返回 `checksum_conflict`。adb 其他版本返回 `version_unavailable`，请用 `-Url` 与 `-Sha256`。自定义 zip 用 `-Url`（默认仅允许 `https://`，并在解压时校验条目规范化目标路径防 Zip Slip 越界写入），`-Sha256` 可校验归档。证书吊销服务器不可达时，仅 Windows PowerShell 5.1 且本进程开启吊销检查时临时关闭吊销检查重试一次；PowerShell 7 不做这种重试。目录名不能含路径；已有合适的已验证副本优先复用，其他已有目标拒绝覆盖。下载工具须在暂存和最终目录均成功探测并满足要求版本后才完成安装；移动后验证失败会删除该次新建目标，不登记失败副本。若工具已通过最终验证但地图写入失败，保留可用工具，通过 `add` 或 `scan` 恢复登记，不重复下载。没有可执行文件或版本验证失败时返回失败。

winget 是显式安装动作，通过找到的绝对入口调用，跳过 shim 安装器；商店执行别名可在明确的 winget 安装动作中被调用。安装位置由 winget 决定，升级卸载交给 winget。安装成功但无法发现文件会返回 installed_not_discovered，不能把它报告为完整成功。

## 扫描内核

`census.ps1 -Json [-Timing] [-Lang en] [-Deep]`；Unix 用 `census.sh --json [--timing] [--lang en] [--deep]`。

扫描内核 JSON 协议仍为 v1：schemaVersion、generatedAt、host、declarations、toolsRoot、mise、conventions、runtimes、resolution、warnings、timings、probeStats、summary。机器标识字段是稳定 ASCII，文案随语言变化。两平台有意保留平台字段差异。

计量字段（只量不改行为，附加字段，schemaVersion 不变）：

- `timings`：只在 `-Timing` / `--timing` 时填充，每项 `{phase, ms}`。两个内核共用阶段键 declarations、managed、conventions、roots、probe、deep-scan（仅 `-Deep`）、resolution、warnings，可逐阶段对比；path-index 只有 census.ps1 有。census.sh 在 bash 5 及以上用 EPOCHREALTIME 计到毫秒，bash 3.2（macOS 自带）只能到秒。
- `probeStats`：总是输出，`{launches, ms}`。launches 是为读版本而启动的外部进程数（含 mise 查询，不含 awk/sed 这类辅助进程），ms 是这些进程从启动到退出的累计毫秒；census.sh 在 bash 5 以下量不到耗时，ms 为 null。
- 所有版本探测都经由 toolkit-common.ps1 的统一执行器 `Invoke-ToolkitProbe`：shim 护栏在任何执行之前；同一进程内按 路径|长度|修改时间|参数 缓存，文件被替换或换参数即重新启动，命中缓存不计入 launches。缓存不落盘，跨次调用的复用仍只靠地图里的候选校验信息。
- `map.ps1 scan` 的结果带 `probeStats`：`launches`（census 子进程本身 1 个 + census 内的探测 + 地图侧的版本探测，命中探测缓存的不算）、`probeMs`、`wallMs`（整次扫描墙钟），以及分项 `census {launches, probeMs, wallMs}` 与 `map {launches, probeMs, throttle}`（throttle 为实际使用的探测并行度）。census 输出里没有 probeStats 时按 0 计。只出现在动作结果里，不写进 map.json。

扫描数据与文案外置在两个与脚本同目录的 TSV 里，census.ps1 与 census.sh 读同一份：

- `scripts/census-text.tsv`（key<TAB>lang<TAB>text）：所有面向人的文案，每个 key 中英都必须有；不再有 ps1: / sh: 前缀键。
- `scripts/census-data.tsv`（kind<TAB>os<TAB>value）：探测相对位置、conda 环境目录与解释器、候选根目录、解析层命令表、约定命令名，以及 bootstrap 脚本名与刷新命令；os 取 all / win / unix。平台差异（bootstrap 脚本名、刷新命令）写成 os = win / unix 行，读取时以占位符传给文案。

新增工具、探测相对位置、候选根目录或解析层命令只改 census-data.tsv，新增文案只改 census-text.tsv，不用改脚本。

告警：STUB、PATH_ORDER、SHADOWED、CONVENTION、PATH_DIRT、DRIFT、XDG_SHIFT、STRAY、UNDECLARED、MISSING、NO_MISE。它们只诊断工具层，不诊断端口、.env、应用依赖或后台服务。
