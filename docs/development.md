# 开发与贡献

## 结构

| 路径 | 职责 |
|---|---|
| scripts/map.ps1 | 命令入口、安装与 JSON 结果 |
| scripts/map-core.ps1 | 候选、验证、存储、锁、项目选择、setup/doctor |
| scripts/toolkit-common.ps1 | 地图和 Windows 扫描内核共享的护栏、声明读取 |
| scripts/tools.json | 命令别名、安装位置提示、探测参数、portable 配方与 v2 统一分类规则（`classification`：供 PS 与 `core/` 共用） |
| scripts/census.ps1 / census.sh | Windows / Unix 扫描内核 |
| scripts/census-text.tsv | 两个扫描内核共用的中英文案（key、lang、text），必须与脚本同目录 |
| scripts/census-data.tsv | 两个扫描内核共用的扫描数据（kind、os、value）：探测相对路径、候选根目录、解析命令表、约定命令名；os 为 win（census.ps1）/ unix（census.sh）/ all，必须与脚本同目录 |
| scripts/bootstrap.ps1 / bootstrap.sh | 可选的 mise 环境配置，会修改机器 |
| scripts/quickstart.ps1 | 项目接入：执行 setup，按需查找 Node 18+；`-Mcp` 打印配置，`-WriteMcp` 写入 Cursor/Claude 项目级配置、Codex 与 Antigravity 全局配置（`-McpClient cursor\|claude\|codex\|antigravity\|both\|all`，备份并安全整段替换，保留其他服务器）；`-WhatIf` 只预览 |
| scripts/build-release.ps1 | 从 HEAD 构建运行时 ZIP（剥离测试/CI，包含 `core/`、`bin/` 与 `mcp/lib/backend.mjs`）并生成 SHA256；发布 workflow 复用同一脚本 |
| scripts/demo.ps1 | 临时地图上的 2 分钟演示，不读写本机地图 |
| core/ | 零依赖 Node 18+ ESM 跨平台内核（只读快路径、探测与写动作、`quickstart.mjs`、`diagnostics.mjs`、`why.mjs`、21 种声明读取、文件锁与原子写入） |
| bin/toolkit-map.mjs | 基于 `core/` 的跨平台命令行入口（Windows / macOS / Linux，覆盖 `status` / `find` / `doctor` / `scan` / `update` / `add` / `setup` / `quickstart`） |
| mcp/ | 零依赖 Node 18+ MCP stdio 适配器（查询与维护工具、`toolkit://map/summary` Resource、`lib/backend.mjs` 混合后端路由）与测试 |
| schemas/ | v1.0 契约的 JSON Schema（result v2、map v2）与状态枚举 |
| tests/ | 隔离回归测试 |
| AGENTS.md / SKILL.md | 发现契约与 agent 使用协议 |

census-text.tsv 与 census-data.tsv 是两个扫描内核的唯一数据来源。新增工具、探测相对位置、候选根目录或解析层命令只改 census-data.tsv（kind<TAB>os<TAB>value，os 取 all / win / unix）；新增面向人的文案只改 census-text.tsv（key<TAB>lang<TAB>text，每个 key 中英都必须有）。census.ps1 与 census.sh 读同一份，改表不用改脚本。census-text.tsv 不再有 ps1: / sh: 前缀键：平台差异（bootstrap 脚本名、刷新命令这类）写在 census-data.tsv 的 os = win / unix 行里，读取时以占位符传给文案。

## 开发检查

先按 AGENTS.md 查地图拿到 Git、PowerShell、Bash 的绝对路径。需要项目版本时用一次性激活，不改全局 PATH。

