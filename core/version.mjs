// 版本求值器：与 scripts/toolkit-common.ps1 的 Test-ToolkitVersionSatisfies /
// Test-ToolkitRequirementSupported / Split-ToolkitRequirementAlternatives 逐行等价。
//
// 所有数字段都按"去掉前导零的数字串"比较（先比长度再按序数比），
// 不走 Number/BigInt：1.2.20240101123456 这类日期型构建号在 PowerShell 里
// 曾经直接抛异常，这里也不会溢出。

const OPERATOR_TERM = /(~=|>=|<=|!=|==|>|<|=)\s*v?(\d+(?:\.\d+){0,2})/g;
const OPERATOR_ONLY = /^(?:\s*(?:~=\s*v?\d+\.\d+(?:\.\d+)?|(?:>=|<=|!=|==|>|<|=)\s*v?\d+(?:\.\d+){0,2})\s*)+$/;
const ANY_VERSION = new Set(['latest', 'stable', 'system', 'any', '*']);

// 把版本要求拆成"备选项"列表：每一项内部是必须同时满足的条件集合（AND）。
//   · `||` 与 `;` 是明确的"或者"；
//   · 逗号的含义取决于内容：一旦任一侧带比较符/^/~，它就是 npm 风格的"并且"
//     （`>=18,<22` 拆成两个独立候选的话，任何版本都算满足）；
//     两侧都是纯版本号时仍是"或者"（`20,22` 在 .tool-versions 与 Java 发行版
//     写法里一直表示两个可接受版本）。
export function splitRequirementAlternatives(wanted) {
  const out = [];
  if (wanted === undefined || wanted === null || String(wanted).trim() === '') return out;
  for (const part of String(wanted).split(/\|\||;/)) {
    const text = part.trim();
    if (!text) continue;
    const segments = text
      .split(',')
      .map((segment) => segment.trim())
      .filter((segment) => segment);
    const hasOperator = segments.some((segment) => /^[~^<>=!]/.test(segment));
    if (segments.length > 1 && hasOperator) out.push(segments.join(' '));
    else for (const segment of segments) out.push(segment);
  }
  return out;
}

// 去掉前导零的数字串；全零或空返回 '0'。
export function normalizeSegment(digits) {
  const text = String(digits ?? '').replace(/^0+/, '');
  return text || '0';
}

