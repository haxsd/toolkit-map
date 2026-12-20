// 候选发现：与 scripts/map-core.ps1 的 Get-PathHits / Get-WarehouseHits /
// Get-ManagerHits / Get-ToolCandidatePaths / New-Candidate -NoProbe 对齐。
//
// 严格只读、**绝不 spawn 任何进程**：这里只做目录枚举与 stat，
// 版本探测必须由上层显式授权的 update / scan / add 完成。

import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  canonicalToolName,
  classifySource,
  candidateNote,
  envHome,
  getMiseDataDir,
  getWarehouseRoot,
  isEnvInternal,
  isShimPath,
  isStoreAlias,
  fileExists,
  isUnderRoot,
  isWindowsPlatform,
  isWindowsUnixScript,
  statOrLstat,
  loadToolsConfig,
  normalizePath,
  pathJoin
} from './classifier.mjs';

const EXECUTABLE_EXTENSIONS = ['.exe', '.cmd', '.bat', ''];

// 非 Windows 上可执行文件没有扩展名：多查 .exe/.cmd 只会白跑 stat，
// 而 `node.exe` 在 Unix 上本来就不是能执行的工具。
function leafExtensions(platform) {
  return isWindowsPlatform(platform) ? EXECUTABLE_EXTENSIONS : [''];
}

let pathDirsCache = { source: null, dirs: null };

// 一次 find 里 New-Candidate 会被调几十次；每次都拆一遍 PATH 是白烧 CPU。
export function getNormalizedPathDirs(env = process.env, platform = process.platform) {
  const PATH = String(env.PATH ?? env.Path ?? '');
  if (pathDirsCache.source !== PATH) {
    const separator = isWindowsPlatform(platform) ? ';' : ':';
    pathDirsCache = {
      source: PATH,
      dirs: new Set(PATH.split(separator).filter((dir) => dir.trim()).map((dir) => normalizePath(dir, platform)))
    };
  }
  return pathDirsCache.dirs;
}

function walkFiles(dir, platform = process.platform, depth = 0, limit = 6, out = []) {
  if (depth > limit) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = pathJoin(dir, entry.name, platform);
    if (entry.isDirectory()) {
      // 版本目录下的包内容（node_modules、site-packages）在 walk 阶段就剪掉。
      if (/^(node_modules|site-packages|dist-packages|\.git)$/i.test(entry.name)) continue;
      walkFiles(full, platform, depth + 1, limit, out);
    } else if (entry.isFile()) out.push(full);
  }
  return out;
}

function nameMatches(file, name, platform = process.platform) {
  const base = path.basename(file);
  const extension = path.extname(base);
  const stem = extension ? base.slice(0, -extension.length) : base;
  return stem === name && leafExtensions(platform).includes(extension.toLowerCase());
}

function pathHits(name, env, platform) {
  const PATH = String(env.PATH ?? env.Path ?? '');
  const separator = isWindowsPlatform(platform) ? ';' : ':';
  const seen = new Set();
  const out = [];
  for (const raw of PATH.split(separator)) {
    const dir = raw.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
    if (!dir) continue;
    if (isWindowsPlatform(platform)) {
      // Windows 上同目录已有 .exe/.cmd/.bat 时，.ps1 与无后缀（Git Bash 用的）包装只是附庸，
      // 不该被当成独立候选，否则它们永远无法在 Win32 下探测而卡在 unverified / skipped。
      const nativeExts = ['.exe', '.cmd', '.bat'];
      const native = nativeExts.map((ext) => pathJoin(dir, name + ext, platform)).filter((file) => fileExists(file, platform));
      if (native.length) {
        for (const file of native) {
          const key = file.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(file);
        }
        continue;
      }
      for (const ext of ['.exe', '.cmd', '.bat', '.ps1', '']) {
        const file = pathJoin(dir, name + ext, platform);
        if (!fileExists(file, platform)) continue;
        if (ext === '' && isWindowsUnixScript(file, platform)) continue;
        const key = file.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(file);
      }
      continue;
    }
    const file = pathJoin(dir, name, platform);
    if (!fileExists(file, platform)) continue;
    const key = file.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(file);
  }
  return out;
}