| 检查 | 覆盖 |
|---|---|
| tests/check-encodings.ps1 | .ps1 的 UTF-8 BOM、英文系统解析；.sh 无 BOM |
| tests/check-docs.ps1 | 中文单语文档、相对链接与 VERSION 版本号一致 |
| tests/check-text.ps1 | 文案格式、双语与脚本引用检查；运行临时副本时隔离扫描根、禁用候选探测，并检查 `-Lang en` 输出与缺表失败 |
| tests/check-data.ps1 | census-data.tsv 列数、kind 与 os 取值、无重复、两边必需的 kind 齐全（含 bootstrap / bootstrap-refresh 的 win 与 unix 行）、值的形状与占位符、缺表时失败（CI 中 Windows PowerShell 5.1 / 7 与 Linux PowerShell 7） |
| tests/map-smoke.ps1 | 失效路径修复、版本 stderr、安装失败和拒绝覆盖 |
| tests/map-contract.ps1 | 动态项目选择、验证状态、重扫保留、查询缓存、并发、并行扫描与串行结果一致、接入和 JSON |
| tests/install-contract.ps1 | portable 暂存、校验、版本验证、回滚、已有副本复用、winget 兜底登记与配方官方校验 |
| tests/download-contract.ps1 | 官方 SHA256 来源、校验文件解析、固定版本配方与证书重试条件（CI 中 PowerShell 5.1 / 7 独立步骤） |
| tests/version-contract.ps1 | 版本要求比较、预发布、超长数字段与候选排序（表驱动，CI 中 Windows PowerShell 5.1 / 7 与 Linux PowerShell 7 独立步骤） |
| tests/scan-guards.ps1 | 扫描解析层和底层执行器（含 Invoke-ToolkitProbe）都跳过 shim |
| tests/probe-cache.ps1 | 统一探测执行器的进程内缓存：未变文件不重复启动，修改时间/大小/参数变化即失效，shim 不启动；并行批次去重、挂住的工具按超时结束（CI 中 Windows PowerShell 5.1 / 7 与 Linux PowerShell 7） |
| tests/parity.ps1 | 在受控临时副本中限制探测范围，用假工具比较两个扫描内核的诊断 |
| tests/verify-shell.ps1 | .sh 语法 |
| tests/smoke.sh | Unix 扫描、JSON、语言、自定义 shim 与脚本启动器护栏、probeStats 与 `--timing` 阶段键 |
| tests/check-sh-vars.sh | .sh 里 `$VAR` 后不能紧跟非 ASCII 字符（bash 3.2 兼容） |
| tests/scan-baseline.ps1 | 用临时地图在真实机器上跑 scan，打印首扫墙钟时间与进程启动次数；每个宿主冷启动两轮只计第二轮（CI 的 windows-baseline job，先 PS7 后 PS5.1，只量不判） |
| mcp/test | MCP 协议协商、工具参数、维护操作的预览与授权边界、运行器超时/BOM、stdio 无日志污染与配置生成；Windows 用临时地图跑真实 `map.ps1` 与端到端调用（CI Node 18/22，Windows / Ubuntu） |
| tests/check-contract.ps1 | 状态枚举、脚本字面量、schema 与 `docs/contract.md` 的一致性；VERSION 与 `mcp/package.json`、`.claude-plugin/plugin.json` 版本同步，插件 MCP 入口使用 `${CLAUDE_PLUGIN_ROOT}`（跨平台） |
| mcp/test/sdk-compat | 官方 MCP TypeScript 客户端 SDK v2 连接真实 `server.mjs`：旧握手与 2026-07-28 自动协商下都能列出工具、调用维护预览。SDK 只是测试依赖，先在该目录 `npm ci` 再 `node --test sdk-compat.test.mjs`；需要 Node 20+（CI 的 mcp-sdk-compat job，Windows / Ubuntu） |
| tests/records-guard.ps1 | 检查公开树是否混入内部计划、交接、审查或真实环境资料；当前树必须干净（跨平台） |
| tests/doctor-bundle.ps1 | `doctor -Bundle` 的摘要字段、无地图/有地图两种情况，并断言不包含候选与 PATH 快照 |
| tests/quickstart-write.ps1 | 用假 Node 与临时地图跑 `quickstart -Mcp -WriteMcp`，检查 Cursor/Claude 配置写入、已有服务器保留、备份与 `-WhatIf` 不写 |
| tests/release-package.ps1 | 调用 `build-release.ps1` 构建临时运行时包，检查 ZIP/SHA256、必需文件、`core/` 与 `bin/toolkit-map.mjs`、VERSION 与排除项；加 `-WorktreePreflight` 可在提交前验证工作树运行时布局 |
| tests/release-gate.ps1 | 发布前完整回归入口：MCP 全套测试与文案/数据/契约/doctor/quickstart/发布包/地图/扫描/parity 一次跑完；本地可用 `TOOLKIT_MAP_NODE` 指定 Node 18+ 绝对路径 |
| mcp/test/core-parity.test.mjs | 双端对拍测试：版本比较、21 种声明解析、`core/` 与 `map.ps1` 决策一致性、`tools.json` v2 分类、`runRedactedSummary` 脱敏及性能基线（< 15 ms/次） |
| mcp/test/core-write.test.mjs | 跨平台写内核测试：`prober.mjs` 探测与超时、`write.mjs` `scan`/`update`/`add`、文件锁与原子写、`bin/toolkit-map.mjs` CLI 与 `backend.mjs` 路由（全隔离在 `os.tmpdir()`） |
| mcp/test/check-diagnostics.test.mjs | v2.5.0 新增：`core/diagnostics.mjs` 六类告警正反例、`scan → censusSummary → doctor bundle / summary resource` 脱敏链路、`runCheck` 全场景与 CLI `check` 端到端 |
| mcp/test/why.test.mjs | `why` 解析链：PATH 顺位与遮蔽、shim 不执行、地图背书的版本、项目要求匹配与不匹配、未安装与未知工具、纯文本与着色输出，以及经符号链接（npx / npm i -g）启动 CLI |
| mcp/test/contract.test.mjs | Windows 上用临时地图校验 `help` / `add` / `find` / `status` / `doctor` / `setup -WhatIf` 与 map.json 是否符合冻结 schema |