// 逐段比较两个数字段数组，缺失的段按 0；返回 -1 / 0 / 1。
export function compareVersionParts(left = [], right = []) {
  const l = Array.isArray(left) ? left : [left];
  const r = Array.isArray(right) ? right : [right];
  const count = Math.max(l.length, r.length);
  for (let i = 0; i < count; i += 1) {
    const a = normalizeSegment(i < l.length ? l[i] : '0');
    const b = normalizeSegment(i < r.length ? r[i] : '0');
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

// 数字串加一（用于 ^ ~ 与部分版本的上界），同样不经过定长整数。
export function stepVersionSegment(digits) {
  const chars = normalizeSegment(digits).split('');
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    if (chars[i] !== '9') {
      chars[i] = String(Number(chars[i]) + 1);
      return chars.join('');
    }
    chars[i] = '0';
  }
  return `1${chars.join('')}`;
}

// 预发布：semver 的 "-xxx"，以及 Python/JDK 等不带连字符的写法
// （3.12.0rc1、3.13.0a2、1.0.dev0）。"_392"（Java 更新号）、"+8"（构建元数据）、
// ".windows.1" 等不是预发布。
export function isPrereleaseSuffix(suffix) {
  if (!suffix) return false;
  if (/^-/.test(suffix)) return true;
  return /^[._]?(a|b|c|rc|alpha|beta|pre|preview|dev|ea|nightly|canary|snapshot)(\d|[._-]|$)/i.test(suffix);
}

// 可按字符串降序排序的键：前 8 段补零到 24 位，同号时正式版排在预发布之前；
// 解析不了时返回空串（排最后）。`22` 与 `22.0.0` 同键。
export function versionSortKey(version) {
  const match = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(String(version ?? ''));
  if (!match) return '';
  const segments = match[1].split('.').slice(0, 8).map((segment) => normalizeSegment(segment).padStart(24, '0'));
  while (segments.length < 8) segments.push('0'.repeat(24));
  const flag = isPrereleaseSuffix(match[2]) ? '0' : '1';
  return `${segments.join('.')}|${flag}`;
}

function satisfiesAlternative(version, alternative, parts, prerelease, actual) {
  const w = alternative.trim();
  if (!w) return false;
  if (ANY_VERSION.has(w)) return true;

  const equals = /^v?(\d+(?:\.\d+)*)(?:\.([xX*]))?$/.exec(w);
  if (equals) {
    const want = equals[1].split('.');
    if (prerelease || parts.length < want.length) return false;
    for (let i = 0; i < want.length; i += 1) {
      if (compareVersionParts([parts[i]], [want[i]]) !== 0) return false;
    }
    return true;
  }

  const range = /^[~^]v?(\d+(?:\.\d+){0,2})$/.exec(w);
  if (range) {
    if (prerelease) return false;
    const operator = w[0];
    const want = range[1].split('.');
    const pad = [want[0], want[1] ?? '0', want[2] ?? '0'];
    const major = normalizeSegment(pad[0]);
    const minor = normalizeSegment(pad[1]);
    let upper;
    if (operator === '~' && want.length > 1) upper = [major, stepVersionSegment(minor), '0'];
    else if (operator === '^' && major === '0' && want.length > 1) {
      if (minor !== '0' || want.length === 2) upper = ['0', stepVersionSegment(minor), '0'];
      else upper = ['0', '0', stepVersionSegment(pad[2])];
    } else upper = [stepVersionSegment(major), '0', '0'];
    if (compareVersionParts(actual, pad) >= 0 && compareVersionParts(actual, upper) < 0) return true;
    return false;
  }

  if (OPERATOR_ONLY.test(w)) {
    let ok = !prerelease;
    for (const term of w.matchAll(OPERATOR_TERM)) {
      const operator = term[1];
      const digits = term[2].split('.');
      const bound = [digits[0], digits[1] ?? '0', digits[2] ?? '0'];
      const partial = digits.length < 3;
      const upper = digits.length === 1 ? [stepVersionSegment(digits[0]), '0', '0'] : [digits[0], stepVersionSegment(digits[1]), '0'];
      const toBound = compareVersionParts(actual, bound);
      const toUpper = compareVersionParts(actual, upper);
      switch (operator) {
        case '>=': ok = ok && toBound >= 0; break;
        case '<=': ok = ok && (partial ? toUpper < 0 : toBound <= 0); break;
        case '>': ok = ok && (partial ? toUpper >= 0 : toBound > 0); break;
        case '<': ok = ok && toBound < 0; break;
        case '!=': ok = ok && (partial ? !(toBound >= 0 && toUpper < 0) : toBound !== 0); break;
        case '~=': {
          if (digits.length < 2) { ok = false; break; }
          const compatUpper = digits.length === 2
            ? [stepVersionSegment(digits[0]), '0', '0']
            : [digits[0], stepVersionSegment(digits[1]), '0'];
          ok = ok && toBound >= 0 && compareVersionParts(actual, compatUpper) < 0;
          break;
        }
        default: ok = ok && (partial ? toBound >= 0 && toUpper < 0 : toBound === 0); break;
      }
    }
    return ok;
  }

  return false;
}

// Version 是否满足 Wanted。空 Wanted 视为"没有约束"（true）；解析不了的要求视为不满足。
export function versionSatisfies(version, wanted) {
  if (wanted === undefined || wanted === null || String(wanted).trim() === '') return true;
  const alternatives = splitRequirementAlternatives(wanted);
  if (alternatives.length === 0) return false;
  const text = String(version ?? '').trim();
  const wantedText = String(wanted).trim();

  // 精确匹配（含预发布）：`3.12.0rc1` 这类只有完整精确才成立。
  if (/^v?\d+(?:\.\d+)+[A-Za-z0-9._+-]*$/.test(text) && text.replace(/^v/, '') === wantedText.replace(/^v/, '')) return true;

  const match = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(text);
  if (!match) return false;
  const parts = match[1].split('.');
  // 预发布只在完整精确匹配时满足；前缀与范围要求一律不接受，与 npm semver 默认行为一致。
  const prerelease = isPrereleaseSuffix(match[2]);
  // 范围比较沿用 semver 的三段语义：第四段及以后不参与上下界比较。
  const actual = [parts[0] ?? '0', parts[1] ?? '0', parts[2] ?? '0'];

  for (const alternative of alternatives) {
    if (satisfiesAlternative(text, alternative, parts, prerelease, actual)) return true;
  }
  return false;
}

// 要求表达式是否在支持范围内（不支持时上层返回 requirement_unsupported 而不是不匹配）。
export function isRequirementSupported(wanted) {
  if (wanted === undefined || wanted === null || String(wanted).trim() === '') return true;
  const alternatives = splitRequirementAlternatives(wanted);
  if (alternatives.length === 0) return false;
  for (const alternative of alternatives) {
    const w = alternative.trim();
    if (!w) continue;
    if (ANY_VERSION.has(w)) continue;
    if (/^v?\d+(?:\.\d+)*(?:\.[xX*])?$/.test(w)) continue;
    if (/^v?\d+(?:\.\d+)+[A-Za-z0-9._+-]+$/.test(w)) continue;
    if (/^[~^]v?\d+(?:\.\d+){0,2}$/.test(w)) continue;
    if (OPERATOR_ONLY.test(w)) continue;
    // 厂商前缀（temurin-21）：版本号部分照常求值，前缀只参与路径匹配。
    if (/^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/.test(w)) continue;
    return false;
  }
  return true;
}

// 候选是否满足要求：递归 OR、Java 1.8.x ↔ 8 归一化、厂商前缀匹配 path + version。
export function candidateSatisfiesRequirement(candidate, wanted, toolName = '') {
  const alternatives = splitRequirementAlternatives(wanted);
  if (alternatives.length > 1) {
    return alternatives.some((alternative) => candidateSatisfiesRequirement(candidate, alternative, toolName));
  }
  if (alternatives.length === 0) return versionSatisfies(String(candidate?.version ?? ''), wanted ?? '');

  let versionText = String(candidate?.version ?? '');
  let requirement = String(wanted ?? '');
  if (toolName === 'java' && !/^1\./.test(requirement)) {
    const legacy = /^1\.(\d+)\.(.*)$/.exec(versionText);
    if (legacy) versionText = `${legacy[1]}.${legacy[2]}`;
  }
  const vendor = /^([A-Za-z][A-Za-z0-9]*)-(\d+(?:\.\d+)*)$/.exec(requirement);
  if (vendor) {
    const [prefix, release] = [vendor[1], vendor[2]];
    requirement = release;
    const haystack = `${candidate?.path ?? ''} ${candidate?.version ?? ''}`;
    if (!haystack.toLowerCase().includes(prefix.toLowerCase())) return false;
  }
  return versionSatisfies(versionText, requirement);
}

