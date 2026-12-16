#!/usr/bin/env node
/**
 * 从豆包桌面客户端导出登录态（cookie）到插件数据目录。
 *
 * 用法：
 *   node bin/login.mjs                # 自动探测 CDP 端口；没有就带调试端口重启豆包客户端
 *   node bin/login.mjs --no-restart   # 只探测，不重启客户端
 *   node bin/login.mjs --port 9222
 *   node bin/login.mjs --exe "D:\\Doubao\\app\\Doubao.exe"   # 手动指定客户端路径
 *   node bin/login.mjs --print-exe    # 只打印探测到的客户端路径
 *   node bin/login.mjs --print        # 额外打印 cookie 长度与关键字段（不打印完整值）
 *
 * 原理：豆包客户端是 Chromium 壳，用 --remote-debugging-port 启动后可以用
 * CDP 的 Network.getAllCookies 一次性拿到全部 HttpOnly cookie。
 */

import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksUsable, parseCookieIds } from '../lib/cookie.js';
import { PROCESS_NAME, describeMiss, findDoubaoExecutable } from '../lib/doubao-exe.js';

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const DATA_FILE = join(HERE, '.data', 'doubao-cookies.json');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(value('--port', '9222'));
const allowRestart = !flag('--no-restart');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpTargets(p) {
  try {
    const response = await fetch(`http://127.0.0.1:${p}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * 带调试端口重启豆包客户端。
 * 直接 spawn 而不是拼一串 PowerShell，路径里有空格/引号也不会出错。
 */
function restartDoubao(exePath, port) {
  console.log('→ 豆包客户端没有开调试端口，正在带 --remote-debugging-port 重启…');
  try {
    execFileSync('taskkill', ['/F', '/T', '/IM', `${PROCESS_NAME}.exe`], { stdio: 'ignore' });
  } catch {
    /* 没在跑也无所谓 */
  }
  const child = spawn(
    exePath,
    [`--remote-debugging-port=${port}`, '--remote-allow-origins=*'],
    { detached: true, stdio: 'ignore', cwd: dirname(exePath) },
  );
  child.on('error', (error) => {
    console.error(`✗ 启动豆包客户端失败：${String(error?.message ?? error)}`);
  });
  child.unref();
}

/** 探测客户端路径；用户显式给了错的路径时给个提醒，但仍然尽量继续。 */
function resolveExe(explicit) {
  const found = findDoubaoExecutable({ explicit });
  if (explicit && found.path && found.source !== '--exe 参数') {
    console.warn(`⚠ 指定的路径不可用：${explicit}`);
    console.warn(`  改用自动探测到的位置（${found.source}）：${found.path}`);
  }
  return found;
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP 连接超时')), 8000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
      this.ws.addEventListener('error', (event) => { clearTimeout(timer); rej(new Error(`CDP 连接失败：${event?.message ?? 'error'}`)); }, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      } catch {
        return;
      }
      if (payload.id && this.pending.has(payload.id)) {
        const { resolve: res, reject: rej } = this.pending.get(payload.id);
        this.pending.delete(payload.id);
        if (payload.error) rej(new Error(payload.error.message ?? 'cdp error'));
        else res(payload.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`CDP ${method} 超时`));
        }
      }, 15_000);
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }
}

function pickCookieDomain(cookie) {
  const domain = String(cookie?.domain ?? '');
  return domain.includes('doubao.com') || domain.includes('bytedance.com') || domain.endsWith('.volces.com');
}

async function main() {
  const explicitExe = value('--exe', '');
  let found = { path: null, source: null, searched: [] };

  // 只打印探测结果，方便排查「装到哪儿了」
  if (flag('--print-exe')) {
    found = resolveExe(explicitExe);
    if (!found.path) {
      console.error(describeMiss(found));
      process.exit(1);
    }
    console.log(found.path);
    console.log(`  （来源：${found.source}）`);
    return;
  }

  let targets = await cdpTargets(port);
  if (targets === null && allowRestart) {
    found = resolveExe(explicitExe);
    if (!found.path) {
      console.error(describeMiss(found));
      process.exit(1);
    }
    console.log(`→ 客户端：${found.path}（来源：${found.source}）`);
    restartDoubao(found.path, port);
    for (let i = 0; i < 30; i += 1) {
      await sleep(1000);
      targets = await cdpTargets(port);
      if (targets !== null) break;
    }
  }
  if (targets === null) {
    console.error(`✗ 连不上豆包客户端调试端口 127.0.0.1:${port}`);
    if (!found.path) found = resolveExe(explicitExe);
    if (found.path) {
      console.error(`  已找到客户端：${found.path}`);
      console.error(`  手动启动：Start-Process "${found.path}" -ArgumentList "--remote-debugging-port=${port}"`);
    } else {
      console.error(describeMiss(found));
    }
    process.exit(1);
  }

  const page = targets.find((t) => t.type === 'page' && String(t.url).includes('doubao-chat/chat'))
    ?? targets.find((t) => t.type === 'page');
  if (!page?.webSocketDebuggerUrl) {
    console.error('✗ 没找到可用的豆包页面 target');
    process.exit(1);
  }
  console.log(`→ 已连接页面：${page.url}`);

  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Network.enable');
  const { cookies } = await cdp.send('Network.getAllCookies');
  cdp.close();

  const wanted = (cookies ?? []).filter(pickCookieDomain);
  if (wanted.length === 0) {
    console.error('✗ 没有拿到 doubao.com 域 cookie，确认客户端已登录');
    process.exit(1);
  }

  // 相同 name 只保留一条（服务端按 path 优先，这里取最长 path）
  const merged = new Map();
  for (const cookie of wanted) {
    const prev = merged.get(cookie.name);
    if (!prev || String(cookie.path ?? '').length > String(prev.path ?? '').length) merged.set(cookie.name, cookie);
  }
  const list = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  const cookieHeader = list.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');

  if (!looksUsable(cookieHeader)) {
    console.error('✗ 导出的 cookie 里没有可用的 sessionid —— 客户端可能未登录');
    process.exit(1);
  }

  mkdirSync(dirname(DATA_FILE), { recursive: true });
  const payload = {
    savedAt: new Date().toISOString(),
    cookieHeader,
    cookieLength: cookieHeader.length,
    usable: true,
    ids: parseCookieIds(cookieHeader),
    cookies: list.map((cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      expires: cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : 'session',
      valueLength: String(cookie.value).length,
    })),
  };
  writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), 'utf8');

  console.log(`✓ 已导出 ${list.length} 条 cookie（${cookieHeader.length} 字符）→ ${DATA_FILE}`);
  const ids = parseCookieIds(cookieHeader);
  console.log(`  device_id=${ids.deviceId}  web_id=${ids.webId}`);
  const sessionid = list.find((cookie) => cookie.name === 'sessionid');
  if (sessionid) {
    const expires = sessionid.expires > 0 ? new Date(sessionid.expires * 1000).toISOString() : 'session';
    console.log(`  sessionid 长度 ${String(sessionid.value).length}，过期 ${expires}`);
  }
  if (flag('--print')) {
    console.log('  关键 cookie：', list.filter((c) => ['sessionid', 'sessionid_ss', 's_v_web_id', 'ttwid', 'sid_guard'].includes(c.name)).map((c) => c.name).join(', '));
  }
  console.log('  接下来：重启 DSH 或调用 POST /api/dsh-llm-doubao/cookie 让插件重读。');
}

main().catch((error) => {
  console.error(`✗ ${String(error?.message ?? error)}`);
  process.exit(1);
});