按改动范围检查；发布前跑全套。`map-contract.ps1` 用临时地图和假工具验证；`check-text.ps1`、`parity.ps1` 的运行时检查会限制候选探测范围。**仅指定临时 `-MapFile` 并不能隔离真实扫描**：`scan-baseline.ps1` 与原生 Unix 的 `smoke.sh` 可能访问或探测本机程序，必须在获得明确授权的受控环境中运行。

新增探测适配器时在 tools.json 定义 probe 参数数组；命令名和安装名不同时定义 aliases/warehouseNames。locations 可使用 Windows 环境变量提示常见安装位置。仅在成功退出并能提取版本时标为 verified。

## 必须守住的边界

- .ps1 带 UTF-8 BOM；.sh 用 LF、无 BOM，保留 Git 可执行位。
- .sh 里变量后面紧跟中文或全角标点时一律写 `${VAR}`：macOS 自带的 bash 3.2 会把 `$VAR（` 里的全角字符吞进变量名，`set -u` 下直接报 unbound variable。tests/check-sh-vars.sh 在 CI 的 ubuntu 与 macOS job 里检查。
- 扫描不执行识别到的 shim、不安装工具、不写 PATH、不卸载已有副本。
- 用户机器清单和工具仓库不入库，发布包只包含被 Git 跟踪的源码、协议和通用示例。
- 项目要求在查询时计算；不能把某个项目要求缓存成机器全局选择。
- 缺少匹配版本或无法判定要求时失败，不把未知当满足。
- 地图写入必须经过完整读改写锁与原子写入；损坏/未来格式不能当空地图覆盖。
- 新接入规则先预览，已有内容保留、备份，重复执行幂等。
- 文档单语中文；扫描内核文案可保留已有英文输出。
- 内部计划、交接说明、账户/密钥与真实环境信息不进公开仓库；公开树由 `tests/records-guard.ps1` 检查。

## 发布

1. 开发时修改根目录 `VERSION`（help 自动读取），同步 `mcp/package.json` 与 `.claude-plugin/plugin.json` 的 `version`，并在 CHANGELOG 对应版本标明“未发布”；文档稳定标签继续指向最近已发布版本。准备发布时移除“未发布”标记，更新稳定标签和开发版提示，并审定 `docs/releases/vX.Y.Z.md`（UTF-8，workflow 直接用它）。
2. 全套检查与两个宿主的契约测试通过。
3. 推送分支，PR CI 通过后合并 main。
4. 从合并提交创建并推送版本标签 `vX.Y.Z`；`.github/workflows/release.yml` 会校验标签与 `VERSION` 一致、跑 MCP 测试与 `tests/release-gate.ps1` 完整回归，再用 `scripts/build-release.ps1` 生成运行时 ZIP 与 SHA256 并创建 GitHub Release。门禁失败时不发布。
5. 确认 Release 页面、运行时包、SHA256 与标签提交一致。workflow 失败时先修复再发新补丁版本；不要为了重跑而移动已推送的标签。
6. 发布后重新跑一次 `setup` 或替换 Cursor 全局规则，确认稳定标签、Release 页面与文档一致。

本地预演发布包（从 HEAD 构建，不包含未提交修改）：

```powershell
.\scripts\build-release.ps1 -OutputDir dist
```

输出 `dist/toolkit-map-v<版本>-runtime.zip` 与同名 `.sha256`；`tests/release-package.ps1` 会在临时目录复用同一脚本并检查包内容。提交前可用 `TOOLKIT_MAP_NODE=<已验证 Node 绝对路径>` 运行 `tests/release-package.ps1 -WorktreePreflight`，检查当前工作树的临时运行时布局；它不是正式打包，不能替代提交后对 HEAD 的发布包验证。

仍待扩展：更多管理器/平台适配器与复杂声明委托。bootstrap 的可选环境配置与 setup 的规则接入保持分开。
