# 更新记录

## v2.6.0 — `why` 一屏解释命令解析链，修复 npx 启动静默退出

- **新增 `why <工具>`（仅 CLI）**：按 PATH 顺位列出全部命中、被遮蔽与不在 PATH 上的副本，对照项目声明给出 `verdict` 与一句话只读修复 `fix`；支持 `--project`、`--version`、`--json`，终端着色，`NO_COLOR` / 非终端降级为纯文本。不写地图、不改 PATH、不进 MCP。
- **修复 npx / 全局安装静默退出**：macOS / Linux 上经 `node_modules/.bin` 符号链接启动时，入口判断未解析真实路径，CLI 不输出任何内容且退出码为 0；现在先解析真实路径，并补回归测试。
- **子项目声明进入 `check`**：有界只读发现 `apps/*`、`crates/*` 等子目录声明；与根目录不同的约束单独成项并标来源。
- **Windows 脚本包装过滤**：同目录已有 `.exe` / `.cmd` / `.bat` 时，`.ps1` 与无后缀的 Git Bash 包装不再登记为独立候选。
- **地图默认过期时长 24 小时 → 7 天**（`maxMapAgeHours` 默认 168）。
- **`find --compact` 精简维护字段**；quickstart 新增 `--mcp-client antigravity`，`all` 写入四个客户端。
- **README 首屏重写**：以 `why` 为入口，附终端演示图 `docs/assets/why-demo.svg` 与前后对比表。
- 地图与 JSON 结果仍使用 schema v2，状态枚举未变。

## v2.5.0 — 项目预检 `check`、跨平台诊断告警、21 种声明与 npm 分发

- **项目预检一次到位（`check` / `toolkit_project_check`）**：新增只读动作 `check`，一次读盘把项目声明的每个工具跑一遍，返回 `summary`（`total` / `ok` / `failed` / `mismatch` / `missing` / `unsupported`）、逐工具 `items`（要求、实际版本、绝对路径、`verification`、失败原因）与 `maintenance`（是否需维护、哪些工具可走定向 `update`）。全部满足返回 `status: ok`，否则 `attention_required`；不降级、不安装、不改 PATH。MCP 新增 `toolkit_project_check`（第 7 个工具），CLI 新增 `toolkit-map check`，`--compact` 可省去逐项 `hint` 与 `pathDefault`。
- **跨平台诊断告警引擎（`core/diagnostics.mjs`）**：`scan` 在 macOS / Linux / core 后端上也能写入 `censusSummary.warnings`，覆盖 `STUB`（命令解析到 Store 别名或已登记副本不可执行）、`PATH_ORDER`（PATH 先赢的版本不满足项目声明）、`SHADOWED`（多份可用副本中部分不在 PATH 上）、`MISSING`（声明要求但地图里没有任何满足的可用副本）、`UNDECLARED`（只有 `package.json` 的 `engines` 提到 node）、`PATH_DIRT`（重复/带引号的 PATH 条目）。纯只读、零 spawn，经 `doctor -Bundle` 与 `toolkit://map/summary` 脱敏透出。
- **声明格式 17 → 21**：新增 `.ruby-version`（剥离 rbenv 的 `ruby-` 前缀，`jruby-` 等保留由版本判定报不支持）、`.bun-version`、`.terraform-version` 与 `composer.json`（取 `require.php`）；`package.json` 额外读取 `engines.{npm,pnpm,yarn,bun}` 与 Corepack 的 `packageManager`（去 `+sha512` 完整性哈希，覆盖同名 `engines` 项）。PowerShell 与 `core/` 双端逐行等价。
- **npm 分发与发布包瘦身**：新增根 `package.json`（`toolkit-map` / `toolkit-map-mcp` 两个 `bin`，`engines.node >= 18`，显式 `files` 清单），可用 `npx github:haxsd/toolkit-map#v2.5.0` / `npm i -g github:haxsd/toolkit-map#v2.5.0` 从 GitHub 安装（暂未发布到 npmjs）；运行时 ZIP 改为排除 `docs/assets/`，体积从约 1.5 MB 回到 400 KB 量级，并在发布包测试里加了 < 600 KB 断言。
- **测试与门禁**：新增 `mcp/test/check-diagnostics.test.mjs`（6 类告警正反例、`scan → censusSummary → doctor bundle / summary resource` 脱敏链路、`check` 全场景与 CLI 端到端）；`tests/version-contract.ps1` 与 `mcp/test/core-parity.test.mjs` 补 21 种声明的双端对拍；CI 补 `core/quickstart.mjs`、`core/diagnostics.mjs` 语法检查与新测试文件。
- 地图与 JSON 结果仍使用 schema v2，30 项状态枚举未变。