function warehouseHits(name, env, platform) {
  const { tools } = loadToolsConfig();
  const folderNames = Array.isArray(tools[name]?.warehouseNames) ? tools[name].warehouseNames : [name];
  const out = [];
  for (const folder of folderNames) {
    const dir = pathJoin(getWarehouseRoot(env, platform), folder, platform);
    if (!existsSync(dir)) continue;
    for (const file of walkFiles(dir, platform)) if (nameMatches(file, name, platform)) out.push(file);
  }
  return out;
}

function managerHits(name, env, platform) {
  const out = [];
  const push = (file) => { if (file && !isShimPath(file, env, platform)) out.push(file); };

  // mise installs：<data>/installs/<tool>/<version>/...（固定两层版本目录）
  const miseRoot = getMiseDataDir(env, platform);
  const miseFolders = [name, ...(name === 'rg' ? ['ripgrep'] : [])];
  for (const folder of miseFolders) {
    const dir = pathJoin(miseRoot, 'installs', folder, platform);
    if (!existsSync(dir)) continue;
    for (const file of walkFiles(dir, platform)) if (nameMatches(file, name, platform)) push(file);
  }

  const home = envHome(env, platform);
  const windows = isWindowsPlatform(platform);
  const voltaRoots = [env.VOLTA_HOME, windows && env.LOCALAPPDATA && pathJoin(env.LOCALAPPDATA, 'Volta', platform), home && pathJoin(home, '.volta', platform)]
    .filter((root) => root && existsSync(pathJoin(root, 'tools', 'image', name, platform)));
  const fnmRoots = [env.FNM_DIR, windows && env.APPDATA && pathJoin(env.APPDATA, 'fnm', platform), windows && env.LOCALAPPDATA && pathJoin(env.LOCALAPPDATA, 'fnm', platform), !windows && home && pathJoin(home, '.local', 'share', 'fnm', platform)]
    .filter((root) => root && existsSync(pathJoin(root, 'node-versions', platform)));
  const scoopRoots = [env.SCOOP, home && pathJoin(home, 'scoop', platform)]
    .filter((root) => root && existsSync(pathJoin(root, 'apps', platform)));
  const plugin = name === 'node' ? 'nodejs' : name === 'go' ? 'golang' : name;
  const asdfRoots = [env.ASDF_DATA_DIR, home && pathJoin(home, '.asdf', platform)]
    .filter((root) => root && existsSync(pathJoin(root, 'installs', plugin, platform)));
  const scoopNames = name === 'node' ? [name, 'nodejs', 'nodejs-lts'] : [name];

  const globs = [];
  for (const ext of leafExtensions(platform)) {
    for (const base of [...new Set(voltaRoots)]) {
      globs.push([base, 'tools', 'image', name, '*', name + ext]);
      globs.push([base, 'tools', 'image', name, '*', 'bin', name + ext]);
    }
    if (name === 'node') {
      for (const base of [...new Set(fnmRoots)]) {
        globs.push([base, 'node-versions', '*', 'installation', name + ext]);
        if (!windows) globs.push([base, 'node-versions', '*', 'installation', 'bin', name + ext]);
      }
    }
    for (const base of [...new Set(scoopRoots)]) {
      for (const folder of scoopNames) {
        globs.push([base, 'apps', folder, '*', name + ext]);
        globs.push([base, 'apps', folder, '*', 'bin', name + ext]);
      }
    }
    for (const base of [...new Set(asdfRoots)]) {
      globs.push([base, 'installs', plugin, '*', 'bin', name + ext]);
      globs.push([base, 'installs', plugin, '*', name + ext]);
    }
  }
  for (const glob of globs) for (const file of expandGlob(glob, platform)) push(file);

  // 其余管理器只有"一层版本目录"，用固定深度匹配；缺管理器时先剪枝，零开销。
  for (const ext of leafExtensions(platform)) {
    if (name === 'node') {
      const nvmRoots = [env.NVM_HOME, windows && env.APPDATA && pathJoin(env.APPDATA, 'nvm', platform), !windows && env.NVM_DIR, !windows && home && pathJoin(home, '.nvm', platform)]
        .filter((root) => root && existsSync(root));
      for (const base of [...new Set(nvmRoots)]) {
        for (const file of expandGlob([base, 'v*', name + ext], platform)) push(file);
        if (windows) continue;
        // nvm（Unix）把可执行文件放在 versions/node/vX.Y.Z/bin/。
        for (const file of expandGlob([base, 'versions', 'node', 'v*', 'bin', name + ext], platform)) push(file);
      }
    }
    if (name === 'python') {
      const uvRoots = [
        env.UV_PYTHON_INSTALL_DIR,
        windows && env.APPDATA && pathJoin(env.APPDATA, 'uv', 'python', platform),
        windows && env.LOCALAPPDATA && pathJoin(env.LOCALAPPDATA, 'uv', 'python', platform),
        !windows && home && pathJoin(home, '.local', 'share', 'uv', 'python', platform)
      ].filter((root) => root && existsSync(root));
      for (const base of [...new Set(uvRoots)]) {
        // uv 的安装目录形如 cpython-3.12.3-linux-x86_64-gnu/bin/python3。
        for (const file of expandGlob([base, '*', 'bin', name + ext], platform)) push(file);
        for (const file of expandGlob([base, '*', name + ext], platform)) push(file);
      }
      const pyenvRoots = [
        env.PYENV_ROOT,
        windows && home && pathJoin(home, '.pyenv', 'pyenv-win', platform),
        !windows && home && pathJoin(home, '.pyenv', platform)
      ].filter((root) => root && existsSync(pathJoin(root, 'versions', platform)));
      for (const base of [...new Set(pyenvRoots)]) {
        for (const file of expandGlob([base, 'versions', '*', 'bin', name + ext], platform)) push(file);
        for (const file of expandGlob([base, 'versions', '*', name + ext], platform)) push(file);
      }
    }
    if (name === 'rustc' || name === 'cargo') {
      const rustupRoots = [env.RUSTUP_HOME, home && pathJoin(home, '.rustup', platform)]
        .filter((root) => root && existsSync(pathJoin(root, 'toolchains', platform)));
      for (const base of [...new Set(rustupRoots)]) for (const file of expandGlob([base, 'toolchains', '*', 'bin', name + ext], platform)) push(file);
    }
    if (name === 'java' || name === 'javac') {
      for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']].filter((root) => root && existsSync(root))) {
        for (const vendor of ['Eclipse Adoptium', 'Java', 'Microsoft', 'Amazon Corretto', 'Zulu', 'Semeru']) {
          const vendorDir = pathJoin(base, vendor, platform);
          if (!existsSync(vendorDir)) continue;
          for (const file of expandGlob([vendorDir, '*', 'bin', name + ext], platform)) push(file);
        }
      }
      if (!windows) {
        // Unix：SDKMAN!（ASDF 之外最常见的 JDK 管理器）与可选的 sdkman 根。
        const sdkmanRoots = [env.SDKMAN_CANDIDATES_DIR, home && pathJoin(home, '.sdkman', 'candidates', platform)];
        for (const base of [...new Set(sdkmanRoots)].filter((root) => root && existsSync(pathJoin(root, 'java', platform)))) {
          for (const file of expandGlob([base, 'java', '*', 'bin', name + ext], platform)) push(file);
        }
      }
    }
    if (name === 'go') {
      const goDirs = [
        windows && 'C:\\Go',
        env.ProgramFiles && pathJoin(env.ProgramFiles, 'Go', platform),
        env['ProgramFiles(x86)'] && pathJoin(env['ProgramFiles(x86)'], 'Go', platform),
        !windows && env.GOROOT
      ].filter((dir) => dir && existsSync(dir));
      for (const goDir of [...new Set(goDirs)]) for (const file of expandGlob([goDir, 'bin', name + ext], platform)) push(file);
    }
  }
  if (!windows) {
    // Homebrew：Intel 在 /usr/local，Apple Silicon 在 /opt/homebrew。
    const brewPrefixes = ['/opt/homebrew', '/usr/local'];
    const toolDir = { node: 'node' }[name] ?? name;
    for (const prefix of brewPrefixes) {
      const binDir = pathJoin(prefix, 'bin', platform);
      if (!existsSync(binDir)) continue;
      for (const file of pathHitsFromDir(binDir, name, platform)) push(file);
      const cellarDir = pathJoin(prefix, 'Cellar', toolDir, platform);
      if (existsSync(cellarDir)) for (const file of expandGlob([cellarDir, '*', 'bin', name], platform)) push(file);
      const optDir = pathJoin(prefix, 'opt', toolDir, 'bin', platform);
      if (existsSync(optDir)) for (const file of expandGlob([optDir, name], platform)) push(file);
    }
  }
  return out;
}

