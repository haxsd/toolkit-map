<div align="center">

# toolkit-map

**Before an agent types `node`, know which copy it will actually run — and whether that matches the project.**

Cross-platform, zero-dependency local toolchain lookup & version selection — matches 21 project declarations, isolates IDE-private runtimes, and returns verified absolute paths without touching `PATH`.

[![CI](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/haxsd/toolkit-map/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/haxsd/toolkit-map)](https://github.com/haxsd/toolkit-map/releases/latest)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](docs/platform-notes.md)
[![Runtime](https://img.shields.io/badge/Runtime-Node.js%2018%2B%20%7C%20PowerShell%205.1%2F7-informational)](docs/mcp.md)

English · [简体中文](README.md) · [Quick start](#quick-start) · [Output](#what-it-looks-like) · [MCP tools](#mcp-integration-and-tools) · [Reference](docs/reference.md) · [Changelog](CHANGELOG.md)

</div>

```bash
npx github:haxsd/toolkit-map why node      # read-only, installs nothing; works for python / java / go … too
```

<p align="center"><img src="docs/assets/why-demo.svg" alt="toolkit-map why node: the first PATH hit, Homebrew node 18, does not satisfy the 22 required by .nvmrc; nvm's 22 is shadowed at PATH position 5; a one-line fix follows" width="720"></p>

| Before | With toolkit-map |
| --- | --- |
| The agent runs `node -v`, sees 18, concludes "this machine only has Node 18", then downgrades code or fails installs | `why node`: the hit is Homebrew's 18, `.nvmrc` wants 22, nvm's 22 sits at PATH position 5, shadowed |
| Bouncing between `which -a`, `echo $PATH` and `.nvmrc` | Resolution chain, shadowed copies, project requirement and a one-line fix on one screen |
| Treating the first PATH hit as the only answer | `find` hands the agent the absolute path that satisfies the project |

The terminal output of `why` is in Chinese (the CLI's only language); `--json` gives the same facts in a machine-readable form.

## Why toolkit-map

![How toolkit-map works: project requirements + local tool map → toolkit-map find → a verified absolute path or strict failure](docs/assets/how-it-works.en.png)

`node --version` only tells you who wins on `PATH`, not what the project requires or which other copies exist locally. When AI coding agents invoke bare commands, they easily hit stale runtimes, IDE-private binaries, or Store stub aliases.

- **Strictly read-only, millisecond zero-dep engine**: `core/` resolves in-process (MCP skips spawning PowerShell), never installs, never edits `PATH`, and never silently downgrades (returns `version_mismatch` when unmatched, `requirement_unsupported` when unparseable).
- **21 declaration formats + one-shot precheck**: `check` / `toolkit_project_check` resolves every tool the project declares in one pass with required version, actual version, absolute path, and failure reason.
- **Cross-platform discovery & host runtime isolation**: scans `PATH`, tool warehouses, mise / nvm / fnm / uv / pyenv / rustup / SDKMAN / Homebrew / scoop, and manually registered paths on Windows / macOS / Linux; [the shared classification catalog](scripts/tools.json) tags runtimes bundled with Codex, Claude Code, Antigravity, VS Code / Cursor, and JetBrains as `ide-host` so they never shadow system installs by default.
- **Explicit maintenance & redacted diagnostics**: `setup` pre-authorizes only targeted `update <tool>` by default while `scan` / `add` / `install` still require confirmation; `scan` records `STUB` / `PATH_ORDER` / `SHADOWED` / `MISSING` / `UNDECLARED` / `PATH_DIRT` warnings across all three platforms, surfaced (redacted) through `doctor -Bundle` and the read-only Resource.

| Capability | Bare `PATH` | `mise mcp` / `proto mcp` | `toolkit-map` |
| --- | :---: | :---: | :---: |
| Reads project declarations | No | Yes | Yes (21 formats) |
| Finds unmanaged local copies | First winner only | Own manager only | Yes |
| Returns verified absolute path & proof | No | Partial | Yes |
| Zero installs / zero `PATH` edits on lookup | Yes | Tool-dependent | Strictly read-only |
| Isolates IDE-private runtimes | No | No | Yes |

`toolkit-map` complements `mise mcp` and `proto mcp` — connect them together: look up existing copies with `toolkit-map`, and let your version manager handle installs. See the [comparison](docs/reference.md#和其他工具的区别).

## What it looks like

One-shot project precheck (`toolkit-map check --project . --json`):

```json
{
  "action": "check",
  "ok": false,
  "status": "attention_required",
  "summary": { "total": 2, "ok": 1, "failed": 1, "mismatch": 0, "missing": 1, "unsupported": 0 },
  "items": [
    { "tool": "node", "ok": true, "status": "ok", "version": "22.5.1", "path": "/opt/node-22/bin/node", "reason": "requirement_match" },
    { "tool": "python", "ok": false, "status": "not_found", "requirement": { "version": ">=3.12", "source": "/work/app/mise.toml" } }
  ],
  "maintenance": { "required": true, "autoAllowed": false, "autoUpdateTools": [] }
}
```

Single-tool lookup (`toolkit-map find node --project . --compact --json`, key fields):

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

Want a zero-side-effect walkthrough first? Run the [2-minute demo](docs/demo.md) (uses a temporary map and never touches `~/.toolkit/map.json`).

## Quick start

The cross-platform CLI and MCP server require only **Node.js 18+** (zero runtime dependencies). On Windows without Node, **PowerShell 5.1 / 7 + Git** can run `scripts/map.ps1` / `scripts/quickstart.ps1` directly.

### Option 1: 30-second zero-clone try (recommended, all platforms)

Not published to npmjs yet — run or install globally straight from GitHub:

```bash
npx github:haxsd/toolkit-map#v2.6.0 why node                            # explain the PATH resolution chain
npx github:haxsd/toolkit-map#v2.6.0 check --project . --json            # read-only project precheck
npx github:haxsd/toolkit-map#v2.6.0 find node --project . --compact --json
npm i -g github:haxsd/toolkit-map#v2.6.0                                # installs toolkit-map and toolkit-map-mcp
```

### Option 2: One-command project rules & MCP setup

**Cross-platform (Windows / macOS / Linux)**:

```bash
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map ~/toolkit-map
node ~/toolkit-map/bin/toolkit-map.mjs quickstart --project . --mcp --mcp-client cursor --write-mcp
```

**Windows PowerShell**:

```powershell
$project = (Get-Location).Path
$d = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map $d
if ($LASTEXITCODE -ne 0) { throw 'Download failed. For an existing install, follow the upgrade steps instead of overwriting it.' }
$ps = (Get-Process -Id $PID).Path
& $ps -NoProfile -ExecutionPolicy Bypass -File "$d\scripts\quickstart.ps1" -Project $project -Mcp -WriteMcp
```

Both `--mcp-client` and `-McpClient` accept `cursor` (default), `claude`, `codex`, `antigravity`, `both` (Cursor + Claude), and `all` (all four).

**Claude Code plugin**: load the skill and MCP server together straight from your clone — run `claude plugin marketplace add <clone dir>`, then `claude plugin install toolkit-map@toolkit-map`. See [Claude Code plugin](docs/mcp.md#claude-code-插件).

<details>
<summary>Exit codes, manual PowerShell setup & full CLI commands</summary>

**`quickstart` exit codes**: `0` completed; `2` partial success (rules wired, MCP config not written — e.g. missing Node 18+ or failed startup check); `1` project setup failed. `-ExecutionPolicy Bypass` applies only to that child process; if an organization policy rejects it, follow the organization process instead of editing the registry or group policy.

**Manual PowerShell setup**:

```powershell
$project = (Get-Location).Path
$installDir = Join-Path $env:USERPROFILE 'Projects\toolkit-map'
git clone --branch v2.6.0 --depth 1 https://github.com/haxsd/toolkit-map $installDir
$map = Join-Path $installDir 'scripts\map.ps1'
$ps = (Get-Process -Id $PID).Path
function toolkit { & $ps -NoProfile -ExecutionPolicy Bypass -File $map @args }
toolkit setup -Project $project -WhatIf -Json   # preview
toolkit setup -Project $project                 # build the map and write AGENTS.md
toolkit doctor -Project $project -Json          # read-only diagnosis
toolkit find git -Project $project              # read-only lookup
```

**All cross-platform CLI commands** (from the clone directory, or `toolkit-map` after global install):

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

Existing installs: [upgrade steps](docs/agent-integration.md#升级与刷新规则). No Git or prefer a ZIP: [ZIP route](docs/agent-integration.md#没有-git-时从-zip-接入).

</details>

<details>
<summary>Supported 21 project declaration formats</summary>

Read in priority order from highest to lowest (see the [reference](docs/reference.md)):

- **Multi-tool managers (6)**: `mise.local.toml`, `.mise.local.toml`, `mise.toml`, `.mise.toml`, `.mise/config.toml`, `.tool-versions`
- **Node.js / Bun (4)**: `.nvmrc`, `.node-version`, `.bun-version`, `package.json` (`engines` and Corepack `packageManager`)
- **Python (2)**: `.python-version`, `pyproject.toml` (`requires-python`)
- **Java (2)**: `.java-version`, `.sdkmanrc`
- **Rust / Go / .NET (4)**: `rust-toolchain.toml`, `rust-toolchain`, `go.mod`, `global.json`
- **Ruby / PHP / Terraform (3)**: `.ruby-version`, `composer.json` (`require.php`), `.terraform-version`

</details>

## MCP integration and tools

The stdio server entry is `mcp/server.mjs` (zero npm dependencies); read-only queries run straight on the in-process `core/` fast path.

| Name | Kind | Purpose | Side effects / confirmation |
| --- | --- | --- | --- |
| `toolkit_project_check` | Tool | Precheck every tool the project declares (`compact:true` optional) | Read-only |
| `toolkit_find` | Tool | Return a verified absolute path + `maintenance` hints (`compact:true` optional) | Read-only |
| `toolkit_status` | Tool | Report map existence, staleness, and `PATH` changes | Read-only |
| `toolkit_doctor` | Tool | Verify host setup, map freshness, and project rule wiring | Read-only |
| [`toolkit://map/summary`](docs/mcp.md#协议支持) | Resource | Username-redacted map overview, tool summaries, and warnings | Read-only |
| `toolkit_update` | Tool | Targeted re-probe for a tool or existing entries | Writes map; `setup` pre-authorizes targeted `update` by default |
| `toolkit_scan` | Tool | Full machine scan to refresh the map | Writes map & may probe candidates; preview by default, confirm first |
| `toolkit_add` | Tool | Register an existing local copy and preference | Writes map & may probe candidates; preview by default, confirm first |

> `why` is CLI-only and not exposed via MCP (it may run a version probe under the same guards as `scan`).

Supports Cursor, Claude Code, Codex, and Antigravity. Full configuration, protocol compatibility, and verification live in [MCP access](docs/mcp.md) and [agent integration](docs/agent-integration.md).

## Safety boundaries

- **Read-only lookups**: `status` / `find` / `check` / `doctor` never install tools, change `PATH`, or write configuration, and never execute new candidates or write the map. CLI `why` likewise never writes the map or edits `PATH`, though it may probe versions under the same guards as `scan`.
- **Explicit maintenance & installs**: `scan` / `update` / `add` write the map and may probe local candidates; `install` is a separate command (start with `-WhatIf`). MCP maintenance previews by default; `confirm:true` is a request to execute, not proof of user authorization.
- **Zero intrusion**: existing tools are never moved, `PATH` is untouched, global execution policies are untouched, and credentials are never read.
- **Team repository hygiene**: generated rules and MCP configs contain local absolute paths; do not commit them — each teammate generates their own.

Local maps, tools, caches, and credentials never enter a release package. Full details: [security policy](docs/security-policy.md).

## Documentation

- **Getting started**: [2-minute demo](docs/demo.md) · [Agent integration](docs/agent-integration.md) · [MCP access](docs/mcp.md) · [Platform notes](docs/platform-notes.md#跨平台内核与-cli)
- **Specs & reference**: [Reference](docs/reference.md) · [Contract](docs/contract.md) · [Security policy](docs/security-policy.md)
- **Operations**: [Storage & large installs](docs/storage.md) · [Troubleshooting](docs/troubleshooting.md) · [Uninstall](docs/uninstall.md)
- **Releases & contributing**: [v2.6.0 release notes](docs/releases/v2.6.0.md) · [Changelog](CHANGELOG.md) · [Development and contributing](docs/development.md)

## FAQ

- **Will it pick the latest version when no declaration exists?** No. Order is `-Version` > project declarations > parent/global declarations > system default on `PATH`. If `PATH` points to Node 16, it returns 16.
- **Can I check everything a project is missing in one call?** Yes. Run `toolkit-map check --project .` or call `toolkit_project_check` via MCP.
- **Does it move tools or change `PATH`?** No. Existing copies stay put; `install` is a separate, explicit command.
- **Is mise required?** No. Discovery, registration, and lookup work without mise.
- **How does it differ from `mise mcp` or `proto mcp`?** Those manage their own installs; `toolkit-map` read-only discovers existing local copies (including unmanaged ones) and returns verified absolute paths. Both can be connected side by side. See the [comparison](docs/reference.md#与-mise-mcpproto-mcp-的关系).
- **Is Volta still supported?** Existing shims and install directories are still recognized, but no new Volta support is added since upstream is unmaintained.
- **Can I undo it?** Yes — remove the rules, MCP config entries, and skill links while keeping existing tools. See [uninstall](docs/uninstall.md).

## Contributing and license

Issues and PRs are welcome. Start with [development and contributing](docs/development.md); for bugs and feature requests use the [issue templates](https://github.com/haxsd/toolkit-map/issues/new/choose) and attach reproduction steps plus `doctor -Bundle -Json` output (redacted by default; still double-check paths before posting).

Source, protocol, generic examples, and recipes are [MIT](LICENSE) licensed.
