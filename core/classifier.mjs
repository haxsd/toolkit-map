// 路径分类与探测安全护栏：与 scripts/toolkit-common.ps1（Test-ToolkitShimPath /
// Test-ToolkitHostRuntimePath / Test-ToolkitProbeSafe / Get-ToolkitCanonicalName）以及
// scripts/map-core.ps1（Get-CandidateSource / Get-CandidateNote / Test-IsEnvInternal）
// 逐项对齐。这里的判定决定"能不能执行探测"，所以任何放宽都是安全回归。

import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS_JSON = fileURLToPath(new URL('../scripts/tools.json', import.meta.url));

let toolsConfigCache = null;

// 与 scripts/toolkit-common.ps1 的 Get-ToolkitToolsClassification 读同一份数据：
// classification 节是分类规则的唯一权威来源。文件缺失或字段损坏时回退到内置默认值。
const FALLBACK_CLASSIFICATION = {
  canonicalAliases: { nodejs: 'node', python3: 'python', golang: 'go', ripgrep: 'rg' },
  hostRuntimePatterns: [
    '\\\\resources\\\\app\\\\resources\\\\helpers\\\\',
    '\\\\\\.cache\\\\codex-runtimes\\\\',
    '\\\\AppData\\\\Local\\\\OpenAI\\\\Codex\\\\',
    '\\\\\\.claude\\\\[^\\\\]*runtimes\\\\',
    '\\\\\\.antigravity\\\\',
    '\\\\jbr\\\\',
    '\\\\(JetBrains|JetBrainsToolbox|IntelliJ[^\\\\]*|IdeaIC[^\\\\]*|PyCharm[^\\\\]*|WebStorm[^\\\\]*|GoLand[^\\\\]*|CLion[^\\\\]*|Rider[^\\\\]*|PhpStorm[^\\\\]*|Android[ ]Studio[^\\\\]*)\\\\'
  ],
  managerSegments: ['nvm', 'fnm', 'volta', 'asdf', 'pyenv', 'scoop', 'uv', 'rustup', '.sdkman']
};

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileClassification(raw) {
  const source = raw && typeof raw === 'object' ? raw : FALLBACK_CLASSIFICATION;
  const aliasObj = source.canonicalAliases && typeof source.canonicalAliases === 'object'
    ? source.canonicalAliases
    : FALLBACK_CLASSIFICATION.canonicalAliases;
  const canonicalAliases = new Map();
  for (const [alias, canonical] of Object.entries(aliasObj)) {
    const key = String(alias).toLowerCase();
    if (key && canonical) canonicalAliases.set(key, String(canonical));
  }
  const patternSource = Array.isArray(source.hostRuntimePatterns) && source.hostRuntimePatterns.length
    ? source.hostRuntimePatterns
    : FALLBACK_CLASSIFICATION.hostRuntimePatterns;
  const hostRuntimePatterns = [];
  for (const item of patternSource) {
    try {
      hostRuntimePatterns.push(new RegExp(String(item), 'i'));
    } catch {
      // 单条规则写坏不该让整个分类失效：跳过它，继续用其余规则。
    }
  }
  const managerSegments = (Array.isArray(source.managerSegments) && source.managerSegments.length
    ? source.managerSegments
    : FALLBACK_CLASSIFICATION.managerSegments
  ).map((segment) => String(segment)).filter(Boolean);
  const managerSegmentRegex = new RegExp(`[\\\\/](${managerSegments.map(escapeRegExp).join('|')})[\\\\/]`, 'i');
  return { canonicalAliases, hostRuntimePatterns, managerSegments, managerSegmentRegex };
}

export function loadToolsConfig() {
  if (!toolsConfigCache) {
    const raw = JSON.parse(readFileUtf8(TOOLS_JSON));
    const tools = raw?.tools && typeof raw.tools === 'object' ? raw.tools : {};
    // 别名表只覆盖 tools.json 里显式声明的（目前只有 rg → ripgrep）；
    // nodejs/python3/jdk 这类同义词在 canonicalToolName 的内置表里。
    const aliasMap = new Map();
    for (const [canonical, entry] of Object.entries(tools)) {
      for (const alias of Array.isArray(entry?.aliases) ? entry.aliases : []) {
        const key = String(alias).toLowerCase();
        if (key && !aliasMap.has(key)) aliasMap.set(key, canonical);
      }
    }
    toolsConfigCache = {
      raw,
      tools,
      recipes: raw?.recipes ?? {},
      aliasMap,
      ...compileClassification(raw?.classification)
    };
  }
  return toolsConfigCache;
}

