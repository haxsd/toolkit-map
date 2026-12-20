// 多生态声明解析：与 scripts/toolkit-common.ps1 的 Read-ToolkitDeclaredTools /
// Get-ToolkitDeclarations / Remove-TomlInlineComment 逐行等价。
//
// 只读：这里不执行任何工具，也不写任何文件。解析不出来的声明记为 unsupported，
// 上层据此返回 requirement_unsupported，而不是把"看不懂"当成"没有声明"。

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { canonicalToolName, envHome, isWindowsPlatform, pathJoin } from './classifier.mjs';

// 顺序按 mise 官方的配置文件优先级：local 变体覆盖普通文件，mise.* 覆盖 .tool-versions，
// 之后才是各语言自己的传统声明，最后是 package.json 这类间接来源。
export const PROJECT_FILES = [
  'mise.local.toml',
  '.mise.local.toml',
  'mise.toml',
  '.mise.toml',
  '.mise/config.toml',
  '.tool-versions',
  '.nvmrc',
  '.node-version',
  '.python-version',
  '.java-version',
  '.ruby-version',
  '.bun-version',
  '.terraform-version',
  '.sdkmanrc',
  'rust-toolchain.toml',
  'rust-toolchain',
  'package.json',
  'composer.json',
  'pyproject.toml',
  'go.mod',
  'global.json'
];

// 声明文件存在但内容没有可用约束时不留条目；mise 的标准声明例外：
// 否则 find 会把"声明看不懂"误当成"没有声明"并降级到别的副本。
export const ALWAYS_RECORD = ['mise.local.toml', '.mise.local.toml', 'mise.toml', '.mise.toml', '.mise/config.toml', '.tool-versions'];

function readText(file) {
  const text = readFileSync(file, 'utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function splitLines(text) {
  return text.split(/\r?\n/);
}

// TOML 的行内注释：`#` 出现在字符串之外才开始注释。逐字符扫描，遇到引号就跳过配对引号，
// 避免把 `"a#b"` 里的 # 当注释，也支持 `["20","22"]#comment` 这种 # 前没空格的写法。
export function removeTomlInlineComment(text) {
  const value = String(text ?? '');
  if (!value) return '';
  let quote = '';
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i += 1; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '#') return value.slice(0, i);
  }
  return value;
}

const KEY_PATTERN = '(?:[A-Za-z0-9_-]+|"[^"]+"|\'[^\']+\')';
const STRING_PATTERN = '(?:"[^"]*"|\'[^\']*\')';
const PAIR_PATTERN = `(?<key>${KEY_PATTERN})\\s*=\\s*(?<value>${STRING_PATTERN})`;

