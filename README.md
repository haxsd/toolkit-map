<div align="center">

# toolkit-map

**agent 敲下 `node` 之前，先弄清它会跑到哪一份、对不对得上项目。**

跨平台、零依赖的本地工具发现与版本选择层 —— 按 21 种项目声明返回已验证的绝对路径，隔离 IDE 私有运行时，不猜版本、不改 `PATH`。

[![CI](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/haxsd/toolkit-map)](https://github.com/haxsd/toolkit-map/releases/latest)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](docs/platform-notes.md)
[![Runtime](https://img.shields.io/badge/Runtime-Node.js%2018%2B%20%7C%20PowerShell%205.1%2F7-informational)](docs/mcp.md)

简体中文 · [English](README-EN.md) · [快速开始](#快速开始) · [运行效果](#运行效果) · [MCP 工具](#mcp-接入与工具一览) · [参考手册](docs/reference.md) · [更新记录](CHANGELOG.md)

</div>

```bash
npx github:haxsd/toolkit-map why node      # 只读，不装任何东西；python / java / go … 同理
```

<p align="center"><img src="docs/assets/why-demo.svg" alt="toolkit-map why node：PATH 第一个命中的 Homebrew node 18 不满足 .nvmrc 要求的 22，满足要求的 nvm 22 在 PATH 第 5 位被遮蔽，并给出一句话修复" width="720"></p>

| 以前 | 用 toolkit-map |
| --- | --- |
| agent 跑 `node -v` 看到 18，就断定「本机只有 Node 18」，开始降级写法或装包报错 | `why node`：命中的是 Homebrew 的 18，`.nvmrc` 要 22，nvm 的 22 在 PATH 第 5 位被挡住 |
| 在 `which -a`、`echo $PATH`、`.nvmrc` 之间来回翻 | 解析链、被遮蔽的副本、项目要求和一句话修复在同一屏 |
| 把 PATH 第一个命中当成唯一答案 | `find` 直接给 agent 满足项目要求的绝对路径 |

## 为什么需要它

![toolkit-map 工作流：项目要求 + 本机工具地图 → toolkit-map find → 已验证的绝对路径或明确失败](docs/assets/how-it-works.zh.png)

`node --version` 只说明 `PATH` 的第一个赢家，不说明项目要求什么版本，也不说明本机还装着哪些副本。AI 编程助手直接裸调命令时，容易踩进旧版 Node、IDE 私有运行时或商店空壳。

- **严格只读、毫秒级零依赖内核**：`core/` 内存快路径直接查询（MCP 免起 PowerShell），不安装、不改 `PATH`、不静默降级（无匹配返回 `version_mismatch`，无法解析返回 `requirement_unsupported`）。
- **21 种项目声明 + 一次预检**：`check` / `toolkit_project_check` 一次读出项目声明的全部工具，逐项给出要求版本、实际版本、绝对路径与失败原因。
- **跨平台发现与宿主运行时隔离**：覆盖 Windows / macOS / Linux 的 `PATH`、统一仓库、mise / nvm / fnm / uv / pyenv / rustup / SDKMAN / Homebrew / scoop 与手工登记；[统一分类规则](scripts/tools.json) 自动将 Codex、Claude Code、Antigravity、VS Code / Cursor / JetBrains 自带运行时标为 `ide-host`，默认不压过系统环境。
- **显式维护边界与脱敏诊断**：`setup` 默认仅预授权 agent 执行定向 `update <tool>`，`scan` / `add` / `install` 仍须确认；`scan` 在三平台上输出 `STUB` / `PATH_ORDER` / `SHADOWED` / `MISSING` / `UNDECLARED` / `PATH_DIRT` 告警，经 `doctor -Bundle` 与只读 Resource 脱敏透出。

| 能力 | 直接跑 `PATH` | `mise mcp` / `proto mcp` | `toolkit-map` |
| --- | :---: | :---: | :---: |
| 读取项目声明 | 否 | 是 | 是（21 种） |
| 发现未纳管的本机副本 | 仅首个赢家 | 仅自身管理 | 是 |
| 返回已验证绝对路径与证据 | 否 | 部分场景 | 是 |
| 查询时零安装 / 零改 `PATH` | 是 | 需区分工具 | 严格只读 |
| 隔离 IDE 私有运行时 | 否 | 否 | 是 |

`toolkit-map` 与 `mise mcp` / `proto mcp` 互补、可同时接入：查询本机已有副本用 `toolkit-map`，需要安装新版本时再交给版本管理器。详见[对比说明](docs/reference.md#和其他工具的区别)。

## 运行效果

一次预检整个项目（`toolkit-map check --project .`）：

```text
check: attention_required（未成功）
  项目：2 个声明工具，通过 1，未通过 1
  找不到副本：1
    ✓ node 要求 >=20 → 22.5.1 /opt/node-22/bin/node
    ✗ python 要求 >=3.12 — not_found
```

查询单个工具的已验证路径（`toolkit-map find node --project . --compact --json` 关键字段）：

```json
{
  "ok": true,
  "status": "ok",
  "path": "/opt/node-22/bin/node",
  "version": "22.5.1",
  "verification": "verified",
  "requirement": { "version": "22", "scope": "project", "source": "/work/app/.nvmrc" }
}
```

想先无副作用体验一次？运行[2 分钟演示](docs/demo.md)（使用临时地图，不读写 `~/.toolkit/map.json`）。

## 快速开始

跨平台 CLI 与 MCP 只需 **Node.js 18+**（零第三方依赖）；Windows 无 Node 场景也可用 **PowerShell 5.1 / 7 + Git** 直接运行 `scripts/map.ps1` / `scripts/quickstart.ps1`。

### 方式 1：30 秒零克隆试用（推荐，全平台）

暂未发布到 npmjs，可直接从 GitHub 运行或全局安装：

```bash
npx github:haxsd/toolkit-map#v2.6.0 why node                            # 一屏解释命令解析链
npx github:haxsd/toolkit-map#v2.6.0 check --project . --json            # 项目预检，严格只读
npx github:haxsd/toolkit-map#v2.6.0 find node --project . --compact --json
npm i -g github:haxsd/toolkit-map#v2.6.0                                # 安装 toolkit-map 与 toolkit-map-mcp
```

### 方式 2：一键接入项目规则与 MCP

**跨平台（Windows / macOS / Linux）**：

```bash
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map ~/toolkit-map
node ~/toolkit-map/bin/toolkit-map.mjs quickstart --project . --mcp --mcp-client cursor --write-mcp
```

**Windows PowerShell**：

```powershell
$project = (Get-Location).Path
$d = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map $d
if ($LASTEXITCODE -ne 0) { throw '下载未完成。已有安装请按升级指南处理，不要覆盖。' }
$ps = (Get-Process -Id $PID).Path
& $ps -NoProfile -ExecutionPolicy Bypass -File "$d\scripts\quickstart.ps1" -Project $project -Mcp -WriteMcp
```

`--mcp-client` / `-McpClient` 均支持 `cursor`（默认）、`claude`、`codex`、`antigravity`、`both`（Cursor + Claude）与 `all`（四者全写）。

**Claude Code 插件**：可将克隆目录直接装成本地插件，技能与 MCP 一起加载 —— 先 `claude plugin marketplace add <克隆目录>`，再 `claude plugin install toolkit-map@toolkit-map`，详见 [Claude Code 插件](docs/mcp.md#claude-code-插件)。

<details>
<summary>退出码、手动 PowerShell 接入与完整 CLI 命令</summary>

**`quickstart` 退出码**：`0` 全部完成；`2` 部分完成（规则已接入，MCP 未写成，例如缺少 Node 18+ 或启动检查失败）；`1` 项目接入失败。`-ExecutionPolicy Bypass` 仅作用于该子进程，不修改用户或机器策略；组织策略拒绝时按组织流程申请，不要改注册表或组策略。

**手动 PowerShell 接入**：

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

**全部跨平台 CLI 命令**（在克隆目录执行，全局安装后可直接用 `toolkit-map`）：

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

已有安装见[升级与刷新规则](docs/agent-integration.md#升级与刷新规则)；无 Git 或偏好 ZIP 包见 [ZIP 接入](docs/agent-integration.md#没有-git-时从-zip-接入)。

</details>

<details>
<summary>支持的 21 种项目声明格式</summary>

按优先级从高到低读取（详见[参考手册](docs/reference.md)）：

- **通用管理器（6）**：`mise.local.toml`、`.mise.local.toml`、`mise.toml`、`.mise.toml`、`.mise/config.toml`、`.tool-versions`
- **Node.js / Bun（4）**：`.nvmrc`、`.node-version`、`.bun-version`、`package.json`（`engines` 与 Corepack `packageManager`）
- **Python（2）**：`.python-version`、`pyproject.toml`（`requires-python`）
- **Java（2）**：`.java-version`、`.sdkmanrc`
- **Rust / Go / .NET（4）**：`rust-toolchain.toml`、`rust-toolchain`、`go.mod`、`global.json`
- **Ruby / PHP / Terraform（3）**：`.ruby-version`、`composer.json`（`require.php`）、`.terraform-version`

</details>

## MCP 接入与工具一览

服务器入口为 `mcp/server.mjs`（零 npm 依赖，stdio 传输），只读查询直连 `core/` 内存快路径。

| 名称 | 类型 | 作用 | 副作用 / 确认边界 |
| --- | --- | --- | --- |
| `toolkit_project_check` | Tool | 一次预检项目声明的全部工具（支持 `compact:true`） | 只读 |
| `toolkit_find` | Tool | 按项目声明查找已验证绝对路径，附带 `maintenance`（支持 `compact:true`） | 只读 |
| `toolkit_status` | Tool | 查看地图存在性、新鲜度与 `PATH` 变化 | 只读 |
| `toolkit_doctor` | Tool | 检查宿主、地图新鲜度与项目规则接入情况 | 只读 |
| [`toolkit://map/summary`](docs/mcp.md#协议支持) | Resource | 返回经用户名脱敏的地图概览、工具摘要与诊断告警 | 只读 |
| `toolkit_update` | Tool | 定向重探指定工具或已有条目 | 写地图；`setup` 默认预授权定向 `update` |
| `toolkit_scan` | Tool | 全量扫描本机候选并更新地图 | 写地图并可能探测候选；默认仅预览，须用户确认 |
| `toolkit_add` | Tool | 登记已有副本并记录偏好 | 写地图并可能探测候选；默认仅预览，须用户确认 |

> `why` 仅在 CLI 提供、不进入 MCP（为获取版本，它可能按与 `scan` 相同的护栏执行一次版本探测）。

支持 Cursor、Claude Code、Codex 与 Antigravity。完整配置、协议兼容与验收见 [MCP 接入](docs/mcp.md) 和 [agent 接入](docs/agent-integration.md)。

## 安全边界

- **查询只读**：`status` / `find` / `check` / `doctor` 不安装工具、不改 `PATH`、不写配置，也不执行新候选或写地图；CLI `why` 同样不写地图、不改 `PATH`（但可能按与 `scan` 相同的护栏探测版本）。
- **维护与安装显式分离**：`scan` / `update` / `add` 会写地图并可能探测候选程序；`install` 需单独调用，建议先 `-WhatIf`。MCP 维护默认只预览，`confirm:true` 只是执行请求，仍需用户授权。
- **零侵入本机环境**：不迁移已有工具、不改 `PATH`、不改全局执行策略，也不碰凭据。
- **团队仓库隔离**：生成的规则块与 MCP 配置含本机绝对路径，勿提交到共享仓库，每位成员本地生成。

本机地图、工具、缓存与凭据不进入发布包；完整说明见[安全策略](docs/security-policy.md)。

## 文档导航

- **上手与接入**：[2 分钟演示](docs/demo.md) · [agent 接入](docs/agent-integration.md) · [MCP 接入](docs/mcp.md) · [平台说明](docs/platform-notes.md#跨平台内核与-cli)
- **协议与参考**：[参考手册](docs/reference.md) · [契约冻结](docs/contract.md) · [安全策略](docs/security-policy.md)
- **维护与排错**：[存储与大工具安装](docs/storage.md) · [故障排查](docs/troubleshooting.md) · [撤销与卸载](docs/uninstall.md)
- **发布与贡献**：[v2.6.0 发布说明](docs/releases/v2.6.0.md) · [更新记录](CHANGELOG.md) · [开发与贡献](docs/development.md)

## 常见问题

- **没有项目声明时会选最新版吗？** 不会。优先级为 `-Version` > 项目声明 > 父目录/全局声明 > 系统默认；`PATH` 上是 Node 16 就返回 16。
- **能不能一次看懂整个项目缺什么？** 能。运行 `toolkit-map check --project .` 或调用 MCP 的 `toolkit_project_check`。
- **会搬走已有工具或改 `PATH` 吗？** 不会；已有副本留在原处，`install` 是单独的显式操作。
- **必须用 mise 吗？** 不用；没有 mise 也能发现、登记与查询。
- **和 `mise mcp`、`proto mcp` 有什么区别？** 它们只管自己安装的副本；`toolkit-map` 只读查找本机已有副本（含未纳管副本）并返回已验证绝对路径，两者可同时接入。见[对比说明](docs/reference.md#与-mise-mcpproto-mcp-的关系)。
- **还支持 Volta 吗？** 仍识别已有 shim 与安装目录；因上游已停止维护，不再新增 Volta 适配。
- **能撤销吗？** 可以移除接入规则、MCP 配置与技能链接并保留已有工具，见[撤销与卸载](docs/uninstall.md)。

## 贡献与许可

欢迎 Issue 和 PR：先看[开发与贡献](docs/development.md)，Bug 与功能建议请使用 [Issue 模板](https://github.com/haxsd/toolkit-map/issues/new/choose)，尽量附上复现步骤与 `doctor -Bundle -Json` 输出（默认已自动脱敏用户名与用户目录，贴出前仍建议核对一次）。

源码、协议、通用示例与配方使用 [MIT](LICENSE) 许可。