## v2.4.0 — 跨平台接入闭环、PEP 440 `~=`、`compact` 精简模式与架构图重构

- **跨平台 `setup` 与 `quickstart` 接入闭环**：
  - `core/write.mjs` 新增 `runSetup`（非 Windows 自动生成引用 `node '<repoRoot>/bin/toolkit-map.mjs'` 与 `--map-file` 的规则块，Windows 保持 `scripts/map.ps1` 一致，已有文件原子备份）；`core/readonly.mjs` 的 `runDoctor` 在非 Windows 上支持检验 `bin/toolkit-map.mjs` 规则块。
  - 新增 `core/quickstart.mjs` 与 `bin/toolkit-map.mjs quickstart`（支持 `--mcp`、`--mcp-client cursor|claude|codex|both|all`、`--write-mcp`、`--what-if`、`--json`），在 Windows / macOS / Linux 下统一串联建图写规则、Node 18+ 查找、`--print-config` & `--check` 校验及原子写入（JSON/TOML 均无 BOM），保持 `0` / `1` / `2` 退出码约定。
- **PEP 440 `~=` 兼容发行版操作符**：`core/version.mjs` 与 `scripts/toolkit-common.ps1` 同步支持 `~=`（如 `~=3.11` 与 `~=3.11.2` 及逗号组合范围）；单段 `~=3` 严格拒绝（`requirement_unsupported`）。
- **可选 `compact` 模式与 CLI 人类可读输出优化**：`toolkit_find` 与 `bin/toolkit-map.mjs find --compact` 支持将过多 `candidates` 压缩为最多 5 条精简条目（选中项置顶，附 `candidatesTruncated` 与 `candidateCount`），未传参数保持字节级兼容；优化 `bin/toolkit-map.mjs` 终端输出的诊断项列表与候选概览排版。
- **架构图与发布打包更新**：重绘 `docs/assets/how-it-works.{zh,en}.png` 以适配暗色/浅色主题；`scripts/build-release.ps1` 与 `tests/release-package.ps1` 纳入 `core/quickstart.mjs`。

## v2.3.1 — `resources/read` 现代协议缓存字段与跨平台 CI 修正

- **MCP `resources/read` 现代协议兼容**：在 `2026-07-28` 会话的 `resources/read` 结果中补充规范要求的 `ttlMs: 0` 与 `cacheScope: "private"`，修复官方 TypeScript 客户端 SDK v2 自动协商模式下读取 `toolkit://map/summary` 失败的问题；旧会话响应保持不变。
- **跨平台探测与测试隔离**：修正 Unix 平台 `.cmd`/`.bat` 文件先于 `%` 模板检查返回 `unsupported_probe`；`protectDoctorText` 补全 `HOME` 环境变量脱敏；对拍测试临时目录展开 Windows 8.3 短路径以对齐 PowerShell `[IO.Path]::GetFullPath`，并修复 `.github/workflows/ci.yml` Windows 语法检查步。

## v2.3.0 — 跨平台零依赖内核、CLI、统一分类规则与安全加固