// 在单个目录里按名字找可执行文件（brew 的 bin 里是指向 Cellar 的符号链接）。
function pathHitsFromDir(dir, name, platform) {
  const out = [];
  for (const ext of leafExtensions(platform)) {
    const file = pathJoin(dir, name + ext, platform);
    if (fileExists(file, platform)) out.push(file);
  }
  return out;
}

// 只展开 "字面目录 / * / 字面文件名" 这类固定深度模式；不支持递归通配。
function expandGlob(segments, platform) {
  const out = [];
  const step = (index, current) => {
    if (index >= segments.length) { if (existsSync(current)) out.push(current); return; }
    const segment = segments[index];
    if (!segment) return;
    if (!segment.includes('*')) {
      step(index + 1, pathJoin(current, segment, platform));
      return;
    }
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    const pattern = new RegExp(`^${segment.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
    for (const entry of entries) {
      if (!pattern.test(entry.name)) continue;
      if (index + 1 >= segments.length && !entry.isFile()) continue;
      step(index + 1, pathJoin(current, entry.name, platform));
    }
  };
  step(0, '');
  return out;
}

function expandEnvironmentVariables(text, env) {
  return String(text ?? '').replace(/%([^%]+)%/g, (all, name) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === String(name).toLowerCase());
    return key && env[key] ? env[key] : all;
  });
}

export function discoverToolCandidatePaths(canonicalNameValue, env = process.env, platform = process.platform) {
  if (!/^[a-z0-9][a-z0-9._+-]*$/.test(String(canonicalNameValue ?? ''))) return [];
  const { tools } = loadToolsConfig();
  const name = canonicalNameValue;
  const paths = [];
  const searchNames = name === 'python' ? [name, 'python3'] : [name];
  for (const searchName of searchNames) {
    paths.push(...pathHits(searchName, env, platform));
    paths.push(...warehouseHits(searchName, env, platform));
    paths.push(...managerHits(searchName, env, platform));
  }
  for (const location of Array.isArray(tools[name]?.locations) ? tools[name].locations : []) {
    if (!location) continue;
    const file = expandEnvironmentVariables(location, env);
    if (existsSync(file)) paths.push(file);
  }

  const seen = new Set();
  const out = [];
  for (const file of paths) {
    const key = normalizePath(file, platform);
    if (seen.has(key) || isEnvInternal(file, platform)) continue;
    seen.add(key);
    out.push(file);
  }
  return out;
}

// 对齐 New-Candidate -NoProbe：只 stat，不执行、不探测版本。
export function buildNoProbeCandidate(filePath, env = process.env, platform = process.platform) {
  const full = isWindowsPlatform(platform) ? path.win32.resolve(filePath) : path.posix.resolve(filePath);
  const source = classifySource(full, env, platform);
  const shim = isShimPath(full, env, platform);
  const info = statOrLstat(full, platform);
  const isContainer = Boolean(info?.isDirectory());
  const length = info && !isContainer ? info.size : -1;

  let verification = 'unverified';
  let usable = null;
  if (shim || isStoreAlias(full) || isEnvInternal(full, platform)) { verification = 'skipped'; usable = null; }
  else if (!info || isContainer || length === 0) { verification = 'unavailable'; usable = false; }

  const dirKey = normalizePath(path.dirname(full), platform);
  const reachable = getNormalizedPathDirs(env, platform).has(dirKey);
  return {
    id: '',
    path: full,
    version: '',
    source,
    reachable,
    isShim: shim,
    verification,
    usable,
    checkedAt: '',
    size: length,
    modifiedAt: info ? new Date(info.mtimeMs).toISOString() : '',
    note: candidateNote(source, full, env, platform)
  };
}

export { canonicalToolName, isUnderRoot };
