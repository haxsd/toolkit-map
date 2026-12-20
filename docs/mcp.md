# MCP 接入

MCP 适配器把 toolkit-map 暴露成查询工具，客户端直接调用，不再只依赖模型“记得先读规则文件”。查询工具严格只读；维护动作由显式维护工具执行，见[维护工具](#维护工具)。

- `toolkit_find`：按项目声明查工具的绝对路径、版本、验证状态；不执行新候选、不写地图，只读发现的新候选保持未验证；可选 `compact:true` 压缩过多候选条目以节省上下文；返回 `maintenance`（地图年龄、待验证候选、建议动作、`autoAllowed`）；
- `toolkit_project_check`：项目预检——一次读出项目声明的全部工具，逐项回答“要求多少、实际多少、绝对路径是什么、为什么不行”，返回 `summary` / `items` / `maintenance`；只读，不降级、不安装；可选 `compact:true` 省去逐项 `hint` 与 `pathDefault`；
- `toolkit_status`：地图是否存在、多旧、PATH 是否变化；
- `toolkit_doctor`：宿主、地图、新鲜度与项目规则接入检查。

服务器是 `mcp/server.mjs`，零 npm 依赖，只通过 stdio 与客户端通信。它基于零依赖 `core/` 内核支持 Windows / macOS / Linux：只读查询（`toolkit_find` / `toolkit_project_check` / `toolkit_status` / `toolkit_doctor`）与 `toolkit://map/summary` 资源默认走 `core/` 原生快路径（免起 PowerShell）；非 Windows 平台上的维护写动作也自动走 `core/`，Windows 上写动作默认调用 `scripts/map.ps1 -Json`（可用 `TOOLKIT_MAP_BACKEND=auto|core|powershell` 控制）。`toolkit_project_check` 对应的 `check` 动作只存在于 `core/` 内核（`map.ps1` 没有这个子命令）。

## 前提

- Windows（PowerShell 5.1 / 7 + Node.js 18+）或 macOS / Linux（Node.js 18+）；
- Node.js 18 或更新版本；
- 已经拿到 toolkit-map 源码目录。首次下载见 [README 的快速开始](../README.md#快速开始)。

**不要直接用 PATH 上的 `node` 启动服务器。** PATH 上的 Node 可能正好是项目要避开的旧版本。先让地图给出一个已验证的 Node 18+ 绝对路径：

```powershell
$map = 'C:\your-install\toolkit-map\scripts\map.ps1'   # 换成真实绝对路径
$node = (& $map find node -Version '>=18' -Json | ConvertFrom-Json).path
$node
```

`find` 返回 `ok:false` 时不要猜路径，按 [故障排查](troubleshooting.md) 处理。MCP 服务器本身不负责安装 Node。

`find` 是只读查询：它不会执行新候选、不会写地图，也不会把查询结果当作机器事实保存。它可能只读发现候选元数据，但新候选保持 `unverified`，不会被默认选中；结果里的 `maintenance` 会给出地图年龄、待验证候选、建议动作和 `autoAllowed`。`setup` 默认允许 agent 对具体工具自动执行定向 `update`；`scan` / `add` / `install` 仍需用户确认。要用新候选，先执行对应维护动作，再 `find`。

## 生成配置

在 toolkit-map 源码目录执行（用上一步的 `$node`）：

```powershell
& $node mcp\server.mjs --print-config
```

想连同项目 `AGENTS.md` 一起接入时，Windows 可运行 `scripts/quickstart.ps1 -Project <目录> -Mcp -WriteMcp`，Windows / macOS / Linux 均支持 `node bin/toolkit-map.mjs quickstart --project <目录> --mcp --write-mcp`：两者都先执行 `setup`，再用地图找到 Node 18+，**核对 `--print-config` 的退出码和 JSON/TOML，并执行 `--check` 做启动检查**，全部通过后才把配置写入客户端文件（`-McpClient` / `--mcp-client` 支持 `cursor`（默认写 `.cursor/mcp.json`）、`claude`（写 `.mcp.json`）、`codex`（自动备份并安全整段替换 `~/.codex/config.toml` 的 `[mcp_servers.toolkit-map]`）、`antigravity`（自动备份并写入 `~/.gemini/config/mcp_config.json` 的 `mcpServers["toolkit-map"]`）、`both`（Cursor + Claude）与 `all`（四者全写））。已有文件会先备份，其他已有服务器条目保留；已有文件格式不合法或结构不符合预期时拒绝覆盖。

`-McpClient claude` 只选择 MCP 配置文件，不会自动改变规则文件；默认仍是 `AGENTS.md`。如果要让 Claude Code 读取项目 `CLAUDE.md`，同时显式传入 `-RulesFile (Join-Path $project 'CLAUDE.md')`。可以先加 `-WhatIf` 查看规则目标。

如果地图选中的 Node 是启动器，而生成配置中的实际 `node.exe` 路径不同，quickstart 只接受地图中另有记录、指纹未变且满足 Node 18+ 的已验证可执行文件，并用它执行启动检查。否则会停止写入配置；请先核实实际路径，再经授权用 `add` 登记。

quickstart 的退出码：`0` 全部完成；`2` 部分完成——项目规则已接入，但 MCP 未写成（缺 Node 18+、配置生成失败、JSON/TOML 不合法或启动检查失败），修好后重跑；`1` 项目接入本身失败。不要把 `2` 当成功。`-WhatIf` 只预览，不建图、不写文件。

quickstart 打印或写入的配置会把 `TOOLKIT_MAP_FILE` 固定为本次 `setup` 使用的地图，启动检查也使用该地图；`setup` 生成的规则块则为 CLI 回退显式固定相同的 `-MapFile`。因此调用方环境中不同的 `TOOLKIT_MAP_FILE` 不会让检查和实际使用指向另一张地图。将来要切换地图时，需重新生成配置和规则，或明确修改两处路径。单独运行 `--print-config` 不会自动固定地图。

输出是一段可直接粘贴的 `mcpServers` JSON，`command` 和 `args` 都是绝对路径。需要 Codex 的 TOML 时：

```powershell
& $node mcp\server.mjs --print-config codex
```

需要给某个项目设置默认目录时加 `--project`：

```powershell
& $node mcp\server.mjs --print-config --project 'D:\work\my-app'
```

它只影响写入配置的 `TOOLKIT_MAP_PROJECT`；调用工具时仍建议显式传 `project`，尤其是 monorepo。

## 接入客户端

### Cursor

把生成的 JSON 合并进下面任一位置，保留文件里已有的其他服务器：

- 全局：`~/.cursor/mcp.json`
- 项目：`<项目>/.cursor/mcp.json`

配置里的 `command` 和 `args` 是本机绝对路径，**不要提交到团队仓库**。团队成员各自生成；共享项目里只提交通用说明，不提交带本机路径的 `.cursor/mcp.json`。

```json
{
  "mcpServers": {
    "toolkit-map": {
      "command": "D:\\tools\\node22\\node.exe",
      "args": ["D:\\toolkit-map\\mcp\\server.mjs"]
    }
  }
}
```

重启 Cursor，在 MCP 设置里确认 `toolkit-map` 已连接，并能看到 `toolkit_find`、`toolkit_status`、`toolkit_doctor`、`toolkit_project_check` 四个查询工具，以及 `toolkit_scan`、`toolkit_update`、`toolkit_add` 三个维护工具（旧版适配器可能只提供部分查询工具）。

### Claude Code

项目级 `.mcp.json` 与上面的 JSON 结构相同；也可以直接用命令登记：

```powershell
claude mcp add --transport stdio toolkit-map -- "D:\tools\node22\node.exe" "D:\toolkit-map\mcp\server.mjs"
```

需要时用 `claude mcp list` 确认连接。

也可以把整个克隆目录当成 Claude Code 插件安装，技能与 MCP 服务器一起加载，不用手写本机路径，见 [Claude Code 插件](#claude-code-插件)。

### Codex

推荐直接运行 `scripts/quickstart.ps1 -Project <目录> -Mcp -WriteMcp -McpClient codex`（或 `all`），脚本会先备份 `~/.codex/config.toml` 并安全整段替换其中的 `[mcp_servers.toolkit-map]`。如需手动更新，请用 `--print-config codex` 的输出**替换** `~/.codex/config.toml` 里已有的 `[mcp_servers.toolkit-map]` 整段（连同它的 `env` 行），不要再次追加。重复的 TOML 表会让客户端报错，或被后一段静默覆盖：

```toml
[mcp_servers.toolkit-map]
command = "D:\\tools\\node22\\node.exe"
args = ["D:\\toolkit-map\\mcp\\server.mjs"]
```

如果使用了 `--project`，输出里还会带 `env = { "TOOLKIT_MAP_PROJECT" = "..." }`。更新配置时保留新输出的这一行；旧块里多余的行要一起删掉。Codex 配置同样包含本机绝对路径，不要提交到共享仓库。

撤销接入时不要只删规则文件：还要从各客户端配置里移除 `toolkit-map` 条目，保留其他服务器。步骤见[撤销与卸载](uninstall.md#2-移除-mcp-配置)。

## 验证

先脱离 MCP 客户端验证服务器和地图本身：

```powershell
& $node mcp\server.mjs --check
```

它执行一次 `status` 并打印地图 JSON；退出码 0 表示地图存在且可读取，不表示地图一定新鲜、所有候选可用或项目接入已通过诊断。还要检查 `stale`、`deadCandidates` 和 `pathChanged`；PATH 不同也可能只是会话环境不同。`quickstart -WriteMcp` 在写配置前会自动执行这一步。

然后在客户端新开会话，发送：

> 用 toolkit_find 查询本项目需要的 Node，报告项目要求、候选、选中的绝对路径和验证状态；不要安装、不要改 PATH。确认成功后再用该路径执行 `--version`。

成功时工具结果是 `isError:false`，`structuredContent` 至少包含：

```json
{
  "ok": true,
  "status": "ok",
  "path": "D:\\dev\\toolchain\\node22\\node.exe",
  "version": "22.23.2",
  "verification": "verified",
  "requirement": { "version": "22", "scope": "project", "source": "D:\\work\\app\\.nvmrc" }
}
```

`ok:false` 时 `isError` 为 `true`，`status` 保留地图状态（如 `version_mismatch`），不会返回错误版本的路径。

## 工具契约

当前 MCP 的查询工具：

| 工具 | 参数 | 行为 |
|---|---|---|
| `toolkit_find` | `tool`（必填）、`project`、`version` | 查项目需要的副本并校验新鲜度；`version` 覆盖项目声明；只读，不执行新候选、不写地图；新候选需显式维护验证 |
| `toolkit_status` | 无 | 返回地图是否存在、多旧、PATH 是否变化与失效候选数；不修改地图 |
| `toolkit_doctor` | `project`、`rulesFile`、`bundle` | 只读检查接入文件与地图状态；`bundle:true` 返回脱敏（无用户名）诊断包 |
| `toolkit_project_check` | `project`、`compact` | 项目预检：一次读出项目声明的全部工具，返回 `summary`（`total`/`ok`/`failed`/`mismatch`/`missing`/`unsupported`）、逐工具 `items` 与 `maintenance`；全部满足为 `ok`，否则 `attention_required`；只读，不执行候选、不写地图 |

常用后端与路径环境变量：

- `TOOLKIT_MAP_BACKEND`：`auto`（默认：只读与非 Windows 写动作走 `core/`，Windows 写动作走 `map.ps1`）、`core`（全部走内置内核）或 `powershell`（全部走 `map.ps1`）；
- `TOOLKIT_MAP_ALLOW_UNC`：默认拒绝 `project` / `rulesFile` / `path` 中的 UNC 路径，显式设为 `1` 才允许；
- `TOOLKIT_MAP_FILE` / `TOOLKIT_MAP_PROJECT` / `TOOLKIT_MAP_SCRIPT` / `TOOLKIT_MAP_POWERSHELL` / `TOOLKIT_MAP_TIMEOUT_MS`：覆盖地图目标、默认项目、脚本路径、宿主或单次调用超时（默认 120000 ms）。

`project` 缺省时依次使用 `TOOLKIT_MAP_PROJECT`、`CLAUDE_PROJECT_DIR`（Claude Code 会注入）和服务器进程工作目录。工具描述要求模型在知道项目目录时显式传入绝对路径。

查询工具只有这三个；`install`、`add`、`scan`、`update` 不通过查询工具暴露，避免模型在查询过程中改动机器状态。工具名、参数与结果字段属于 [v1.0 契约冻结](contract.md) 的一部分。

## 维护工具

MCP 还提供三个显式维护工具，让客户端在用户授权下维护地图。它们默认只预览，`confirm:true` 才请求执行。

| 工具 | 参数 | 行为 |
|---|---|---|
| `toolkit_scan` | `confirm`（默认 `false`） | 预览扫描动作；`confirm:true` 才执行 `map.ps1 scan -Json` |
| `toolkit_update` | `tool`（可选）、`confirm`（默认 `false`） | 预览重探范围；`confirm:true` 才执行 `map.ps1 update [工具] -Json` |
| `toolkit_add` | `tool`、`path`（必填）、`version`、`note`、`prefer`、`confirm`（默认 `false`） | 预览登记；`confirm:true` 才执行 `map.ps1 add ... -Json` |

共同契约：

- **默认只预览**：未传 `confirm:true` 时不得写地图、不得探测新候选；返回 `status:planned` 和将要执行的参数，包括登记备注、版本提示及首选标记。预览会标出这次动作使用的地图来源（`-MapFile`、`TOOLKIT_MAP` 或用户目录默认地图），未解析的值明确注明由 map.ps1 解析；`.md` 地图目标由 map.ps1 拒绝；
- **执行可能运行候选程序**：`scan` / `update` / `add` 为取版本会探测本机候选程序，因此执行前必须取得用户明确授权；查询工具不会这样做；
- **`confirm:true` 不是授权证明**：它只表示请求执行。参数本身无法证明操作者是人、是账号持有人或已获用户同意；客户端必须展示变更并向用户取得明确授权；服务端不提供绕过确认的后门；
- **不自动安装、不改 PATH**：维护工具只做 `scan` / `update` / `add`，不调用 `install`，不写 shell 配置或系统环境变量；
- **参数校验**：`toolkit_add` 的 `path` 原样交给 map.ps1，实际登记时必须是已存在的文件；工具名不能是路径。预览不探测文件，失败时不写地图；
- **结果可审计**：返回结果包含动作、目标、是否执行、地图路径与状态；未执行时明确 `planned`。已有 Markdown 摘要不符合安全覆盖条件时，JSON 地图仍可更新，结果返回 `summaryWarning`。

这三个维护工具随 v2.0.0 发布；严格只读 `find` 与停用 `-AllowUnverified` 是该主版本的不兼容变更，兼容性说明见[契约文档](contract.md)与 CHANGELOG。v2.1.0 起 `find` 返回可选的 `maintenance`，`setup` 可预授权定向 `update`；`toolkit_scan` / `toolkit_add` 仍需明确确认。客户端需要重新加载服务器配置才能看到新工具；旧版适配器可能只提供三个查询工具。

## 协议支持

- **旧会话**：`initialize` 握手，支持 `2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25`；客户端请求哪个受支持版本就回哪个。
- **新会话**：`2026-07-28` 的 `server/discover` 与每请求 `_meta` 模型；不支持的现代版本返回 `-32022` 并列出 `2026-07-28`。
- 传输：stdio，单行一个 JSON-RPC 消息；stdout 只输出协议消息，诊断走 stderr。
- 新会话的 `tools/list` 与 `resources/list` 结果带 `ttlMs`（3600000）与 `cacheScope: "public"`，这是 2026-07-28 对可缓存列表结果的要求；列表随服务器版本固定、不含用户数据，所以允许公开缓存一小时。缺了这两个字段时，官方 TypeScript 客户端 SDK v2 在自动协商模式下会拒绝结果。旧会话的对应响应不带这两个字段，保持原样。
- **只读 Resource**：支持 `resources/list` 与 `resources/read`，暴露 `toolkit://map/summary`（`application/json`），由 `core/` 纯只读零 spawn 生成，返回经用户名脱敏的地图新鲜度、逐规范工具摘要及告警，可直接用于概览或诊断分享。
- **在途取消**：支持 `notifications/cancelled`，客户端发来取消通知时中止对应 `requestId` 的在途子进程或并发排队，不再回包。
- 服务器不主动向客户端发请求，不声明 `prompts` 或采样。

## 安全边界

- 当前查询工具标注 `readOnlyHint: true`、`destructiveHint: false`；维护工具标注会写地图、需要确认，不能伪装成只读；
- 子进程使用参数数组启动，不经过 shell，不接受 `.ps1` 片段或任意命令；
- 单次调用默认 120 秒超时，可用 `TOOLKIT_MAP_TIMEOUT_MS` 调整；
- 不读取凭据、不写项目文件、不改 PATH、不安装工具；
- 地图目标按服务端配置 `TOOLKIT_MAP_FILE`、继承的 `TOOLKIT_MAP`、用户目录下默认地图的顺序确定；
- `confirm:true` 只是执行请求，不是真人授权证明；维护工具必须在客户端确认后才执行。

MCP 只降低“模型忘记查地图”的概率，不能强制模型遵守。项目里仍建议保留一条简短规则：**运行版本敏感命令前先调用 `toolkit_find`**。规则与 MCP 可以同时存在。

## Claude Code 插件

仓库根目录同时是一个 Claude Code 插件（`.claude-plugin/plugin.json`）和一个只含它自己的本地插件目录（`.claude-plugin/marketplace.json`）。插件把根目录的 `SKILL.md` 作为技能，并用 `${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs` 启动 MCP 服务器，所以配置里没有本机绝对路径。它没有发布到任何公开插件市场或 MCP Registry，只能从本机克隆安装。

前提：Windows 上已按 [README](../README.md#快速开始) 克隆本仓库并建好地图；Claude Code 能在 PATH 上找到 Node.js 18+（插件用 `node` 启动服务器，不经过 `quickstart` 的地图查找）。

```powershell
$d = Join-Path $env:USERPROFILE 'Projects\toolkit-map'   # 你的克隆目录
claude plugin marketplace add $d
claude plugin install toolkit-map@toolkit-map
claude plugin list        # 应看到 toolkit-map@toolkit-map，Read from 指向克隆目录
claude mcp list           # 应看到 plugin:toolkit-map:toolkit-map … Connected
```

在会话里也可以用 `/plugin marketplace add <克隆目录>` 与 `/plugin install toolkit-map@toolkit-map` 完成同样的步骤。只想临时试用时，用 `claude --plugin-dir <克隆目录>` 启动，不写入设置。

- 从本机路径添加的插件目录直接读取克隆目录，`git pull` 或切换标签后重启 Claude Code 即生效。
- 插件只提供技能与 MCP，不写项目规则文件；需要规则回退时仍按 [agent 接入指南](agent-integration.md) 运行 `setup`。
- 已经把技能联接到 `~/.claude/skills/toolkit-map` 时，二选一，避免同一个技能加载两份。
- 地图位置不变：服务器按 `TOOLKIT_MAP_FILE`、`TOOLKIT_MAP`、用户目录默认地图的顺序确定；项目目录缺省时用 Claude Code 注入的 `CLAUDE_PROJECT_DIR`。
- 撤销：`claude plugin uninstall toolkit-map@toolkit-map`，再 `claude plugin marketplace remove toolkit-map`，见[撤销与卸载](uninstall.md#2-移除-mcp-配置)。

修改插件清单后可在仓库根目录运行 `claude plugin validate .` 本地校验；`tests/check-contract.ps1` 会检查清单版本与 `VERSION` 一致、MCP 入口使用 `${CLAUDE_PLUGIN_ROOT}`。

## 故障排查

| 现象 | 处理 |
|---|---|
| 客户端看不到查询工具 | 确认配置在正确的文件；重启客户端；用 `--print-config` 重新生成绝对路径 |
| `quickstart -Mcp -WriteMcp` 退出 2 | 项目规则已接入，MCP 未写成。读输出里的原因；补 Node 18+、修配置或地图后重跑。不要当成功 |
| 启动时报 Node 版本错误 | MCP 需要 Node 18+；用 `map.ps1 find node -Version '>=18' -Json` 的 `path` 作为 `command`。`find` 只读，先确保地图已建 |
| `errorCode: unsupported_platform` | 完整地图目前只支持 Windows；Unix 只有 `census.sh` 扫描内核 |
| `errorCode: map_script_missing` | `args` 里的 `mcp/server.mjs` 路径不对，或源码目录被移动 |
| `status: map_missing` | 先执行 `map.ps1 setup -Project <目录>` 或 `scan` |
| `status: not_found`，但机器上确实有 | `find` 不执行新候选、不写地图；只用 `scan` / `update` 验证候选，已有副本用 `add` 登记后再查 |
| `status: version_mismatch` | 这是预期结果：没有满足项目要求的副本。补声明、安装或显式传 `version`，不要加绕过参数 |
| Codex 报 TOML 重复表或配置不生效 | `[mcp_servers.toolkit-map]` 被追加了多次；删除旧段，只保留一段 |
| `errorCode: timeout` | 地图动作较慢；先手动执行一次 `scan`，或调大 `TOOLKIT_MAP_TIMEOUT_MS` |
| 返回 `invalid_output` | 自定义的 `TOOLKIT_MAP_SCRIPT` 包装脚本必须只在 stdout 输出一个 JSON 对象 |

完整地图状态含义见 [参考手册](reference.md)；规则文件接入问题见 [故障排查](troubleshooting.md)。

## 与规则文件的关系

- MCP 可用时，优先用 MCP：参数和结果都有 schema，客户端能直接展示工具调用。
- 不支持 MCP 的客户端继续用 `setup` 写入规则文件，见 [agent 接入指南](agent-integration.md)。
- 规则文件里的 `find` 也按严格只读契约使用；需要刷新地图时显式 `scan` / `update` / `add`。
- 两者可以同时启用；MCP 不会自动改写 `AGENTS.md`，`setup` 也不会替你写 MCP 配置。
- 团队共享仓库不要提交写有本机绝对路径的规则块或 MCP 配置；每台机器各自生成。

## 限制

- MCP 服务器基于 `core/` 内核支持 Windows / macOS / Linux 上的只读、维护与跨平台 `bin/toolkit-map.mjs` 的 `setup` / `quickstart` 接入闭环；仅 `scripts/map.ps1 install` 与 `-NoWindowLauncher` 等包装能力面向 Windows。
- 只读查询与 `toolkit://map/summary` 不缓存跨调用选择结果；每次调用都按当前磁盘状态与项目声明校验候选，不会返回失效或过期选择。
- `toolkit_find` 只读：不执行新候选、不写地图；新候选保持未验证，必须通过显式 `scan` / `update` / `add` 验证后才可能被选中。搜索范围不是全盘扫描。
- 维护工具默认预览；执行 `scan` / `update` / `add` 可能探测本机候选程序，必须取得用户授权，且不安装工具、不改 PATH。
- 不提供 `prompts` 或采样；维护工具的授权由客户端确认流程负责。
