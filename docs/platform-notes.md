# 平台说明

## PATH 是单值命名空间

PATH 是有序列表，同名命令只有第一个生效。所以：

- `<系统盘>:\nodejs` 排在前面 → 装在别处的 Node 22 永远不会被裸命令 `node` 找到
- 装了 7 个 JDK → `java` 只会是其中 1 个

这不是缺陷，是它的本性。正确做法是让 PATH 里那**一个**位置指向**间接层**
（shim 目录或版本管理器的激活机制），由间接层按目录、按项目决定用哪个版本。
不要试图把多个具体版本都塞进 PATH 去争同一个名字——那也是本产品把新装的工具
放进 `~/toolchains` 而不加进 PATH 的原因。

## Windows 的组合规则

PATH 是「机器级条目在前 + 用户级条目在后」拼起来的。于是：

- 机器级的直接工具目录（如 `C:\ProgramData\Oracle\Java\javapath`）排在所有用户级条目之前，
  把 shims 加进**用户级** PATH 也抢不过它；
- `mise activate` 只在当前会话内前置 shims，于是 cmd、图形程序、IDE 任务、
  `-NoProfile` 脚本仍然用旧版本。

判断"声明到底生效没有"必须区分**激活的会话**和**未激活的场景**。
要让所有场景都对，需要管理员权限调整机器级条目——`bootstrap` 会提示，但不会替你改。

## shim 是什么，什么时候不该碰

shim 是一个**替身程序**：放在 PATH 上顶着某个命令名，被调用时读当前目录的声明，
再转给对应版本的真正二进制。实测（同一个 236KB 的 mise shim）：

```
C:\...\Temp（无声明）              → node v22.23.2
C:\...\Temp\shim-demo（node = 20） → node v20.20.2
```

| 间接方式 | 生效范围 | 失效范围 |
|---|---|---|
| shim | PATH 正确配置的进程，可按工作目录选择 | 其他 shell、独立启动的 IDE/GUI/CI 需要各自配置环境 |
| `mise activate` | 只在你加载了钩子的交互式 shell 里 | 其它场景需要各自的环境配置 |
| `mise exec -- …` | 明确写出来的那一条命令 | 需要每次记得加前缀 |
| 本产品的 `find` | agent 干活时：直接给绝对路径 | 人裸敲命令时管不着 |

**两条实践规矩**：

1. **不要手搓第二套 shim**。`~/tools/bin/node22.cmd` 这类写法创造了一个只存在于文件名里的
   API——想知道它存在，你得先读过它（自指死锁）。要么写进声明文件，要么用 `add` 登记。
2. **不要执行 shim 去问版本**。mise 的 shim 在目标工具缺失时会**自动安装**（实测触发过一次：
   只是为取版本执行了一下 shim，就在 `mise\installs` 下装出了第二份 `gh`）。本产品的扫描
   因此对 shim 只登记路径、绝不执行（候选里的 `isShim` 标记）。

## 存在 ≠ 可用（但 0 字节也不等于一定坏）

Windows 上 `WindowsApps\python3.exe` 是 0 字节的商店应用执行别名：`Get-Command` 会返回它，
但执行时无输出、退出码 9009。不过同一个目录下实测：

| 别名 | 大小 | 实测结果 |
|---|---|---|
| `python3.exe` | 0 字节 | 无输出、退出码 9009（没装商店版 Python） |
| `pwsh.exe` | 0 字节 | 正常输出 7.6.6 |
| `winget.exe` | 0 字节 | 正常输出 v1.29.290 |

**文件长度只能说"可疑"，要下结论必须真跑一次版本命令。** 扫描内核就是这么做的
（`[STUB]` 只在实测失败时才出现）；地图对商店别名不执行、记录 skipped；默认不会把它作为可用首选。普通零字节文件记录 unavailable。

## IDE 自带的运行时

Codex（`.cache/codex-runtimes`、`AppData/Local/OpenAI/Codex`）、Claude Code（`.claude/*runtimes`）、Antigravity（`.antigravity`）、VS Code / Cursor / Windsurf 的 `resources/app/resources/helpers/` helper 运行时，以及 JetBrains 系 IDE 安装目录里的 `jbr/` 都是宿主私有运行时——即使版本往往比用户自己装的还新，也不该被默认当作项目的构建工具。它们全部由 `scripts/tools.json` 的 `classification.hostRuntimePatterns` 统一识别并标成 `ide-host`（每条规则都落在宿主自己的目录段上，避免误伤 `C:\Users\idea\node.exe` 这类用户目录）。
**只在明确需要时用 -AllowIdeHost 选择**（比如临时验证新语法），不要默认当作项目的工具，否则构建会依赖某个宿主或 IDE 的私有安装。