- **零依赖跨平台内核与 CLI**：新增 `core/`（`version` / `classifier` / `declarations` / `storage` / `discovery` / `readonly` / `prober` / `write`）与 `bin/toolkit-map.mjs`，让 `status` / `find` / `doctor` / `scan` / `update` / `add` 完整覆盖 Windows、macOS 与 Linux，发现层补齐 nvm / fnm / uv / pyenv / rustup / SDKMAN / Homebrew / scoop；MCP 服务端通过 `mcp/lib/backend.mjs` 将只读与非 Windows 写动作直连 `core/` 原生快路径（免起 PowerShell），并支持 `TOOLKIT_MAP_BACKEND=auto|core|powershell`。
- **MCP 只读 Resource 与在途取消**：新增 `toolkit://map/summary` Resource（`resources/list` / `resources/read`），由 `core/` 纯只读零 spawn 返回经用户名脱敏的地图概览、逐规范工具摘要及告警；支持 `notifications/cancelled` 中止在途子进程与并发限流排队，只读与维护调用分别限并发与串行。
- **统一分类规则源（`tools.json` v2）**：`scripts/tools.json` 新增 `classification`（`canonicalAliases`、`hostRuntimePatterns`、`managerSegments`），PowerShell 与 `core/` 共用同一份规则；精确识别 Codex、Claude Code、Antigravity、VS Code / Cursor / Windsurf helper 与 JetBrains 运行时为 `ide-host`，消除宽泛目录名误杀。
- **声明解析与版本求值修复**：修复逗号约束的 AND/OR 语义（含比较符、`^`、`~` 为 AND，纯版本号为 OR）；支持 `mise.toml` 内联表、无空格 `#` 注释与空白传统声明文件忽略；扩展至 17 种多生态声明（`mise.local.toml`、`pyproject.toml`、`go.mod`、`rust-toolchain.toml`、`global.json`、`.java-version`、`.sdkmanrc` 等）。
- **安全与稳定性加固**：`install -Url` 默认仅允许 `https://`、校验防 Zip Slip 越界解压并修复单层压平目录碰撞；MCP 强制校验本地绝对路径且默认拒绝 UNC（需 `TOOLKIT_MAP_ALLOW_UNC=1` 放行），值参数采用冒号绑定防前导 `-` 击穿；`.cmd`/`.bat` 探测前检查含 `%` 路径；统一 UTC 时间比较、`doctor -Bundle` 自动脱敏；`quickstart.ps1 -McpClient` 扩展支持 `codex` 与 `all` 原子写入 `~/.codex/config.toml`；消除 `scan` 双重探测并支持无参 `update` 并行预热。
- **打包与文档**：`scripts/build-release.ps1` 与 `tests/release-package.ps1` 纳入 `core/`、`bin/toolkit-map.mjs` 与 `mcp/lib/backend.mjs`；新增 `mcp/test/core-parity.test.mjs` 与 `mcp/test/core-write.test.mjs` 全隔离回归测试；地图与 JSON 结果保持 schema v2 与契约向后兼容。

## v2.2.0 — MCP 协议缓存、Claude Code 插件与维护策略修正

- MCP：2026-07-28 会话的 `tools/list` 结果补上规范要求的 `ttlMs`（3600000）与 `cacheScope: "public"`，修复官方 TypeScript 客户端 SDK v2 自动协商时拒绝工具列表的问题；旧会话结果不变。新增 `mcp/test/sdk-compat` 回归测试与 CI job `mcp-sdk-compat`，用官方 SDK 以旧握手和自动协商两种方式连接真实服务器。
- 新增 Claude Code 插件清单 `.claude-plugin/plugin.json` 与只含本插件的本地目录 `.claude-plugin/marketplace.json`：从本机克隆安装后技能与 MCP 一起加载，MCP 入口使用 `${CLAUDE_PLUGIN_ROOT}`，不写本机绝对路径。未发布到任何公开插件市场。`check-contract` 校验插件版本与 `VERSION` 一致。
- 修复：地图过期时长统一按维护策略计算；地图过期后定向 `update` 不再触发全量重搜。
- 文档：参考手册与 README 补充与 `mise mcp`、`proto mcp` 的区别和并用方式；注明 Volta 上游已停止维护；技能目录补充 Claude Code 的 `~/.claude/skills`；卸载指南补充插件卸载。

## v2.1.0 — agent 按策略自动维护地图

