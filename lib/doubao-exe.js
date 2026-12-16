/**
 * 定位豆包桌面客户端的可执行文件。
 *
 * 豆包的安装位置每台机器都不一样（`D:\Doubao`、`%LOCALAPPDATA%\Programs\Doubao`、
 * Microsoft Store 版等），写死路径会在别人的机器上直接崩。这里按优先级依次探测：
 *
 *   1. 显式指定（`--exe` 参数 / `DOUBAO_EXE` 环境变量）
 *   2. 正在运行的 Doubao 进程（最准，就是用户此刻在用的那个）
 *   3. 注册表 App Paths
 *   4. 注册表卸载项里的 InstallLocation / DisplayIcon
 *   5. 常见安装位置
 *
 * 全部失败时返回 `{ path: null, searched }`，由调用方决定怎么提示，不会抛异常。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const IS_WINDOWS = process.platform === 'win32';
const EXE_NAME = IS_WINDOWS ? 'Doubao.exe' : 'Doubao';
const PROCESS_NAME = 'Doubao';

/** 百分之几的路径模板展开（%LOCALAPPDATA% 这类）。 */
function expandEnv(value) {
  return String(value).replace(/%([^%]+)%/g, (whole, name) => {
    const hit = process.env[name];
    return hit === undefined ? whole : hit;
  });
}

/** 把注册表里拿到的候选值洗成干净路径。 */
function cleanCandidate(raw) {
  let value = String(raw ?? '').trim();
  if (value === '') return '';
  // DisplayIcon 常写成 "C:\...\Doubao.exe,0"
  value = value.replace(/,\s*-?\d+$/, '').trim();
  // 去掉可能的包裹引号
  value = value.replace(/^"(.*)"$/, '$1').trim();
  value = expandEnv(value).trim();
  return value;
}

/** 候选值可能是目录，也可能是 exe；统一成 exe 路径。 */
function toExecutable(path) {
  if (!path) return '';
  try {
    if (statSync(path).isDirectory()) return join(path, EXE_NAME);
  } catch {
    /* 不存在就走下面的原样返回 */
  }
  return path;
}

