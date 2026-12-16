/** 探一下导出的 cookie 还有效没（过期会拿到「登录已过期」）。 */
import { readFile } from 'node:fs/promises';

const file = process.argv[2] ?? '.data/doubao-cookies.json';
const raw = JSON.parse(await readFile(file, 'utf8'));
const jar = String(raw?.cookieHeader ?? '');
console.log(`cookie ${jar.length} 字符（${file}）`);
if (!jar.includes('sessionid=')) console.log('⚠ 里面没有 sessionid，等于没登录');

const common = {
  headers: {
    cookie: jar,
    'content-type': 'application/json',
    referer: 'https://www.doubao.com/',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
};

for (const url of ['https://www.doubao.com/api/user/current', 'https://www.doubao.com/samantha/thread/list']) {
  try {
    const res = await fetch(url, { ...common, method: 'POST', body: '{}' });
    const text = await res.text();
    const expired = text.includes('登录已过期');
    console.log(`${url} -> HTTP ${res.status} ${expired ? '⚠ 登录已过期（node bin/login.mjs 重新导出）' : text.slice(0, 120).replace(/\n/g, ' ')}`);
  } catch (error) {
    console.log(`${url} -> ${error?.message || error}`);
  }
}