function readFileUtf8(file) {
  // 去掉 UTF-8 BOM：PS 5.1 的 Set-Content 会带 BOM，JSON.parse 不认。
  return stripBom(readFileSync(file, 'utf8'));
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// 与 Get-ToolkitCanonicalName 保持一致：只映射 tools.json 里声明的同义词（现为 4 个）。
// `py` 是 Windows 独立的 Python Launcher，不是 `python` 的别名（只有 find 查声明时
// 才临时按 python 查），`jdk`/`jre` 同理不在这里合并。
export function canonicalToolName(name) {
  const key = String(name ?? '').toLowerCase();
  const { aliasMap, canonicalAliases } = loadToolsConfig();
  if (aliasMap.has(key)) return aliasMap.get(key);
  return canonicalAliases.get(key) ?? key;
}

export function isWindowsPlatform(platform = process.platform) {
  return platform === 'win32';
}

// 规范化路径：Windows 下转小写、统一反斜杠、去尾反斜杠（保留盘符根 `c:\`）；
// POSIX 下保持大小写、去尾斜杠（保留 `/`）。必须尊重传入的 platform，
// 跨平台对拍测试会在 linux/darwin 模拟上下文里调用它。
export function normalizePath(value, platform = process.platform) {
  const text = String(value ?? '').trim().replace(/^"|"$/g, '');
  if (!text) return '';
  if (isWindowsPlatform(platform)) {
    let full;
    try {
      full = path.win32.resolve(text.replace(/\//g, '\\'));
    } catch {
      return text.toLowerCase();
    }
    const lowered = full.toLowerCase();
    if (/^[a-z]:\\$/.test(lowered)) return lowered;
    return lowered.length > 3 ? lowered.replace(/\\+$/, '') : lowered;
  }
  let full;
  try {
    full = path.posix.resolve(text);
  } catch {
    return text;
  }
  return full === '/' ? '/' : full.replace(/\/+$/, '');
}

export function isUnderRoot(value, root, platform = process.platform) {
  if (!value || !root) return false;
  const p = normalizePath(value, platform);
  const r = normalizePath(root, platform);
  if (!p || !r) return false;
  if (p === r) return true;
  const separator = isWindowsPlatform(platform) ? '\\' : '/';
  return p.startsWith(r.endsWith(separator) ? r : r + separator);
}

// 与 Set-UniqueCandidateIds 字节级一致：对规范化路径的 UTF-8 做 SHA256，
// 结果转大写十六进制再小写（BitConverter 输出带连字符）。
export function candidateIdForPath(value, platform = process.platform) {
  const digest = createHash('sha256').update(normalizePath(value, platform), 'utf8').digest('hex');
  return `path-${digest}`;
}

// 宿主私有运行时：即使出现在 PATH 里也不能默认拿来构建项目。规则本身在
// scripts/tools.json 的 classification.hostRuntimePatterns 里，两份实现不再各写一套。
export function isHostRuntimePath(value) {
  if (!value) return false;
  const p = String(value).replace(/\//g, '\\');
  return loadToolsConfig().hostRuntimePatterns.some((pattern) => pattern.test(p));
}

// 直接暴露编译后的规则数组（与 PS 侧同一份数据源）。
export function hostRuntimePatterns() {
  return loadToolsConfig().hostRuntimePatterns;
}

// shims 是间接层：mise 的 shim 被执行时会触发自动安装，所以只登记路径、不执行。
const VERSIONED_SHIM = /^(node|python|java)[-_]?v?\d.*\.(cmd|bat|ps1|sh)$/i;

export function isShimPath(value, env = process.env, platform = process.platform) {
  if (!value) return false;
  const p = String(value).replace(/\\/g, '/');
  if (/\/shims\//i.test(p)) return true;
  if (VERSIONED_SHIM.test(path.basename(String(value).replace(/\\/g, '/')))) return true;
  const home = envHome(env, platform);
  if (env.MISE_SHIMS_DIR && isUnderRoot(value, env.MISE_SHIMS_DIR, platform)) return true;
  // VOLTA_HOME 里既有 bin 下的 shim，也有 tools/image 下的真运行时：只排除 bin。
  if (env.VOLTA_HOME && isUnderRoot(value, pathJoin(env.VOLTA_HOME, 'bin', platform), platform)) return true;
  if (env.LOCALAPPDATA && isUnderRoot(value, pathJoin(env.LOCALAPPDATA, 'Volta', 'bin', platform), platform)) return true;
  if (home && isUnderRoot(value, pathJoin(home, '.volta', 'bin', platform), platform)) return true;
  return false;
}

export function isStoreAlias(value) {
  return /[\\/]WindowsApps[\\/]/i.test(String(value ?? ''));
}

export function isEnvInternal(value, platform = process.platform) {
  const p = String(value ?? '');
  if (!p) return false;
  if (/[\\/](site-packages|node_modules|\.venv|venv|dist-packages)[\\/]/i.test(p)) return true;
  const base = path.basename(p);
  const baseNoExt = base.replace(/\.[^.]+$/, '');
  if (/[\\/]envs[\\/][^\\/]+[\\/]/i.test(p) && !['python', 'python3', 'java', 'node'].includes(baseNoExt)) return true;
  // Python venv 目录名可以是任意值：检查可执行文件同目录或上一级（Scripts/bin）的 pyvenv.cfg。
  let parent;
  try {
    parent = path.dirname(path.resolve(p));
  } catch {
    return false;
  }
  if (parent && existsSync(pathJoin(parent, 'pyvenv.cfg', platform))) return true;
  const parentBase = path.basename(parent);
  if (parentBase === 'Scripts' || parentBase === 'bin') {
    const envRoot = path.dirname(parent);
    if (envRoot && existsSync(pathJoin(envRoot, 'pyvenv.cfg', platform))) return true;
  }
  return false;
}

// 脚本型启动器（npm/npx/pnpm/yarn/corepack，含 npm22 这类约定名）本身不是 shim，
// 但执行它会再去调用 node：同目录没有 node 时走 PATH，PATH 上的 node 恰好是 shim
// 就等于执行了 shim。与 census.sh 的 probe_safe 同一套规则。
const NODE_LAUNCHER = /^(npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)([-_]?v?\d+(\.\d+){0,3})?$/;

function readShebang(file) {
  // 只读前 256 字节；不是 #! 脚本时返回空串。
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(256);
    const count = readSync(fd, buffer, 0, 256, 0);
    if (count < 3 || buffer[0] !== 0x23 || buffer[1] !== 0x21) return '';
    return buffer.slice(2, count).toString('utf8').split(/\r?\n/)[0].trim();
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 忽略 */ }
    }
  }
}

// Windows 上给 Git Bash / WSL 用的无后缀脚本包装（npm、npx、docker、opencode 等）：
// 它们不是 Win32 可执行格式，既不该被 PATH 发现当成候选，也不该被探测。
// 同目录已有同名 .exe/.cmd/.bat 时通常还存在这些伴生包装文件。
export function isWindowsUnixScript(file, platform = process.platform) {
  if (!isWindowsPlatform(platform)) return false;
  const target = String(file ?? '');
  if (!target || path.win32.extname(target) !== '') return false;
  if (readShebang(target)) return true;
  const dir = path.win32.dirname(target);
  const stem = path.win32.basename(target);
  return ['.exe', '.cmd', '.bat'].some((ext) => fileExists(path.win32.join(dir, stem + ext), platform));
}

export function findPathCommand(name, env = process.env, platform = process.platform) {
  if (!name) return '';
  const PATH = String(env.PATH ?? env.Path ?? '');
  const separator = isWindowsPlatform(platform) ? ';' : ':';
  let exts = [''];
  if (isWindowsPlatform(platform)) {
    exts = String(env.PATHEXT ?? '').split(';').filter(Boolean);
    if (!exts.length) exts = ['.com', '.exe', '.bat', '.cmd'];
    if (path.win32.extname(name)) exts = ['', ...exts];
  }
  for (const raw of PATH.split(separator)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      const file = isWindowsPlatform(platform) ? path.win32.join(dir, name + ext) : path.posix.join(dir, name + ext);
      if (fileExists(file, platform)) return file;
    }
  }
  return '';
}

// 文件是否存在：等价于 statOrLstat 拿到了一个非目录条目，与 PS [IO.File]::Exists 同口径。
//   · .NET 遇到 WindowsApps 下 0 字节的 Store 应用执行别名（IO_REPARSE_TAG_APPEXECLINK）
//     返回 true —— 别名本身是文件，只是目标没装；
//   · Node 的 fs.existsSync 会跟随符号链接，对这类别名返回 false，所以不能直接用 existsSync。
export function fileExists(file, platform = process.platform) {
  const info = statOrLstat(file, platform);
  return Boolean(info && !info.isDirectory());
}

// stat 优先，Windows 下退回 lstat（理由同 fileExists）。返回 null 表示真的不存在。
// 用 throwIfNoEntry: false 而不是 try/catch：单次 find 会对 PATH 上大量路径做探测，
// 抛 ENOENT 异常在 V8 里非常贵，零异常版本是这条热路径的主要提速来源。
export function statOrLstat(file, platform = process.platform) {
  const target = String(file ?? '');
  if (!target) return null;
  let info;
  try {
    info = lstatSync(target, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!info) return null;
  if (!info.isSymbolicLink()) return info;
  try {
    const resolved = statSync(target, { throwIfNoEntry: false });
    if (resolved) return resolved;
  } catch {
    // WindowsApps 0 字节应用执行别名（AppExecLink）stat 会抛 EACCES/ENOENT；
    // .NET [IO.File]::Exists 对其返回 true，所以下面用 lstat 结果对齐 PS 口径。
  }
  return isWindowsPlatform(platform) ? info : null;
}
// 执行该文件做版本探测是否安全：自身不是 shim、#! 解释器（env 按 PATH 解析）不是 shim，
// node 启动器实际会用的 node 也必须安全。解析不出解释器时宁可不执行。
export function isProbeSafe(file, env = process.env, platform = process.platform, depth = 0) {
  if (!file || depth > 3) return false;
  if (isShimPath(file, env, platform)) return false;
  const extension = path.extname(String(file)).toLowerCase();
  // cmd.exe /d /s /c 会在双引号内展开 %VAR%，路径里有 % 的批处理不可信。
  if ((extension === '.cmd' || extension === '.bat') && String(file).includes('%')) return false;

  const shebang = readShebang(file);
  const isScript = Boolean(shebang) || ['.cmd', '.bat', '.ps1', '.sh'].includes(extension);
  if (shebang) {
    const words = shebang.split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    let interpreter = words[0];
    if (path.basename(interpreter) === 'env') {
      const rest = words.slice(1).filter((word) => !word.startsWith('-') && !word.includes('='));
      interpreter = rest.length ? findPathCommand(rest[0], env, platform) : '';
    }
    if (!isProbeSafe(interpreter, env, platform, depth + 1)) return false;
  }
  const stem = path.basename(String(file), extension);
  if (isScript && NODE_LAUNCHER.test(stem)) {
    const dir = path.dirname(String(file));
    let nodePath = '';
    for (const leaf of ['node.exe', 'node']) {
      const sibling = pathJoin(dir, leaf, platform);
      if (existsSync(sibling)) { nodePath = sibling; break; }
    }
    if (!nodePath) nodePath = findPathCommand('node', env, platform);
    if (!isProbeSafe(nodePath, env, platform, depth + 1)) return false;
  }
  return true;
}

export function getWarehouseRoot(env = process.env, platform = process.platform) {
  const root = env.TOOLCHAIN_ROOT || pathJoin(envHome(env, platform), 'toolchains', platform);
  return isWindowsPlatform(platform) ? path.win32.resolve(root) : path.posix.resolve(root);
}

export function getMiseDataDir(env = process.env, platform = process.platform) {
  return env.MISE_DATA_DIR || pathJoin(env.LOCALAPPDATA || envHome(env, platform), 'mise', platform);
}

export function classifySource(value, env = process.env, platform = process.platform) {
  if (!value) return 'manual';
  if (isUnderRoot(value, getWarehouseRoot(env, platform), platform)) return 'warehouse';
  if (isShimPath(value, env, platform) || isUnderRoot(value, getMiseDataDir(env, platform), platform)) return 'manager';
  // 管理器目录段（nvm / fnm / uv / SDKMAN …）来自 tools.json，与 PS 侧同一份规则。
  if (loadToolsConfig().managerSegmentRegex.test(value)) return 'manager';
  if (/[\\/]envs[\\/][^\\/]+[\\/]/i.test(value)) return 'conda-env';
  if (/miniconda|anaconda|miniforge/i.test(value)) return 'conda-base';
  if (isHostRuntimePath(value)) return 'ide-host';
  if (/[\\/](Program Files(?: \(x86\))?|WindowsApps|Windows)[\\/]/i.test(value)) return 'system';
  return 'manual';
}

export function candidateNote(source, value, env = process.env, platform = process.platform) {
  if (isShimPath(value, env, platform)) return 'shim：只登记，不执行探测，不作首选';
  if (isStoreAlias(value)) return '商店应用执行别名：未执行，是否可用未知';
  if (source === 'ide-host') return '宿主/IDE 自带运行时：默认不作首选；明确需要时使用 -AllowIdeHost';
  if (source === 'conda-env') return 'conda 环境内的解释器：默认不作首选';
  return '';
}

export function envHome(env = process.env, platform = process.platform) {
  if (isWindowsPlatform(platform)) return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || env.USERPROFILE || homedir();
}

export function pathJoin(base, ...parts) {
  const platform = parts.pop() ?? process.platform;
  return isWindowsPlatform(platform) ? path.win32.join(base, ...parts) : path.posix.join(base, ...parts);
}

// 只读 stat：不存在或不可访问返回 null，不抛异常。
export function statOrNull(file) {
  try {
    return statSync(file, { bigint: false, throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

export function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 编译后的宿主运行时规则（与 PS 侧读同一份 tools.json）。
export const HOST_RUNTIME_PATTERNS = loadToolsConfig().hostRuntimePatterns;
