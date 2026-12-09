// MCP 执行器路由：只读动作走 core/ 原生快路径（不启动 PowerShell）；
// 写动作（scan/update/add）在 Windows 上默认仍交给 scripts/map.ps1
// （那里有 OS mutex 与 census 协同，是双端对拍过的权威实现），
// 非 Windows 平台没有可靠的 PowerShell，于是自动走 core 写内核。
//
// 什么时候强制回 PowerShell：
//   · TOOLKIT_MAP_BACKEND=powershell
//   · 显式指定了 TOOLKIT_MAP_SCRIPT / TOOLKIT_MAP_POWERSHELL（测试或用户自定义脚本）
// 什么时候在 Windows 上也走 core：
//   · TOOLKIT_MAP_BACKEND=core

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWindowsPlatform } from '../../core/classifier.mjs';
import { READ_ONLY_ACTIONS, runReadOnlyAction } from '../../core/readonly.mjs';
import { WRITE_ACTIONS, runWriteAction } from '../../core/write.mjs';
import { MapRunError, runMap as defaultRunMap } from './runner.mjs';

export const BACKEND_MODES = ['auto', 'powershell', 'core'];

function defaultRepoRoot() {
  return path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
}

/**
 * 创建一个执行器，签名与 runMap 一致：(action, options, config) => Promise<result>。
 */
export function createMapBackend({
  runPs = defaultRunMap,
  env = process.env,
  platform = process.platform,
  repoRoot = defaultRepoRoot()
} = {}) {
  return async function runWithBackend(action, options = {}, config = {}) {
    const mode = String(env.TOOLKIT_MAP_BACKEND || 'auto').toLowerCase();
    const override = Boolean(env.TOOLKIT_MAP_SCRIPT || env.TOOLKIT_MAP_POWERSHELL);
    const name = String(action ?? '').toLowerCase();
    const readOnly = READ_ONLY_ACTIONS.includes(name);
    const write = WRITE_ACTIONS.includes(name);
    // check 只存在于 core 内核（map.ps1 没有 check 动作）：只要没有显式指定自定义脚本，就走 core。
    const coreOnly = name === 'check' && !override;
    const useCore = coreOnly
      || (!override && mode !== 'powershell'
        && (readOnly || (write && (mode === 'core' || !isWindowsPlatform(platform)))));

    if (!useCore) return runPs(action, options, config);
    if (config?.signal?.aborted) {
      throw new MapRunError('cancelled', `${action} was cancelled before it started`);
    }

    const mapFile = config?.mapFile ?? env.TOOLKIT_MAP_FILE ?? env.TOOLKIT_MAP ?? '';
    const effectiveOptions = mapFile && !options.mapFile ? { ...options, mapFile } : options;
    const context = { env, platform, repoRoot, signal: config?.signal ?? null };
    if (readOnly) return runReadOnlyAction(name, effectiveOptions, context);
    return runWriteAction(name, effectiveOptions, context);
  };
}
