<div align="center">

# toolkit-map

**Before an agent types `node`, know which copy it will actually run — and whether that matches the project.**

Discover local copies across platforms, match 21 declaration formats, and return a verified absolute path.

[![CI](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/haxsd/toolkit-map)](https://github.com/haxsd/toolkit-map/releases/latest)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](docs/platform-notes.md)
[![Runtime](https://img.shields.io/badge/Runtime-Node.js%2018%2B%20%7C%20PowerShell%205.1%2F7-informational)](docs/mcp.md)

English · [简体中文](README.md) · [Quick start](#quick-start) · [Reference](docs/reference.md) · [Agent integration](docs/agent-integration.md) · [Changelog](CHANGELOG.md)

</div>

```bash
npx github:haxsd/toolkit-map why node      # read-only, installs nothing; works for python / java / go … too
```

<p align="center"><img src="docs/assets/why-demo.svg" alt="toolkit-map why node: the first PATH hit, Homebrew node 18, does not satisfy the 22 required by .nvmrc; nvm's 22 is shadowed at PATH position 5; a one-line fix follows" width="720"></p>

| Before | With toolkit-map |
|---|---|
| The agent runs `node -v`, sees 18, concludes "this machine only has Node 18", then downgrades code or fails installs | `why node`: the hit is Homebrew's 18, `.nvmrc` wants 22, nvm's 22 sits at PATH position 5, shadowed |
| Bouncing between `which -a`, `echo $PATH` and `.nvmrc` | Resolution chain, shadowed copies, project requirement and a one-line fix on one screen |
| Treating the first PATH hit as the only answer | `find` hands the agent the absolute path that satisfies the project |

The terminal output of `why` is in Chinese (the CLI's only language); `--json` gives the same facts in a machine-readable form.

## The problem

![How toolkit-map works: project requirements + installed copies → toolkit-map find → a verified absolute path](docs/assets/how-it-works.en.png)

AI coding agents usually run `node`, `python` or `git` straight from `PATH`. That breaks when `PATH` points at Node 16 while the project requires Node 22, when several copies exist and the agent cannot tell which one to use, or when `node --version` only says who `PATH` resolves to, not which version the project requires.

`toolkit-map` answers three questions before the tool call:

1. **What does the project require?** It reads 21 multi-ecosystem declaration formats including `mise.local.toml`, `mise.toml`, `.tool-versions`, `.nvmrc`, `.python-version`, `.java-version`, `.ruby-version`, `.bun-version`, `.terraform-version`, `.sdkmanrc`, `rust-toolchain.toml`, `pyproject.toml`, `go.mod`, `global.json`, `package.json` (`engines` and `packageManager`) and `composer.json` (`require.php`).
2. **Which verified copies exist locally?** It scans `PATH`, tool warehouses, version managers (mise / nvm / fnm / uv / pyenv / rustup / SDKMAN / Homebrew / scoop) and manually registered paths.
3. **Which absolute path should be used now?** It returns `path`, `version`, `verification` and `requirement`.

**Lookups are strictly read-only — no installs, no PATH changes, no version guessing.**

- **Millisecond zero-dependency `core/` engine**: MCP read-only lookups run in-process without spawning PowerShell and expose the username-redacted read-only Resource [`toolkit://map/summary`](docs/mcp.md#协议支持);
- **One-shot project precheck**: `check` / `toolkit_project_check` resolves every tool the project declares in a single read-only pass and reports, per tool, the requirement, the actual version, the absolute path and why it failed — plus which failures a targeted `update` could fix;
- **Cross-platform diagnostics**: `scan` now records `STUB`, `PATH_ORDER`, `SHADOWED`, `MISSING`, `UNDECLARED` and `PATH_DIRT` warnings in `censusSummary.warnings` on Windows, macOS and Linux, surfaced (redacted) through `doctor -Bundle` and the read-only Resource;
- **Full cross-platform onboarding & CLI**: `bin/toolkit-map.mjs` and `mcp/server.mjs` support `setup`, `quickstart`, `status`, `find`, `check`, `doctor`, `scan`, `update` and `add` across Windows / macOS / Linux ([platform notes](docs/platform-notes.md#跨平台内核与-cli));
- **Host runtime isolation**: [the shared classification catalog](scripts/tools.json) classifies private runtimes bundled with Codex, Claude Code, Antigravity, VS Code / Cursor and JetBrains as `ide-host` so they never shadow system or manager installs;
- **Explicit maintenance & compact lookups**: map maintenance (`scan` / `update` / `add`) is separate; `setup` pre-authorizes the agent by default to run a targeted `update <tool>` when `find` returns a maintenance suggestion, and there is no pre-authorization until `setup` has been run; `scan` / `add` / `install` still require user confirmation; `toolkit_find` / `find --compact` trims long candidate lists on demand. When no copy satisfies the requirement it returns `version_mismatch` instead of silently falling back; when a declaration cannot be interpreted it returns `requirement_unsupported`. See the [reference](docs/reference.md#和其他工具的区别) for the comparison and a sample result.

## Quick start

**Requirements:** Windows, Windows PowerShell 5.1 or PowerShell 7, and Git. MCP access and the cross-platform CLI require Node.js 18+; the Windows PowerShell map commands do not depend on Node.

Across Windows / macOS / Linux, you can also run the built-in zero-dependency Node core CLI directly from the repository root:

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

Both `quickstart.ps1 -McpClient` and `bin/toolkit-map.mjs quickstart --mcp-client` support `cursor` (default), `claude`, `codex`, `antigravity`, `both` (Cursor + Claude), and `all` (all four).

Install from GitHub (Node 18+, zero runtime dependencies; not published to npmjs yet):

```bash
npx github:haxsd/toolkit-map#v2.5.0 check --project . --json   # read-only project precheck
npx github:haxsd/toolkit-map#v2.5.0 find node --project . --json
npm i -g github:haxsd/toolkit-map#v2.5.0                       # installs toolkit-map and toolkit-map-mcp
```

One paste to download, wire the project and write the project-level MCP config:

```powershell
$project = (Get-Location).Path
$d = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.5.0 --depth 1 https://github.com/haxsd/toolkit-map $d
if ($LASTEXITCODE -ne 0) { throw 'Download failed. For an existing install, follow the upgrade steps instead of overwriting it.' }
$ps = (Get-Process -Id $PID).Path
& $ps -NoProfile -ExecutionPolicy Bypass -File "$d\scripts\quickstart.ps1" -Project $project -Mcp -WriteMcp
```

Read the exit code: `0` means everything completed; `2` means partial success (rules are wired, MCP was not written — for example no Node 18+ or a failed startup check); `1` means project setup failed. `-ExecutionPolicy Bypass` applies to that child process only; if an organization policy rejects it, follow the organization process instead of changing the registry or group policy.

Or do the same steps manually:

```powershell
$project = (Get-Location).Path
$installDir = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.5.0 --depth 1 https://github.com/haxsd/toolkit-map $installDir
$map = Join-Path $installDir 'scripts\map.ps1'
$ps = (Get-Process -Id $PID).Path
function toolkit { & $ps -NoProfile -ExecutionPolicy Bypass -File $map @args }
toolkit setup -Project $project -WhatIf -Json   # preview
toolkit setup -Project $project                 # build the map and write AGENTS.md
toolkit doctor -Project $project -Json          # read-only diagnosis
toolkit find git -Project $project              # read-only lookup
```

Existing installs: [upgrade steps](docs/agent-integration.md#升级与刷新规则). No Git or prefer a ZIP: [ZIP route](docs/agent-integration.md#没有-git-时从-zip-接入). MCP clients can call the map directly; configuration, protocol and acceptance are in [MCP access](docs/mcp.md), and rule locations/templates in [agent integration](docs/agent-integration.md). Claude Code can install the clone as a local plugin that loads the skill and the MCP server together: `claude plugin marketplace add <clone dir>`, then `claude plugin install toolkit-map@toolkit-map`; see [Claude Code plugin](docs/mcp.md#claude-code-插件).

## Safety boundaries

- **Read-only lookups**: `status` / `find` / `check` / `doctor` never install tools, change `PATH` or write configuration; `find` and `check` do not execute new candidates or write the map.
- **Maintenance and installation are explicit**: `scan` / `update` / `add` write the map and may probe local candidates; `install` is a separate action and should start with `-WhatIf`. MCP maintenance returns a preview by default; `confirm:true` is a request to execute, not proof of user authorization.
- **No environment changes**: existing tools are never moved, `PATH` is never modified, the global execution policy is untouched, and credentials are never read.
- **Team repositories**: generated rules and MCP configs contain local absolute paths; do not commit them — each teammate generates their own.
- Local maps, tools, caches and credentials never enter a release package. Full boundaries: [security policy](docs/security-policy.md).

## Docs

[Reference](docs/reference.md) · [Contract](docs/contract.md) · [MCP access](docs/mcp.md) · [2-minute demo](docs/demo.md) · [Agent integration](docs/agent-integration.md) · [Platform notes](docs/platform-notes.md) · [v2.5.0 release notes](docs/releases/v2.5.0.md) · [Storage](docs/storage.md) · [Troubleshooting](docs/troubleshooting.md) · [Uninstall](docs/uninstall.md) · [Development and contributing](docs/development.md) · [Security](docs/security-policy.md) · [Changelog](CHANGELOG.md)

## FAQ

- **Will it pick the latest version when the project has no declaration?** No. The order is `-Version` > project declarations > parent/global declarations > the system default on `PATH`. If `PATH` has Node 16, `find node` returns 16; write a declaration or pass `-Version` when you need another version.
- **Can I see everything the project is missing in one go?** Yes. `toolkit-map check --project .` (or the MCP tool `toolkit_project_check`) lists every declared tool, whether it resolves, which version is missing and where to look next.
- **Does it move tools or change `PATH`?** No. Existing copies stay where they are; `install` is a separate, explicit action.
- **Is mise required?** No. Discovery, registration and lookup work without mise; use it when the project needs a full manager environment.
- **How is this different from `mise mcp` or `proto mcp`?** Those servers only see and install the versions their own manager handles. toolkit-map looks up copies already on the machine (including ones no version manager owns), read-only, and returns a verified absolute path that matches the project declaration; it does not install. You can connect both; see the [comparison](docs/reference.md#与-mise-mcpproto-mcp-的关系).
- **Is Volta still supported?** Volta shims and install directories are still recognized. Upstream Volta has declared itself unmaintained and recommends migrating to mise, so toolkit-map adds no new Volta-specific support.
- **Can I undo it?** Yes — remove the integration rules, MCP config entries and skill links while keeping existing tools; see [uninstall](docs/uninstall.md).

## Contributing and license

Issues and PRs are welcome. Start with the [development and contributing guide](docs/development.md); for bugs and feature requests use the [issue templates](https://github.com/haxsd/toolkit-map/issues/new/choose) and include reproduction steps plus the output of `doctor -Bundle -Json` (automatically redacted by default, though double-checking paths before pasting is still recommended).

Source, protocol, generic examples and recipes are [MIT](LICENSE) licensed.