## 已知平台差异

- **`py` 不是 mise 的工具**：它是 Windows 的 Python 启动器（`py -0p` 列出注册的 Python）。
  mise 只生成 `python.exe` / `python3.exe` / `pythonw.exe`。所以"把 shims 放首位"永远
  不能让 `py` 走进 mise；扫描内核现在只在解析到的版本**确实不满足声明**时才报 `[PATH_ORDER]`。
- **`.cmd` 在 MSYS/bash 里不算可执行**：`node22.cmd` 这类约定在 Git Bash 下不可见
  （`[ -x ]` 为假），所以同一个仓库在 PowerShell 版和 shell 版里可能得出不同的约定清单。
  这是有意保留的差异，不追求两份实现逐字段一致。
- **计时分辨率**：shell 版在 bash 5 及以上用 `EPOCHREALTIME` 计到毫秒，不额外起进程；
  macOS 自带的 bash 3.2 没有它，退回 `date +%s`（macOS 不认 `%N`），这时 `timings` 的值是
  1000 的整数倍，`probeStats.ms` 为 null。字段名与单位与 PowerShell 版一致（毫秒）。
- **探测超时后的进程清理**：PowerShell 7 用 `Kill($true)` 结束整棵进程树；Windows PowerShell 5.1
  的 .NET Framework 没有原生的整树结束，改用 `taskkill /T /F` 尽力清理，taskkill 本身失败时
  只结束直接子进程。
- **串行扫描**：`map.ps1 scan -Throttle 1`（`setup` 同理）就是原来的串行扫描；默认并行度是
  `min(8, CPU 数)`，结果与串行一致。
- **PATH 脏数据检查**：重复条目两边都查；带引号的 PATH 条目只在 Windows 上查——引号包裹的条目
  是 Windows 特有的写法。
- **mise 纳管清单**：census.sh 读 `mise ls` 的文本（tool / version / requested），不带 installPath；
  可移植地解析 `mise ls --json` 需要 jq，而 census.sh 刻意不引入 jq。

## 跨平台内核与 CLI

除 Windows PowerShell 版（`scripts/map.ps1` 与 `scripts/quickstart.ps1`）外，`core/`（零依赖 Node 18+ ESM 内核）与 `bin/toolkit-map.mjs` 把完整只读查询（`status` / `find` / `check` / `doctor`）、地图维护（`scan` / `update` / `add`）以及跨平台接入闭环（`setup` / `quickstart`）带到了 Windows / macOS / Linux：

- **三平台管理器发现**：`core/discovery.mjs` 与 `scripts/tools.json`（v2）在三平台上按目录结构发现并归类 mise、nvm、fnm、uv、pyenv、rustup、SDKMAN（`.sdkman`）、Homebrew、scoop 与 conda 安装副本；
- **两套写锁机制的边界**：Windows PowerShell 引擎（`scripts/map-core.ps1`）使用同一登录会话中的 `Local\` 命名系统互斥量（OS Mutex），而跨平台 Node 内核（`core/storage.mjs` 的 `withMapLock`）使用原子建锁文件（`.lock`，带 120s 过期和进程存活检查）并原子替换 JSON 地图与可选 Markdown 摘要。两套锁互相独立：在 Windows 上不要由两个进程分别走 PowerShell 与 `TOOLKIT_MAP_BACKEND=core` 并发写同一张 `map.json`（默认 `TOOLKIT_MAP_BACKEND=auto` 在 Windows 上会把写动作统一路由到 `map.ps1`，从而避开双锁并存问题）。

- **跨平台诊断告警**：`scan` 写出的 `censusSummary.warnings` 在三平台上都有内容。Windows 的 `map.ps1 -Json` 走 `scripts/census.ps1`（会执行候选、口径更全），`core/` 写内核则用 `core/diagnostics.mjs`（纯只读、零 spawn，只依据地图记录、声明与 PATH 快照）。`core/` 覆盖 `STUB`、`PATH_ORDER`、`SHADOWED`、`MISSING`、`UNDECLARED`、`PATH_DIRT` 六类；它不会执行程序，所以不会报告“运行 --version 才暴露”的那类问题。
- **`check` 只在 `core/` 内**：`map.ps1` 没有 `check` 子命令。MCP 与 CLI 的 `check` 默认就走 `core/`，仅在显式设置 `TOOLKIT_MAP_SCRIPT` / `TOOLKIT_MAP_POWERSHELL` 时才把请求交给自定义脚本。

完整说明见[发布说明 v2.5.0](releases/v2.5.0.md)。
