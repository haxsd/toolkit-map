<div align="center">

# toolkit-map

**agent 敲下 `node` 之前，先弄清它会跑到哪一份、对不对得上项目。**

跨平台发现本机已装副本，按 21 种项目声明选对版本，只返回可验证的绝对路径。

[![CI](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/haxsd/toolkit-map)](https://github.com/haxsd/toolkit-map/releases/latest)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](docs/platform-notes.md)
[![Runtime](https://img.shields.io/badge/Runtime-Node.js%2018%2B%20%7C%20PowerShell%205.1%2F7-informational)](docs/mcp.md)

简体中文 · [English](README-EN.md) · [快速开始](#快速开始) · [参考手册](docs/reference.md) · [agent 接入](docs/agent-integration.md) · [更新记录](CHANGELOG.md)

</div>

```bash
npx github:haxsd/toolkit-map why node      # 只读，不装任何东西；python / java / go … 同理
```

<p align="center"><img src="docs/assets/why-demo.svg" alt="toolkit-map why node：PATH 第一个命中的 Homebrew node 18 不满足 .nvmrc 要求的 22，满足要求的 nvm 22 在 PATH 第 5 位被遮蔽，并给出一句话修复" width="720"></p>

| 以前 | 用 toolkit-map |
|---|---|
| agent 跑 `node -v` 看到 18，就断定「本机只有 Node 18」，开始降级写法或装包报错 | `why node`：命中的是 Homebrew 的 18，`.nvmrc` 要 22，nvm 的 22 在 PATH 第 5 位被挡住 |
| 在 `which -a`、`echo $PATH`、`.nvmrc` 之间来回翻 | 解析链、被遮蔽的副本、项目要求和一句话修复在同一屏 |
| 把 PATH 第一个命中当成唯一答案 | `find` 直接给 agent 满足项目要求的绝对路径 |

## 解决的问题

![toolkit-map 的工作方式：项目要求 + 本机副本 → toolkit-map find → 可验证的绝对路径](docs/assets/how-it-works.zh.png)

AI 编程助手执行 `node`、`python`、`git` 时通常直接走 PATH：PATH 上是 Node 16，项目声明要求 Node 22；机器上装着多份副本，agent 不知道选哪个；`node --version` 只说明 PATH 解析到谁，不说明这个项目需要谁。

toolkit-map 在调用前回答三件事：

1. **项目要求什么版本？** 读取 `mise.local.toml`、`mise.toml`、`.tool-versions`、`.nvmrc`、`.python-version`、`.java-version`、`.ruby-version`、`.bun-version`、`.terraform-version`、`.sdkmanrc`、`rust-toolchain.toml`、`pyproject.toml`、`go.mod`、`global.json`、`package.json`（`engines` 与 `packageManager`）、`composer.json`（`require.php`）等 21 种多生态声明；
2. **本机有哪些已验证的副本？** 扫描 PATH、统一仓库、各类版本管理器（mise / nvm / fnm / uv / pyenv / rustup / SDKMAN / Homebrew / scoop）与手工登记的位置；
3. **这次该用哪个绝对路径？** 返回 `path`、`version`、`verification` 和 `requirement`。

**查询严格只读，不安装、不改 PATH、不猜版本。**

- **毫秒级零依赖 `core/` 内核**：MCP 只读查询直连内存快路径（免起 PowerShell），并暴露经用户名脱敏的只读 Resource [`toolkit://map/summary`](docs/mcp.md#协议支持)；
- **一次预检整个项目**：`check` / `toolkit_project_check` 一次读出项目声明的全部工具，逐项报告要求版本、实际版本、绝对路径与失败原因，并给出可直接执行的维护建议（只读，不降级、不安装）；
- **跨平台诊断告警**：`scan` 在 Windows / macOS / Linux 上都会把 `STUB`、`PATH_ORDER`、`SHADOWED`、`MISSING`、`UNDECLARED`、`PATH_DIRT` 写入 `censusSummary.warnings`，经 `doctor -Bundle` 与只读 Resource 脱敏透出；
- **跨平台完整接入与 CLI**：`bin/toolkit-map.mjs` 与 `mcp/server.mjs` 共同支持 Windows / macOS / Linux 上的 `setup`、`quickstart`、`status`、`find`、`check`、`doctor`、`scan`、`update`、`add`（[跨平台说明](docs/platform-notes.md#跨平台内核与-cli)）；
- **宿主运行时隔离**：[统一分类规则表](scripts/tools.json) 自动将 Codex、Claude Code、Antigravity、VS Code / Cursor / JetBrains 自带运行时标为 `ide-host`，默认不压过系统环境；
- **显式维护边界与轻量查询**：地图维护（`scan` / `update` / `add`）是单独动作；`setup` 默认预授权 agent 在 `find` 返回维护建议时自动执行定向 `update <tool>`，未执行 `setup` 时不预授权；`scan` / `add` / `install` 仍需用户确认；`toolkit_find` / `find --compact` 支持按需精简过多候选。没有满足要求的副本时返回 `version_mismatch`，不降级；声明无法解释时返回 `requirement_unsupported`。与其他工具的区别和返回示例见[参考手册](docs/reference.md#和其他工具的区别)。

## 快速开始

**要求**：Windows + Windows PowerShell 5.1 或 PowerShell 7 + Git。MCP 接入与跨平台 CLI 需要 Node.js 18+；Windows PowerShell 地图命令本身不依赖 Node。

跨平台（Windows / macOS / Linux）在仓库根目录也可以直接用内置 Node 内核 CLI（零第三方依赖）：

```bash
node bin/toolkit-map.mjs quickstart --project . --mcp --mcp-client cursor --write-mcp
node bin/toolkit-map.mjs setup --project . --what-if --json
node bin/toolkit-map.mjs status --json
node bin/toolkit-map.mjs why node --project .
node bin/toolkit-map.mjs find node --project . --compact --json
node bin/toolkit-map.mjs check --project . --json
node bin/toolkit-map.mjs doctor --project . --json
node bin/toolkit-map.mjs scan --json
node bin/toolkit-map.mjs update node --json
node bin/toolkit-map.mjs add node --path /path/to/node --json
```

`quickstart.ps1 -McpClient` 与 `bin/toolkit-map.mjs quickstart --mcp-client` 均支持 `cursor`（默认）、`claude`、`codex`、`antigravity`、`both`（Cursor + Claude）与 `all`（四者全写）。

从 GitHub 安装（需要 Node 18+，零第三方依赖；暂未发布到 npmjs）：

```bash
npx github:haxsd/toolkit-map#v2.6.0 check --project . --json   # 项目预检，不改任何东西
npx github:haxsd/toolkit-map#v2.6.0 find node --project . --json
npm i -g github:haxsd/toolkit-map#v2.6.0                       # 全局安装 toolkit-map 与 toolkit-map-mcp
```

一次完成下载、项目接入并写入项目级 MCP 配置：

```powershell
$project = (Get-Location).Path
$d = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map $d
if ($LASTEXITCODE -ne 0) { throw '下载未完成。已有安装请按升级指南处理，不要覆盖。' }
$ps = (Get-Process -Id $PID).Path
& $ps -NoProfile -ExecutionPolicy Bypass -File "$d\scripts\quickstart.ps1" -Project $project -Mcp -WriteMcp
```

看退出码：`0` 全部完成；`2` 部分完成（规则已接入，MCP 未写成，例如没有 Node 18+ 或启动检查失败）；`1` 项目接入失败。`-ExecutionPolicy Bypass` 只作用于该子进程，不修改用户或机器策略；组织策略拒绝时按组织流程申请，不要改注册表或组策略。

手动完成同样的步骤：

```powershell
$project = (Get-Location).Path
$installDir = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map $installDir
$map = Join-Path $installDir 'scripts\map.ps1'
$ps = (Get-Process -Id $PID).Path
function toolkit { & $ps -NoProfile -ExecutionPolicy Bypass -File $map @args }
toolkit setup -Project $project -WhatIf -Json   # 预览
toolkit setup -Project $project                 # 建图并把规则写入 AGENTS.md
toolkit doctor -Project $project -Json          # 只读诊断
toolkit find git -Project $project              # 只读查询
```

已有安装见[升级步骤](docs/agent-integration.md#升级与刷新规则)；没有 Git 或希望下载 ZIP 时走 [ZIP 接入](docs/agent-integration.md#没有-git-时从-zip-接入)。MCP 客户端可以直接调用地图工具，配置、协议与验收见 [MCP 接入](docs/mcp.md)；规则位置、模板与生效验收见 [agent 接入](docs/agent-integration.md)。Claude Code 可以把克隆目录装成本地插件，技能和 MCP 一起加载：`claude plugin marketplace add <克隆目录>` 后 `claude plugin install toolkit-map@toolkit-map`，见 [Claude Code 插件](docs/mcp.md#claude-code-插件)。

## 安全边界

- **查询只读**：`status` / `find` / `check` / `doctor` 不安装工具、不改 PATH、不写配置；`find` 与 `check` 不执行新候选、不写地图。
- **维护与安装是显式动作**：`scan` / `update` / `add` 会写地图并可能探测本机候选程序；`install` 需要单独调用，建议先 `-WhatIf`。MCP 维护默认只预览，`confirm:true` 只是执行请求，仍需用户授权。
- **不动已有环境**：不迁移已有工具、不改 PATH、不改全局执行策略，也不碰凭据。
- **团队仓库**：接入规则和 MCP 配置含本机绝对路径，不要提交到共享仓库；每位成员本地生成。
- 本机地图、工具、缓存和凭据不进入发布包；完整边界见[安全策略](docs/security-policy.md)。

## 文档

[参考手册](docs/reference.md) · [契约冻结](docs/contract.md) · [MCP 接入](docs/mcp.md) · [2 分钟演示](docs/demo.md) · [agent 接入](docs/agent-integration.md) · [平台说明](docs/platform-notes.md) · [v2.6.0 发布说明](docs/releases/v2.6.0.md) · [存储与大工具安装](docs/storage.md) · [故障排查](docs/troubleshooting.md) · [撤销与卸载](docs/uninstall.md) · [开发与贡献](docs/development.md) · [安全策略](docs/security-policy.md) · [更新记录](CHANGELOG.md)

## 常见问题

- **没有项目声明时会选最新版吗？** 不会。顺序是 `-Version` > 项目声明 > 父目录/全局声明 > 系统默认；PATH 上是 Node 16 就返回 16，要特定版本请写声明或传 `-Version`。
- **能不能一次看懂整个项目缺什么？** 能。`toolkit-map check --project .`（或 MCP 的 `toolkit_project_check`）会列出项目声明的每个工具是否就位、缺哪个版本、该往哪儿找。
- **会搬走工具或改 PATH 吗？** 不会；已有副本留在原处，`install` 是单独的明确操作。
- **必须用 mise 吗？** 不用；没有 mise 也能发现、登记和查询，需要完整管理器环境时再用。
- **和 `mise mcp`、`proto mcp` 有什么区别？** 它们只看、只装自己管理的版本；toolkit-map 只读查找本机已有的副本（包括没被版本管理器接管的），按项目声明返回已验证的绝对路径，不安装。两者可以同时接入，见[对比](docs/reference.md#与-mise-mcpproto-mcp-的关系)。
- **还支持 Volta 吗？** 仍能识别 Volta 的 shim 与安装目录；Volta 上游已声明不再维护并建议迁移到 mise，toolkit-map 不再为它新增适配。
- **能撤销吗？** 可以移除接入规则、MCP 配置与技能链接，保留已有工具，见[撤销与卸载](docs/uninstall.md)。

## 贡献与许可

欢迎 Issue 和 PR：先看[开发与贡献](docs/development.md)，Bug 与功能建议请用 [Issue 模板](https://github.com/haxsd/toolkit-map/issues/new/choose)，尽量附上复现步骤与 `doctor -Bundle -Json` 输出（默认已自动脱敏用户名与用户目录，贴出前仍建议核对一次）。

源码、协议、通用示例与配方使用 [MIT](LICENSE) 许可。