function recordPair(tools, unsupported, rawKey, rawValue) {
  const key = canonicalToolName(String(rawKey).replace(/^"|"$/g, '').replace(/^'|'$/g, ''));
  const value = removeTomlInlineComment(rawValue).trim();
  let match = /^(["'])([^"']*)\1\s*$/.exec(value);
  if (match) { tools[key] = match[2]; return; }
  // 数组是"接受这些版本中的任意一个"：用 || 连接，交给版本比较按 OR 处理。
  if (/^\[\s*(?:["'][^"']+["']\s*,?\s*)*\]\s*$/.test(value)) {
    const items = [...value.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    if (items.length) tools[key] = items.join(' || ');
    else unsupported.push(key);
    return;
  }
  // 单行内联表：mise 里常见 node = { version = "22", postinstall = "..." }。
  match = /(?:^|[{,\s])version\s*=\s*(["'])([^"']+)\1/.exec(value);
  if (match) { tools[key] = match[2]; return; }
  unsupported.push(key);
}

const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];

function readPackageJson(tools, unsupported, text) {
  // package.json 是 Node 生态的声明源：文档损坏或 engines 取值不合法不能当成"没有约束"，
  // 但也不能阻塞 git 之类的无关工具查询。
  let pkg;
  try { pkg = JSON.parse(text); } catch { pkg = null; }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) { unsupported.push('node'); return; }

  if (Object.prototype.hasOwnProperty.call(pkg, 'engines')) {
    const engines = pkg.engines;
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) unsupported.push('node');
    else {
      if (Object.prototype.hasOwnProperty.call(engines, 'node')) {
        if (typeof engines.node === 'string' && engines.node.trim()) tools.node = engines.node;
        else unsupported.push('node');
      }
      for (const manager of PACKAGE_MANAGERS) {
        if (!Object.prototype.hasOwnProperty.call(engines, manager)) continue;
        const value = engines[manager];
        if (typeof value === 'string' && value.trim()) tools[manager] = value;
        else unsupported.push(manager);
      }
    }
  }

  // packageManager 是 Corepack 的规范写法（pnpm@9.1.0+sha512...），比 engines 里的同名校验更明确。
  if (Object.prototype.hasOwnProperty.call(pkg, 'packageManager')) {
    const raw = typeof pkg.packageManager === 'string' ? pkg.packageManager.trim() : '';
    const match = raw ? /^(npm|pnpm|yarn|bun)@([^\s+]+)(?:\+[^\s]+)?$/i.exec(raw) : null;
    if (match) tools[match[1].toLowerCase()] = match[2];
    else if (raw) {
      const namePart = raw.split('@')[0].toLowerCase();
      if (PACKAGE_MANAGERS.includes(namePart)) unsupported.push(namePart);
    }
  }
}

function readComposerJson(tools, unsupported, text) {
  // composer.json 只取 require.php：那是 PHP 运行时约束，其它包版本与工具链无关。
  let doc;
  try { doc = JSON.parse(text); } catch { doc = null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { unsupported.push('php'); return; }
  if (!Object.prototype.hasOwnProperty.call(doc, 'require')) return;
  const requires = doc.require;
  if (!requires || typeof requires !== 'object' || Array.isArray(requires)) { unsupported.push('php'); return; }
  if (!Object.prototype.hasOwnProperty.call(requires, 'php')) return;
  if (typeof requires.php === 'string' && requires.php.trim()) tools.php = requires.php;
  else unsupported.push('php');
}

function readGlobalJson(tools, unsupported, text) {
  // dotnet SDK 的 global.json：只有 sdk.version 是版本约束。
  let doc;
  try { doc = JSON.parse(text); } catch { doc = null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { unsupported.push('dotnet'); return; }
  if (!Object.prototype.hasOwnProperty.call(doc, 'sdk')) return;
  const sdk = doc.sdk;
  if (!sdk || typeof sdk !== 'object' || Array.isArray(sdk)) { unsupported.push('dotnet'); return; }
  if (!Object.prototype.hasOwnProperty.call(sdk, 'version')) return;
  if (typeof sdk.version === 'string' && sdk.version.trim()) tools.dotnet = sdk.version;
  else unsupported.push('dotnet');
}

function readGoMod(tools, text) {
  // toolchain 优先于 go 指令；两者都只给主次版本。
  let goLine = '';
  for (const line of splitLines(text)) {
    const t = removeTomlInlineComment(line).trim();
    const toolchain = /^toolchain\s+go(v?\d+(?:\.\d+){1,2})/.exec(t);
    if (toolchain) { tools.go = toolchain[1].replace(/^v/, ''); goLine = ''; break; }
    const go = /^go\s+(v?\d+(?:\.\d+){1,2})/.exec(t);
    if (!goLine && go) goLine = go[1];
  }
  if (goLine) tools.go = goLine.replace(/^v/, '');
}

function readRustToolchain(tools, unsupported, text, base) {
  // 裸文本形态只有一个 toolchain 名；toml 形态在 [toolchain] 里写 channel。
  let channel = '';
  for (const line of splitLines(text)) {
    const t = removeTomlInlineComment(line).trim();
    if (!t || t.startsWith('#')) continue;
    const match = /^channel\s*=\s*(["'])([^"']+)\1/.exec(t);
    if (match) { channel = match[2]; break; }
    if (base === 'rust-toolchain' && !t.startsWith('[')) { channel = t; break; }
  }
  if (channel) { tools.rustc = channel; tools.cargo = channel; }
  else if (base === 'rust-toolchain.toml') unsupported.push('rustc');
}

function readPyproject(tools, unsupported, text) {
  // PEP 621 的 requires-python 可写字符串，也可由 build backend 动态生成。
  // 字段缺失不算约束；字段存在却解析不了才必须报"无法判定"。
  let inProject = false;
  let found = false;
  for (const line of splitLines(text)) {
    const t = removeTomlInlineComment(line).trim();
    if (!t) continue;
    const section = /^\[\[?(?<section>[^\]]+)\]\]?/.exec(t);
    if (section) { inProject = section.groups.section.trim() === 'project'; continue; }
    if (!inProject) continue;
    const requires = /^requires-python\s*=\s*(?<v>.+)$/.exec(t);
    if (requires) {
      found = true;
      const value = requires.groups.v.trim();
      const quoted = /^(["'])(?<s>[^"']+)\1$/.exec(value);
      if (quoted) tools.python = quoted.groups.s;
      else unsupported.push('python');
      break;
    }
  }
  if (!found && /dynamic\s*=\s*\[[^\]]*requires-python/.test(text)) unsupported.push('python');
}

function readSdkmanrc(tools, unsupported, text) {
  // sdkman 的 java=21.0.1-tem 这类写法：只要 java 这一项。
  for (const line of splitLines(text)) {
    const t = removeTomlInlineComment(line).trim();
    const match = /^java\s*=\s*(.+)$/.exec(t);
    if (!match) continue;
    const value = match[1].trim().replace(/^"|"$/g, '').replace(/^'|'$/g, '');
    if (value) tools.java = value;
    else unsupported.push('java');
    break;
  }
}

function readTomlLike(tools, unsupported, text, base) {
  let inTools = false;
  let atRoot = true;
  let continuation = '';
  for (const line of splitLines(text)) {
    const t = removeTomlInlineComment(line).trim();
    if (!t || t.startsWith('#')) continue;
    if (base === '.tool-versions') {
      const match = /^(\S+)\s+(.+?)(?:\s+#.*)?$/.exec(t);
      if (match) {
        const name = canonicalToolName(match[1]);
        tools[name] = match[2].replace(/\s+/g, ',');
      }
      continue;
    }
    // 多行值属于原来的键，其续行不能让无关工具变成 unsupported。
    if (continuation) {
      if (/\]\s*(?:#.*)?$/.test(t)) continuation = '';
      continue;
    }
    const header = /^\[\[?\s*(.+?)\s*\]\]?/.exec(t);
    if (header) {
      const section = header[1];
      atRoot = false;
      inTools = /^(tools|"tools"|'tools')$/.test(section);
      const nested = /^(?:tools|"tools"|'tools')\s*\.\s*([A-Za-z0-9_-]+|"[^"]+"|'[^']+')/.exec(section);
      if (nested) unsupported.push(canonicalToolName(nested[1].replace(/^"|"$/g, '').replace(/^'|'$/g, '')));
      continue;
    }
    if (!inTools) {
      const dotted = /^(?:tools|"tools"|'tools')\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/.exec(t);
      if (atRoot && dotted) {
        const key = /^(?:tools|"tools"|'tools')\s*\.\s*([A-Za-z0-9_-]+|"[^"]+"|'[^']+')/.exec(t)[1];
        recordPair(tools, unsupported, key, dotted[1]);
      } else if (atRoot) {
        const inline = /^(?:tools|"tools"|'tools')\s*=\s*(.+)$/.exec(t);
        if (inline) {
          const body = removeTomlInlineComment(inline[1]).trim();
          const table = new RegExp(`^\\{\\s*${PAIR_PATTERN}(?:\\s*,\\s*${PAIR_PATTERN})*\\s*,?\\s*\\}\\s*$`);
          if (table.test(body)) {
            for (const pair of body.matchAll(new RegExp(PAIR_PATTERN, 'g'))) {
              recordPair(tools, unsupported, pair.groups.key, pair.groups.value);
            }
          } else unsupported.push('*');
        }
      }
      continue;
    }
    const dottedInTools = /^([A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*\./.exec(t);
    if (dottedInTools) {
      unsupported.push(canonicalToolName(dottedInTools[1].replace(/^"|"$/g, '').replace(/^'|'$/g, '')));
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/.exec(t);
    if (pair) {
      const rawKey = pair[1];
      const rawValue = pair[2].trim();
      if (rawValue.startsWith('[') && !/\]\s*$/.test(rawValue)) {
        continuation = canonicalToolName(rawKey.replace(/^"|"$/g, '').replace(/^'|'$/g, ''));
        unsupported.push(continuation);
        continue;
      }
      recordPair(tools, unsupported, rawKey, rawValue);
    } else unsupported.push('*');
  }
  if (continuation) unsupported.push('*');
}

// 单行声明文件 → 工具名。rbenv 之外的命名前缀不在这里改写，交给版本判定报不支持。
const SINGLE_LINE_FILES = new Map([
  ['.nvmrc', 'node'],
  ['.node-version', 'node'],
  ['.python-version', 'python'],
  ['.java-version', 'java'],
  ['.ruby-version', 'ruby'],
  ['.bun-version', 'bun'],
  ['.terraform-version', 'terraform']
]);

export function readDeclaredTools(file) {
  const tools = {};
  const unsupported = [];
  const base = path.basename(String(file)).toLowerCase();
  let text;
  try { text = readText(file); } catch { return { tools, unsupported: ['*'] }; }

  if (base === 'package.json') readPackageJson(tools, unsupported, text);
  else if (base === 'composer.json') readComposerJson(tools, unsupported, text);
  else if (SINGLE_LINE_FILES.has(base)) {
    // 空文件不是"声明了空版本"，而是没有任何约束；写进工具表会让 find 拿到空要求。
    const name = SINGLE_LINE_FILES.get(base);
    const lines = splitLines(text)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    // pyenv 允许 .python-version 写多行，逐行是"尝试顺序"（OR 语义）。
    if (base === '.python-version' && lines.length > 1) tools[name] = lines.join(' || ');
    // rbenv 接受 ruby-3.3.0 这种前缀；jruby- 等其它前缀保留，交给版本判定报不支持。
    else if (lines.length) tools[name] = base === '.ruby-version' ? lines[0].replace(/^ruby-/i, '') : lines[0];
  } else if (base === 'global.json') readGlobalJson(tools, unsupported, text);
  else if (base === 'go.mod') readGoMod(tools, text);
  else if (base === 'rust-toolchain.toml' || base === 'rust-toolchain') readRustToolchain(tools, unsupported, text, base);
  else if (base === 'pyproject.toml') readPyproject(tools, unsupported, text);
  else if (base === '.sdkmanrc') readSdkmanrc(tools, unsupported, text);
  else readTomlLike(tools, unsupported, text, base);

  return { tools, unsupported };
}

// 向上遍历目录至根 + 全局配置。返回 [{ scope, path, tools, unsupported }]，顺序与 map.ps1 一致。
export function getDeclarations(projectPath, env = process.env, platform = process.platform) {
  const out = [];
  const seen = new Set();
  const start = projectPath
    ? (isWindowsPlatform(platform) ? path.win32.resolve(projectPath) : path.posix.resolve(projectPath))
    : process.cwd();
  if (!existsSync(start)) {
    const error = new Error(`项目目录不存在：${start}`);
    error.code = 'invalid_project';
    throw error;
  }
  let dir = start;
  for (;;) {
    for (const name of PROJECT_FILES) {
      const file = pathJoin(dir, name, platform);
      if (!existsSync(file)) continue;
      const data = readDeclaredTools(file);
      const supported = Object.keys(data.tools).length > 0;
      if (supported || data.unsupported.length > 0 || ALWAYS_RECORD.includes(name)) {
        out.push({ scope: 'project', path: file, tools: data.tools, unsupported: data.unsupported });
      }
      seen.add(file.toLowerCase());
    }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }

  const globalFiles = [];
  if (env.MISE_CONFIG_FILE) globalFiles.push(env.MISE_CONFIG_FILE);
  if (env.MISE_CONFIG_DIR) globalFiles.push(pathJoin(env.MISE_CONFIG_DIR, 'config.toml', platform));
  else if (env.XDG_CONFIG_HOME) globalFiles.push(pathJoin(env.XDG_CONFIG_HOME, 'mise', 'config.toml', platform));
  else if (envHome(env, platform)) globalFiles.push(pathJoin(envHome(env, platform), '.config', 'mise', 'config.toml', platform));
  if (env.APPDATA) globalFiles.push(pathJoin(env.APPDATA, 'mise', 'config.toml', platform));
  if (envHome(env, platform)) globalFiles.push(pathJoin(envHome(env, platform), '.tool-versions', platform));

  for (const file of globalFiles) {
    if (!existsSync(file) || seen.has(String(file).toLowerCase())) continue;
    const data = readDeclaredTools(file);
    out.push({ scope: 'global', path: file, tools: data.tools, unsupported: data.unsupported });
  }
  return out;
}

// 合并成 工具名 → 版本要求：项目声明优先于全局声明，先出现的胜出。
export function getDeclaredVersions(declarations) {
  const out = {};
  const ordered = [
    ...declarations.filter((item) => item.scope === 'project'),
    ...declarations.filter((item) => item.scope !== 'project')
  ];
  for (const declaration of ordered) {
    for (const [key, value] of Object.entries(declaration.tools ?? {})) {
      const name = canonicalToolName(key);
      if (!Object.prototype.hasOwnProperty.call(out, name)) out[name] = String(value);
    }
  }
  return out;
}


// ---------- Monorepo / Tauri 子项目声明（仅供 check 使用）----------
// 真实仓库（Rust workspace + Tauri 前端）常把 engines 放在 apps/*、crates/*/ui、
// workspace members 里；只向上扫父目录会漏掉它们。这里做有界、只读的一层/两层发现。
const SUBPROJECT_SKIP_SEGMENT = /^(\.git|node_modules|target|dist|build|out|\.next|\.nuxt|\.venv|venv|__pycache__|vendor|third_party|archive|tests|test|__tests__|fixtures|examples|docs|benchmarks|support|\..*)$/i;
const SUBPROJECT_SCAN_LIMIT = 30;

function isExcludedSubdir(relPath) {
  return String(relPath).split(/[\\/]+/).some((seg) => SUBPROJECT_SKIP_SEGMENT.test(seg));
}

function listSubdirectories(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function readCargoWorkspaceMembers(project, p) {
  const file = p.join(project, 'Cargo.toml');
  if (!existsSync(file)) return [];
  let text = '';
  try { text = readText(file); } catch { return []; }
  const section = /(?:^|\n)\s*\[workspace\]\s*([\s\S]*?)(?=\n\s*\[|\s*$)/.exec(text);
  if (!section) return [];
  const block = /(?:^|\n)\s*members\s*=\s*\[([\s\S]*?)\]/.exec(section[1]);
  if (!block) return [];
  return [...block[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1].trim()).filter(Boolean);
}

function readPackageWorkspaces(project, p) {
  const file = p.join(project, 'package.json');
  if (!existsSync(file)) return [];
  let pkg = null;
  try { pkg = JSON.parse(readText(file)); } catch { return []; }
  let workspaces = pkg?.workspaces;
  if (workspaces && !Array.isArray(workspaces) && Array.isArray(workspaces.packages)) workspaces = workspaces.packages;
  if (!Array.isArray(workspaces)) return [];
  return workspaces
    .filter((item) => typeof item === 'string' && item.trim() && !item.trim().startsWith('!'))
    .map((item) => item.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter(Boolean);
}

function subprojectCandidateDirs(project, p) {
  const dirs = [];
  const seen = new Set();
  const add = (rel) => {
    const norm = String(rel ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!norm || norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.split('/').includes('..')) return;
    if (isExcludedSubdir(norm)) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(norm);
  };

  for (const member of readCargoWorkspaceMembers(project, p)) {
    const norm = member.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!norm) continue;
    add(norm);
    if (norm.endsWith('/src-tauri')) {
      const parent = norm.slice(0, -'/src-tauri'.length);
      add(parent);
      add(`${parent}/ui`);
    }
  }

  for (const pattern of readPackageWorkspaces(project, p)) {
    if (pattern === '*' || pattern === '**') continue;
    if (pattern.endsWith('/*')) {
      const base = pattern.slice(0, -2);
      for (const name of listSubdirectories(p.join(project, ...base.split('/')))) add(`${base}/${name}`);
    } else if (!pattern.includes('*')) {
      add(pattern);
    }
  }

  for (const base of ['apps', 'packages', 'crates', 'services']) {
    for (const name of listSubdirectories(p.join(project, base))) {
      add(`${base}/${name}`);
      if (base === 'crates') add(`${base}/${name}/ui`);
      if (base === 'apps') add(`${base}/${name}/src-tauri`);
    }
  }
  for (const name of ['frontend', 'backend', 'web', 'ui', 'desktop', 'server', 'client']) add(name);
  return dirs;
}

// 返回子项目声明 [{ scope: 'subproject', path, tools, unsupported }]，与根目录声明同形。
export function getSubprojectDeclarations(projectPath, env = process.env, platform = process.platform) {
  if (!projectPath) return [];
  const p = isWindowsPlatform(platform) ? path.win32 : path.posix;
  const project = p.resolve(String(projectPath));
  if (!existsSync(project)) return [];
  const out = [];
  const seenFiles = new Set();
  let checked = 0;
  for (const rel of subprojectCandidateDirs(project, p)) {
    if (checked >= SUBPROJECT_SCAN_LIMIT) break;
    const dir = p.join(project, ...rel.split('/'));
    if (!existsSync(dir)) continue;
    checked += 1;
    for (const name of PROJECT_FILES) {
      const file = pathJoin(dir, name, platform);
      if (!existsSync(file)) continue;
      const key = String(file).toLowerCase();
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      let data;
      try { data = readDeclaredTools(file); } catch { continue; }
      if (Object.keys(data.tools).length > 0 || data.unsupported.length > 0) {
        out.push({ scope: 'subproject', path: file, tools: data.tools, unsupported: data.unsupported });
      }
    }
  }
  out.sort((a, b) => (String(a.path) < String(b.path) ? -1 : String(a.path) > String(b.path) ? 1 : 0));
  return out;
}