- `find` 新增 `maintenance`：地图年龄、待验证或变化的候选、`required` / `recommended`、建议动作与 `autoAllowed`。`find` 仍不执行候选、不写地图。
- `setup` 写入 `settings.maintenance`：无参数默认预授权定向 `update`；未执行 `setup` 不预授权；`-NoAutoUpdate` 可关闭。`scan` / `add` / `install` 仍需用户确认，`install` 不自动执行。
- agent 规则、MCP 说明、`SKILL.md` 与 `templates/*` 同步维护循环：`autoAllowed:true` 的定向 `update` 执行后重试一次 `find`；地图过期不再导致每次全量 `scan`。
- MCP `toolkit_update` 可在 `find.maintenance.autoAllowed` 为 true 时传 `confirm:true` 执行；`toolkit_scan` / `toolkit_add` 仍先预览并取得明确授权。
- 将 Cursor / VS Code 等编辑器 `resources\app\resources\helpers\` 下的宿主自带运行时归类为 `ide-host`，默认不参与选择；`-AllowIdeHost` 仍可显式启用。维护待办也不会再被宿主候选触发（原计划在 v2.0.1 的修复并入本版本）。
- 地图与 JSON 结果仍使用 schema v2；新增 `settings.maintenance` 与 `maintenance` 字段均为可选，向后兼容。

## v2.0.0 — 严格只读查询与显式维护

- **不兼容变更**：`find` 严格只读，不执行新发现或指纹变化的候选、不写地图，仅选用仍可访问且指纹未变的已验证副本；`-AllowUnverified` 不再受支持。新候选需要用户授权后通过 `scan`、`update` 或 `add` 验证。
- MCP 新增默认预览的 `toolkit_scan`、`toolkit_update`、`toolkit_add`。预览只描述将要执行的动作并标出使用的地图来源；`confirm:true` 只是执行请求，客户端仍须取得用户明确授权。维护可能探测程序，不自动安装或更改 PATH。地图结果必须保留 `schemaVersion`/`action`/`ok`/`status` 契约，未知状态与 `ok:true` 同时出现时按失败处理。
- 保留离线手工登记、备注和偏好；区分项目声明、可用副本与当前 PATH，并改进版本声明解析、管理器目录发现和扫描诊断。旧地图中的环境内部登记会保留，但查询、更新和扫描预热不会选择或执行这些文件。
- 首次接入会校验生成配置和实际将写入的启动命令；Node 启动器指向不同可执行文件时，该文件也必须已在地图中验证且满足版本要求。项目 MCP 配置及规则中的命令行回退都固定本次使用的地图，失败时明确报告部分完成；可用 `-RulesFile` 明确选择 `CLAUDE.md` 等规则文件。
- 拒绝 `.md` 地图文件。已有 Markdown 摘要被修改或属于其他用途时不会覆盖，并返回告警。
- 增强隔离回归与发布门禁；地图和 JSON 结果仍使用 schema v2。

## v1.1.3 — 避免为每次 MCP 调用创建新控制台

- MCP 子 PowerShell 改为继承 MCP server 已有的隐藏控制台：`windowsHide: false`，不再为每次 `toolkit_find` / `toolkit_status` 新建 `conhost.exe`；移除 `-WindowStyle Hidden`，避免隐藏共享控制台。
- 版本探测与超时清理的 `ProcessStartInfo` 改为 `CreateNoWindow = false`，继承当前 PowerShell 的控制台；不再为每次探测创建新的隐藏控制台。
- `quickstart`、`demo`、`build-release` 的子 PowerShell 不再强制隐藏窗口，沿用调用者已有的控制台。
- 不改变扫描、选择、安装或 MCP 契约；修复的是后台调用时控制台窗口一闪而过的来源。

## v1.1.2 — 隐藏后台子进程窗口

- MCP 运行器启动 PowerShell 时增加 `-WindowStyle Hidden`，并显式使用 `windowsHide: true`、`shell: false`；taskkill 同样隐藏。
- 版本探测的 `ProcessStartInfo` 与超时清理的 taskkill 增加 `WindowStyle = Hidden`；`quickstart`、`demo`、`build-release` 的子 PowerShell 也使用隐藏窗口。
- 不改变扫描、选择、安装或 MCP 契约；只修复后台调用时可能一闪而过的控制台窗口。

## v1.1.1 — 发布流程与社区文件收尾

- 纯补丁版本，无运行时行为变更：让最新标签同时包含发布说明、贡献入口、安全策略、行为准则与 PR 模板。
- Release 说明从 `docs/releases/vX.Y.Z.md`（UTF-8）读取；发布门禁检查该文件存在。这修复了 PowerShell 5.1 在 workflow 内联中文字面量时按 ANSI 解码导致的 Release 说明乱码。
- 仓库启用私密漏洞报告，`SECURITY.md` 与私密入口一致；GitHub 社区健康度检查所需的贡献、行为准则、issue/PR 模板齐全。
- 版本号提升到 1.1.1；JSON result v2、地图 v2 与 MCP 工具契约仍按 1.0.0 的冻结规则演进。

## v1.1.0 — 一键写入 MCP 配置与发布门禁

- `quickstart.ps1` 新增 `-WriteMcp`：写入项目级 Cursor `.cursor/mcp.json`（默认）或 Claude Code `.mcp.json`（`-McpClient claude` / `both`）；已有文件先备份、保留其他 `mcpServers`，非法 JSON 拒绝覆盖。`-WhatIf` 仍只预览。
- 发布 workflow 增加发布门禁：先跑 MCP 测试与 `tests/release-gate.ps1`（文案、数据、契约、doctor、quickstart、发布包、地图、扫描、parity），全部通过后才构建运行时包并创建 Release；门禁失败不发布。
- 新增 `tests/quickstart-write.ps1`（假 Node + 临时地图验证合并、备份与 `-WhatIf`）与 `tests/release-gate.ps1`（完整回归入口）。
- Release 说明改从 `docs/releases/vX.Y.Z.md`（UTF-8）读取，避免 Windows PowerShell 5.1 在 workflow 内联中文字面量时按 ANSI 解码；发布门禁同时检查该文件存在。
- 版本号提升到 1.1.0；JSON result v2、地图 v2 与 MCP 工具契约仍按 1.0.0 的冻结规则演进。

## v1.0.0 — MCP 接入、采用层与契约冻结

- 新增 `mcp/` 零依赖 Node 18+ stdio 适配器：`toolkit_find` / `toolkit_status` / `toolkit_doctor` 三个只读工具，内部调用现有 `map.ps1 -Json`；不暴露安装、登记、扫描与更新动作，不修改地图或 PATH。
- 同时支持旧版 `initialize` 会话（2024-11-05 至 2025-11-25）与 2026-07-28 的 `server/discover` 每请求元数据模型；不支持的现代版本返回 `-32022` 并列出受支持版本。stdout 只输出 JSON-RPC，诊断走 stderr；stdin 关闭时等待在途调用结束后退出。
- 新增 `--print-config`（Cursor / Claude Code 的 `mcpServers` JSON、Codex 的 TOML）、`--check`（脱离客户端验证地图）与 `--version`。配置使用 Node 与 `server.mjs` 的绝对路径，避免 PATH 上的旧 Node 启动失败。
- 工具参数只接受 `tool` / `project` / `version` / `rulesFile`；子进程使用参数数组、不经过 shell，默认 120 秒超时；`ok:false` 映射为 `isError:true`，保留地图状态与诊断信息。
- 新增 `docs/mcp.md`，README 中英双语增加 MCP 入口；agent 接入指南与参考手册同步；技能说明增加 MCP 优先、规则文件回退的边界。
- 新增 `scripts/quickstart.ps1`：复用当前源码目录，执行 `setup` 并按需用地图找到 Node 18+，打印 `mcpServers` 配置；支持 `-WhatIf`，不覆盖客户端已有配置。新增 `scripts/demo.ps1` 与 `docs/demo.md`：用临时地图和两个假副本复现“PATH 是 16、项目要 22、地图返回 22”以及 `version_mismatch` 对照，不读写本机地图。
- 测试：`mcp/test` 覆盖协议协商、工具参数、运行器超时/BOM/非零退出、stdio 无日志污染与配置生成；Windows 上用临时地图和假工具跑真实 `map.ps1` 集成测试，包含 MCP 端到端调用与优雅退出。CI 增加 Node 22 的 Windows / Ubuntu MCP job。
- 新增 `docs/contract.md` 与 `schemas/`：冻结 JSON result v2、地图存储 v2、状态枚举（30 项）、MCP 工具名/参数/结果字段与退出码语义；写明 patch/minor/major 兼容策略、弃用窗口和消费方必须遵守的 `ok` 闸门。`schemas/result-v2.schema.json`、`schemas/map-v2.schema.json` 与 `schemas/statuses.json` 是机器可读来源。
- 新增 `tests/check-contract.ps1`：静态检查脚本状态字面量、statuses.json、result schema 枚举与契约文档是否一致；新增 `mcp/test/contract.test.mjs`：在 Windows 上用临时地图校验 `help` / `add` / `find` / `status` / `doctor` / `setup -WhatIf` 与 map.json 是否符合 schema。CI 在 Windows PowerShell 5.1/7、Linux PowerShell 7 与 Node 22 上运行相应检查。
- 新增 `doctor -Bundle`：在结果中附加宿主版本、地图摘要、检查项、映射告警与工具版本，**不包含**候选列表与 PATH 快照；用于收 issue 时减少来回追问。新增 `tests/doctor-bundle.ps1` 覆盖有无地图两种情况。
- 发布流程：新增 `scripts/build-release.ps1`，从标签内容生成运行时 ZIP（剥离顶层 tests/ 与 CI）并计算 SHA256；推送 `vX.Y.Z` 触发 `.github/workflows/release.yml` 校验标签与 `VERSION`、重跑文档/契约检查并创建 Release，只上传这一个运行时包与校验文件。完整源码仍由 GitHub 自动生成的 `Source code (zip/tar.gz)` 提供。
- 版本号提升到 1.0.0；地图 JSON 协议仍为 schemaVersion 2，扫描内核与 PowerShell 5.1/7 契约不变。

## v0.3.0 — 更安全、更快、两端一致的扫描

- 收敛计划 C4 / C5（语义对齐与文档补充）：census.sh 的 STRAY 告警 tool 改为游离工具名（去重、排序后以 / 连接，与 census.ps1 一致），tests/fixtures/census-expected.tsv 去掉 STRAY 的通配符；census.sh 候选根目录改为逐行读取，含空格的路径（如 `/Applications/Android Studio.app/Contents/jbr`、带空格的 `$HOME`）不再被拆开；解析层默认命令与声明命令去重，同一命令不再出现两条；UNDECLARED 判定把当前目录的 .nvmrc / .node-version 也算项目声明；census.ps1 的 powershell / pwsh 版本探测修复（此前会多启动一次进程且版本恒为空，现在只用 `-Command $PSVersionTable` 探测一次）；census-text.tsv 去掉 ps1: / sh: 前缀：PATH_DIRT 文案统一，bootstrap 脚本名与刷新命令改由 census-data.tsv 的 bootstrap / bootstrap-refresh 行（os = win / unix）以占位符传入，check-text 拒绝前缀 key，check-data 要求两边都有这两种行；mise 纳管清单在 census.sh 仍读 `mise ls` 文本（不引入 jq），阶段键两边已一致；文档补充新增工具只改两张数据表、PowerShell 5.1 超时清理与 `-Throttle 1` 说明；smoke.sh 新增空格根目录、去重与 .nvmrc 回归用例。
- 首扫并行探测（收敛计划 P3）：`map.ps1 scan` 先收集所有候选路径，再在 RunspacePool 里并行跑各候选的第一次版本探测，结果写进探测缓存，然后按原顺序逐个建候选（全部命中缓存），所以地图内容与串行一致、启动次数不变。新增 `-Throttle`（scan / setup，默认 min(8, CPU 数)，`-Throttle 1` 即原来的串行）；shim 护栏、缓存写入与 Save-Map 都在主线程，Save-Map 仍只写一次。探测超时保留：PS7 用 `Kill($true)` 结束整棵进程树，Windows PowerShell 5.1 改用 `taskkill /T /F`（.NET Framework 没有整树结束），失败时退回只结束直接子进程。scan 结果的 `probeStats.map` 附带实际 `throttle`。census.ps1 的 `declarations[].tools` 与 `summary.byTool` 改为按工具名排序（此前哈希表键序每次运行不同，JSON、文本与告警顺序跟着变）。probe-cache 增加并行批次与挂住的假工具超时用例，map-contract 增加 `-Throttle 1` 与 `-Throttle 4` 扫描结果（去掉时间字段后）相同的断言。
- 扫描数据外置（收敛计划 C3，不改行为）：探测相对路径（`$script:ProbeRelatives` / `probe_root`）、conda 环境目录与解释器路径、静态候选根目录、解析层默认命令表、约定层命令名与"公认名字"排除表移到同目录的 `scripts/census-data.tsv`（kind<TAB>os<TAB>value），census.ps1 与 census.sh 读同一份；两边现有差异原样写成 os = win / unix 行，没有统一。根目录用 `{APPDATA}` / `{USERPROFILE}` / `{HOME}` / `{MISE_DATA}` 等占位符。缺表或缺必需的 kind 时两个脚本以退出码 2 明确失败。新增 tests/check-data.ps1；smoke.sh 增加缺表用例；scan-guards 单独运行 Get-Resolution 时自行加载数据表。
- 统一探测执行器（收敛计划 P2，不改行为）：toolkit-common.ps1 新增 `Invoke-ToolkitProbe`，返回原始 stdout/stderr、退出码与失败原因（timeout / skipped / unsupported_probe / probe_failed），shim 护栏在任何执行之前；census.ps1 的 `Get-FirstLine` / `Invoke-CaptureWithTimeout` 与地图的 `Get-ProbeText` 改为薄封装，各自的取文本口径不变。原来地图侧按 路径|长度|修改时间 记版本号的 ProbeCache 扩展为执行器里按 路径|长度|修改时间|参数 记原始结果的进程内缓存，census.ps1 的 VersionCache 并入其中；命中缓存不计入 `probeStats.launches`。统一后 .cmd 探测一律用 `cmd /d /s /c`，进程退出后读输出流最多再等 2 秒（不再可能被占着管道的孙进程卡住）。新增 tests/probe-cache.ps1；scan-guards 去掉已无用的 VersionCache 初始化，并断言执行器本身不执行 shim。windows-baseline 改为每个宿主冷启动两轮只计第二轮，宿主按 PS7 → PS5.1 出场。
- 计量（收敛计划 P1，只量不改行为）：census.ps1 / census.sh 的 JSON 新增附加字段 `probeStats {launches, ms}`（版本探测启动的外部进程数与累计耗时，schemaVersion 仍为 1）；`--timing` 两边改用同一组阶段键（census.sh 把原来的 roots 拆成 roots / probe / deep-scan），bash 5 及以上用 EPOCHREALTIME 计到毫秒，文本输出两边同格式并补上合计与探测进程数（census.ps1 原来的合计行丢了数字）。`map.ps1 scan` 的结果新增 `probeStats`（总进程数、探测耗时、整次墙钟及 census/地图分项）。新增 tests/scan-baseline.ps1 与 CI 的 windows-baseline job，在真实 runner 上记录首扫基线；smoke / parity / check-text / map-contract 增加 probeStats 为非负整数的断言。
- 新增 tests/check-sh-vars.sh（CI 的 ubuntu 与 macOS job）：.sh 里 `$VAR` 后紧跟非 ASCII 字符即失败并给出文件与行号，要求写成 `${VAR}`（macOS 的 bash 3.2 会把紧跟的全角字符吞进变量名）；docs/contributing.md 补上这条规则，并修正 version-contract / download-contract 已是独立 CI 步骤的说明。
- census.ps1 与 census.sh 的中英文案合并为同目录的 `scripts/census-text.tsv`（key<TAB>lang<TAB>text），两边读同一份，不再各维护一张表；两边措辞尚未统一的 4 条（PATH_DIRT 文案、DRIFT/MISSING/NO_MISE 处置建议里的 bootstrap 脚本名）用 `ps1:`/`sh:` 前缀分开保存，输出与之前逐字一致。文案表缺失时两个脚本以退出码 2 明确失败。新增 tests/check-text.ps1 检查格式、中英齐全、脚本引用可解析与 `-Lang en` 输出。
- CI：`parity.ps1` 与 `map-smoke.ps1` 增加 PowerShell 7 步骤（census.ps1 与地图动作在 PS7 宿主下也逐条验证）；新增 macOS job，用系统自带的 bash 3.2 做语法检查并跑 `smoke.sh`，守住 census.sh 在 macOS 开箱即用的承诺。
- 测试：census 沙箱的期望告警改由 `tests/fixtures/census-expected.tsv` 统一提供（kind / tool / 字面关键字），`parity.ps1` 与 `smoke.sh` 读同一份，不再各自硬编码、各自漂移；`smoke.sh` 在原有"告警种类"检查之外新增按 JSON 的 kind/tool/关键字断言（纯 awk，不依赖 python3/jq）；`.gitattributes` 钉住 `*.tsv` 为 LF。
- 配方安装强制校验官方 SHA256：下载前依次取配方钉死值、GitHub 发布资产 digest、上游校验文件（gh 的 checksums.txt、rg 的 CertUtil 格式 .sha256）；都取不到返回 `checksum_unavailable` 且不下载，`-Sha256` 与官方值冲突返回 `checksum_conflict`；结果带 `integrity` 说明来源。修复 `$url`/`$Url` 同名（PowerShell 变量不分大小写）导致配方分支无法与 `-Url` 区分的问题。
- adb 改为官方带版本号的 `platform-tools_r37.0.1-win.zip`，钉死 SHA256 并同时校验 Google SDK 仓库清单公布的 SHA-1；其他版本返回 `version_unavailable`，WhatIf 不再需要联网解析 latest。
- 证书重试收窄为吊销检查失败（信任关系 / revocation 类错误），只在 Windows PowerShell 5.1 且本进程开启吊销检查时临时关闭重试一次；PowerShell 7 的 HttpClient 不读 ServicePointManager，原有重试无效，已移除。新增 tests/download-contract.ps1（CI 在 5.1 与 7 下单独运行），install-contract 增加配方校验用例。
- 版本比较不再使用定长整数：日期型构建号等超长数字段（如 `1.2.20240101123456`）不会再让 find 或扫描抛异常；census.ps1 的声明比较同步修复。
- 预发布处理统一：semver 的 `-rc.1` 与 Python 的 `3.12.0rc1`、`a2`、`.dev0` 等都视为预发布，只在完整精确匹配时满足要求（此前 `3.12.0rc1` 会被当成满足 `3.12`）。
- 默认候选排序改用版本排序键：单段版本（`22`）、超长数字段按数值排序，同号正式版优先于预发布；新增表驱动的 tests/version-contract.ps1，CI 在 Windows PowerShell 5.1 / 7 与 Linux PowerShell 7 下单独运行。
- 版本号唯一来源改为根目录 `VERSION`：`help` 读取它，check-docs 校验 README/接入指南中的稳定标签与 CHANGELOG 最新版本一致。
- `map.ps1` 关闭进度条输出，Windows PowerShell 5.1 下载 portable 归档不再被进度刷新拖慢。
- `install -Via winget`：工具名按其他动作规范化并校验，包 ID 不能以 `-` 开头；只把本次安装后新出现的文件标注为 winget 安装，同名旧文件不冒充，多个新文件时不猜测；新建地图直接使用 v2 结构，去掉被 Save-Map 覆盖的无效首选赋值；也搜索用户级 `%LOCALAPPDATA%\Programs`。
- 扫描与探测不再经由脚本型启动器间接执行 shim：npm/npx/pnpm/yarn/corepack 的 `#!/usr/bin/env node` 或"同目录没有 node 就走 PATH"会落到 PATH 上的 node shim。census.sh、census.ps1 与地图探测共用同一套规则，解释器不安全时只登记路径、不执行；smoke.sh 自带假启动器复现该场景。
- 修复 PowerShell 7 在非 UTC 时区下每次 find 都重新探测候选并重写 map.json / map.md：modifiedAt 统一按 UTC ticks 比较，5.1 与 7 行为一致；map-contract 增加连续查询不探测、不写盘的断言。

