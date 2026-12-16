/**
 * 定位 DSH 自身（或 profile）里的 node_modules 包。
 *
 * 维护脚本需要加载 `@deepseek-ai/dsh-plugin-market-index`、`@deepseek-ai/dsh-llm-pi-ai`
 * 这类只存在于 DSH 安装目录里的包。它们的位置随安装方式而变，所以这里不写死盘符，
 * 而是按优先级尝试：
 *
 *   1. 环境变量 `DSH_NODE_MODULES`（多个目录用 path.delimiter 分隔）
 *   2. 从当前模块正常 require 解析（插件装在 profile 里时通常就能命中）
 *   3. `$DSH_HOME/node_modules` 与 `$DSH_HOME/profiles/<name>/node_modules`
 *   4. 可执行文件旁边的 `resources/app/...`、`resources/app.asar.unpacked/...`
 */

import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

/** DSH 的 home 目录（与插件其它地方保持一致）。 */
export function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
}

/** 候选 node_modules 根目录列表。 */
export function nodeModulesRoots() {
  const roots = [];
  const env = process.env.DSH_NODE_MODULES;
  if (env) roots.push(...env.split(delimiter).map((item) => item.trim()).filter(Boolean));

  const home = dshHome();
  roots.push(join(home, 'node_modules'));
  try {
    for (const name of readdirSync(join(home, 'profiles'))) {
      roots.push(join(home, 'profiles', name, 'node_modules'));
    }
  } catch {
    /* 没有 profiles 目录 */
  }

  const exeDir = dirname(process.execPath);
  for (const rel of [
    'node_modules',
    'resources/app/node_modules',
    'resources/app.asar/dsh/node_modules',
    'resources/app.asar.unpacked/node_modules',
    '../node_modules',
    '../resources/app/node_modules',
    '../resources/app.asar/dsh/node_modules',
  ]) {
    roots.push(join(exeDir, rel));
  }
  return [...new Set(roots)];
}

/**
 * 找到某个包在磁盘上的目录。
 * @param {string} name 包名，例如 `@deepseek-ai/dsh-llm-pi-ai`
 * @returns {string|null}
 */
export function locateDshPackage(name) {
  try {
    const entry = require.resolve(name);
    // 从入口往上找到含 package.json 的那层
    let dir = dirname(entry);
    for (let i = 0; i < 8; i += 1) {
      const pkg = join(dir, 'package.json');
      if (existsSync(pkg)) {
        const parsed = safeJson(pkg);
        if (parsed?.name === name) return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* 继续用目录扫描 */
  }

  for (const root of nodeModulesRoots()) {
    const dir = join(root, name);
    if (existsSync(join(dir, 'package.json'))) return dir;
  }
  return null;
}

/** 读 package.json，坏了就返回 null。 */
function safeJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/**
 * 解析包的入口文件（优先 exports['.']，其次 main，最后 index.js）。
 * @param {string} dir 包目录
 * @returns {string}
 */
export function packageEntry(dir) {
  const pkg = safeJson(join(dir, 'package.json')) ?? {};
  const pick = (value) => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      for (const key of ['import', 'module', 'default', 'require', 'node']) {
        const hit = pick(value[key]);
        if (hit) return hit;
      }
    }
    return '';
  };
  const rel = pick(pkg.exports?.['.']) || pick(pkg.exports) || 'index.js';
  const cleaned = rel.replace(/^\.\//, '');
  const candidates = [join(dir, cleaned), join(dir, 'lib', 'index.js'), join(dir, 'index.js')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return join(dir, cleaned);
}

/** 找不到包时给用户看的提示。 */
export function describeMissingPackage(name) {
  const roots = nodeModulesRoots().slice(0, 6);
  return [
    `✗ 找不到 DSH 的包：${name}`,
    '  这个脚本需要在 DSH 的 node_modules 环境里跑。可以手动指定：',
    '    set DSH_NODE_MODULES=C:\\path\\to\\dsh\\node_modules',
    '  已尝试：',
    ...roots.map((root) => `    · ${root}`),
  ].join('\n');
}
