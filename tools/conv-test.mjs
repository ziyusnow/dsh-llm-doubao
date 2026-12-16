#!/usr/bin/env node
/**
 * 续聊回归测试：三轮对话，中间夹着「读心」问题。
 *
 *   node tools/conv-test.mjs [--base http://127.0.0.1:8790] [--token dsh-llm-doubao-local]
 *                            [--model deepseek-v4.1-flash] [--log .data/requests.jsonl]
 *
 * 期望：
 *   - 第二轮/第三轮都能答出暗号（检查增量续聊的上下文）
 *   - 三轮共用豆包侧同一条会话（日志 resumed/conversation 字段：T1 新建，T2/T3 复用同一个 id）
 * 退出码 0 = 通过。
 */
import { readFile } from 'node:fs/promises';

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const BASE = value('--base', process.env.DOUBAO_RELAY ?? 'http://127.0.0.1:8790');
const TOKEN = value('--token', process.env.DOUBAO_TOKEN ?? 'dsh-llm-doubao-local');
const MODEL = value('--model', 'deepseek-v4.1-flash');
const LOG = value('--log', '');
const PASSWORD = '7319';
const SECRET_Q = '我刚才让你记的暗号是多少？只回答数字。';

const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `：${detail}` : ''}`);
  if (!ok) failures += 1;
};

const ask = async (messages) => {
  const response = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: MODEL, messages }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(JSON.stringify(data).slice(0, 300));
  return data?.choices?.[0]?.message?.content ?? '';
};

const history = [];
const round1 = await ask([{ role: 'user', content: `记住这个暗号：${PASSWORD}。只回复 OK，不要解释。` }]);
history.push({ role: 'user', content: `记住这个暗号：${PASSWORD}。只回复 OK，不要解释。` }, { role: 'assistant', content: round1 });
console.log(`第 1 轮 → ${JSON.stringify(round1.slice(0, 60))}`);

history.push({ role: 'user', content: SECRET_Q });
const round2 = await ask([...history]);
console.log(`第 2 轮 → ${JSON.stringify(round2.slice(0, 60))}`);
check('第二轮记得暗号', round2.includes(PASSWORD), round2.slice(0, 60));

history.push({ role: 'assistant', content: round2 });
history.push({ role: 'user', content: '再确认一次，暗号是什么？只回答数字。' });
const round3 = await ask([...history]);
console.log(`第 3 轮 → ${JSON.stringify(round3.slice(0, 60))}`);
check('第三轮记得暗号', round3.includes(PASSWORD), round3.slice(0, 60));

if (LOG) {
  try {
    const text = await readFile(LOG, 'utf8');
    const rows = text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => row && typeof row.conversation === 'string' && row.conversation)
      .slice(-3);
    check('每轮只上传一条消息', rows.length === 3 && rows.every(row => row.sentMessages === 1));
    const ids = rows.map((row) => row.conversation);
    const unique = new Set(ids);
    check('三轮共用豆包侧同一条会话', unique.size === 1, `conversation=${ids.join(', ')}（${rows[0]?.resumed === true ? 'T1 已复用' : 'T1 新建'}）`);
    const allResumed = rows.slice(1).every((row) => row.resumed === true);
    check('第 2/3 轮走了续聊', allResumed, rows.map((row) => `resumed=${row.resumed}`).join(' '));
  } catch (error) {
    check('读取日志', false); console.log(`（看不了请求日志 ${LOG}：${error?.message ?? error}）`);
  }
}

try {
  const response = await fetch(`${BASE}/healthz`, { headers });
  if (response.ok) {
    const data = await response.json();
    console.log(`relay 会话记忆条目数：${data.conversations ?? '（旧版 relay 没有该字段，等于没这段改动）'}`);
  }
} catch {
  /* healthz 不是必须 */
}

console.log(failures === 0 ? '\n✅ 续聊测试通过' : `\n❌ ${failures} 项不达标`);
process.exit(failures === 0 ? 0 : 1);