## v0.2.3 — 首次使用与支持入口

- README 按陌生用户旅程重排：直观场景、稳定版下载、单项目接入、Git 验证与可复制的 agent 验收提示。
- 新增 CI/版本/许可/平台徽章与能力范围表；区分发现、版本选择和有限的自动安装配方。
- 新增故障排查、撤销接入与卸载指南；补齐升级稳定标签、技能入口和规则刷新步骤。
- 新增中文 Bug/功能请求表单与支持链接；保留普通 Issue 入口。
- 发现与安装核心行为不变，预计安装占用 ≥1 GB 的位置确认门槛不变。

## v0.2.2 — 声明与安装边界修复

- 嵌套/点号 mise 工具表不再被忽略；无法解释的工具声明返回 requirement_unsupported，不回退到全局版本。
- 修复 <=22、>22、=22.23 等部分版本比较的范围边界。
- portable 工具移动到最终位置后再次验证；验证失败回滚该次新建目录，不登记失败副本。
- 重复安装仓库内已验证版本改为复用，不下载、不覆盖、不重复登记。
- 补充 Windows 默认脚本执行策略、单次宿主调用和下载 ZIP 标记说明；接入模板与 setup 同步更新。

## v0.2.1 — agent 规则接入与大工具存储选择

- README 明确安装后还需接入前端规则，区分全局与项目使用，新增 Cursor、Codex、Claude Code 指南及可复制通用/MDC 模板。
- setup 生成的规则和技能增加大工具下载前的位置确认：仅预计安装占用 ≥1 GB 时询问；用户已有合适位置偏好时复用。
- 补齐 TOOLCHAIN_ROOT 的临时/持久配置、TEMP 暂存、mise/rustup 的独立存储与缓存边界。已有副本不自动迁移；CLI 本身仍不估算体积或交互询问。