/** 只认文件名像 Doubao 且真实存在的文件。 */
function isDoubaoExecutable(path) {
  if (!path) return false;
  try {
    if (!statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  const name = basename(path);
  if (IS_WINDOWS) return /^doubao.*\.exe$/i.test(name) || /豆包.*\.exe$/i.test(name);
  return /doubao/i.test(name);
}

/** 常见安装位置（按命中概率排序）。 */
function commonCandidates() {
  if (!IS_WINDOWS) {
    return [
      '/Applications/Doubao.app/Contents/MacOS/Doubao',
      join(process.env.HOME || '', 'Applications/Doubao.app/Contents/MacOS/Doubao'),
    ];
  }
  const list = [];
  const push = (dir) => {
    if (!dir) return;
    list.push(join(dir, EXE_NAME));
    list.push(join(dir, 'app', EXE_NAME));
  };
  const localAppData = process.env.LOCALAPPDATA;
  const appData = process.env.APPDATA;
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  const programW6432 = process.env.ProgramW6432;

  push(localAppData && join(localAppData, 'Programs', 'Doubao'));
  push(localAppData && join(localAppData, 'Doubao'));
  push(appData && join(appData, 'Doubao'));
  push(programFiles && join(programFiles, 'Doubao'));
  push(programFilesX86 && join(programFilesX86, 'Doubao'));
  push(programW6432 && join(programW6432, 'Doubao'));
  // 非系统盘直接装在根目录的情况也很常见
  for (const drive of ['C:', 'D:', 'E:']) list.push(`${drive}\\Doubao\\${EXE_NAME}`, `${drive}\\Doubao\\app\\${EXE_NAME}`);
  return list;
}

/**
 * 一次性问 Windows 拿「进程路径 / App Paths / 卸载项」。
 * 用 -EncodedCommand 传脚本，避免中文和引号在命令行里被转坏。
 */
function probeWindowsRegistry() {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$out = [ordered]@{ process = @(); appPath = @(); uninstall = @() }
$proc = Get-Process -Name ${PROCESS_NAME} | Where-Object { $_.Path } | Select-Object -First 1
if ($proc -and $proc.Path) { $out.process += $proc.Path }
foreach ($key in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Doubao.exe','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Doubao.exe')) {
  if (Test-Path $key) {
    $value = (Get-ItemProperty -Path $key).'(default)'
    if ($value) { $out.appPath += $value }
  }
}
$roots = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
foreach ($item in (Get-ItemProperty -Path $roots)) {
  if ($item.DisplayName -match 'Doubao|豆包') {
    if ($item.InstallLocation) { $out.uninstall += [string]$item.InstallLocation }
    if ($item.DisplayIcon) { $out.uninstall += [string]$item.DisplayIcon }
  }
}
$out | ConvertTo-Json -Compress -Depth 4
`;
  try {
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
    if (text === '') return { process: [], appPath: [], uninstall: [] };
    const parsed = JSON.parse(text);
    const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);
    return {
      process: asArray(parsed.process),
      appPath: asArray(parsed.appPath),
      uninstall: asArray(parsed.uninstall),
    };
  } catch {
    return { process: [], appPath: [], uninstall: [] };
  }
}

/**
 * 定位豆包客户端。
 * @param {object} [options]
 * @param {string} [options.explicit] 用户显式给的路径（`--exe`）
 * @returns {{path: string|null, source: string|null, searched: string[]}}
 */
export function findDoubaoExecutable(options = {}) {
  const searched = [];
  const accept = (candidate, source) => {
    const exe = toExecutable(cleanCandidate(candidate));
    if (exe) searched.push(`${source}：${exe}`);
    return isDoubaoExecutable(exe) ? { path: exe, source, searched } : null;
  };

  // 1. 显式指定
  const explicit = options.explicit || process.env.DOUBAO_EXE || '';
  if (explicit) {
    const hit = accept(explicit, options.explicit ? '--exe 参数' : '环境变量 DOUBAO_EXE');
    if (hit) return hit;
    searched.push(`（给定路径不是可用的豆包程序：${explicit}）`);
  }

  // 2~4. Windows 注册表 / 进程
  if (IS_WINDOWS) {
    const probed = probeWindowsRegistry();
    for (const item of probed.process) {
      const hit = accept(item, '运行中的 Doubao 进程');
      if (hit) return hit;
    }
    for (const item of probed.appPath) {
      const hit = accept(item, '注册表 App Paths');
      if (hit) return hit;
    }
    for (const item of probed.uninstall) {
      const hit = accept(item, '注册表卸载项');
      if (hit) return hit;
    }
    if (probed.process.length === 0 && probed.appPath.length === 0 && probed.uninstall.length === 0) {
      searched.push('注册表 / 进程：没有可用记录');
    }
  }

  // 5. 常见安装位置
  for (const candidate of commonCandidates()) {
    const hit = accept(candidate, '常见安装位置');
    if (hit) return hit;
  }

  return { path: null, source: null, searched };
}

/**
 * 生成「没找到」时的排查提示。
 * @param {{searched: string[]}} result
 */
export function describeMiss(result) {
  const lines = ['✗ 没找到豆包客户端可执行文件'];
  if (result?.searched?.length) {
    lines.push('  已尝试：');
    for (const item of result.searched.slice(0, 12)) lines.push(`    · ${item}`);
    if (result.searched.length > 12) lines.push(`    · …另有 ${result.searched.length - 12} 处`);
  }
  lines.push('  可以手动指定安装路径：');
  lines.push(`    node bin/login.mjs --exe "C:\\路径\\${EXE_NAME}"`);
  lines.push(`    set DOUBAO_EXE=C:\\路径\\${EXE_NAME}`);
  return lines.join('\n');
}

export { EXE_NAME, PROCESS_NAME };