## v0.2.0 — 项目感知与可信发现

- 将机器清单与项目选择分开：find 每次读取当前或指定项目声明，支持 -Project / -Version，项目覆盖全局要求，版本缺失不降级。
- 在地图与两套扫描内核的探测链增加 shim 护栏，支持自定义目录，shim 永不作首选。
- 候选记录 verified/unverified/unavailable/skipped；普通零字节文件不再返回可用；版本探测读取 stdout/stderr、检查退出码并限制等待。
- 修复 PowerShell 7 scan 的宿主路径；PowerShell 专用探测禁用 profile。
- 稳定路径 ID，修复同版本 Prefer；重扫保留手工登记、备注和偏好；局部更新不刷新完整扫描年龄。
- 增加 setup / doctor，支持预览、规则备份、幂等接入；明确区分文件配置与实际 agent 行为。
- 统一地图动作 JSON 协议 v2、错误状态与退出码；v1 地图读取迁移，损坏/未知格式不覆盖。
- 加入进程更新锁、并发回归测试；工具别名/探测/安装配方集中在 tools.json，兼容 rg/ripgrep 的旧仓库目录。
- portable 安装验证实际版本，安装参数不能越出仓库；WhatIf 不联网；安装成功但无法发现文件会明确失败。
- CI 同时验证 PowerShell 5.1/7 的项目选择、接入、并发与扫描护栏，保留 Windows/Unix 扫描一致性检查。

升级说明：JSON 消费方应读取 schemaVersion: 2、ok、status、verification、requirement。默认查询更严格，旧版只有文件存在或版本提示的副本可能不再被选中。完整地图动作仍仅支持 Windows；Unix 保留扫描内核，map.sh 尚未实现。
