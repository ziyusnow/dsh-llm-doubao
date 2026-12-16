#!/usr/bin/env node
/**
 * 探测豆包 /chat/completion 的会话（续聊）协议：
 *   1. 第一轮：新建会话，让豆包记一个暗号，从 SSE_ACK 拿 conversation_id / section_id
 *   2. 第二轮：带会话位置 + 全量 messages（跟客户端一样每轮重发历史），问暗号
 *   3. 第三轮：带会话位置但只发新消息（增量），看服务端到底记不记得
 *   4. 结束后尝试删除测试会话，别污染会话列表
 *
 *   node tools/probe-conversation.mjs                # 正常探测
 *   PROBE_DUMP=1 node tools/probe-conversation.mjs   # 额外打印每种事件的原始 JSON 样本
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDoubaoBody, buildQuery } from '../lib/relay.js'
import { getModel, resolveEffort } from '../lib/catalog.js'
import { defaultCookieFile, parseCookieIds, readCookieFile } from '../lib/cookie.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const HOST = 'https://www.doubao.com'
const PATH = '/chat/completion'
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.7727.149 Safari/537.36 SamanthaDoubao/2.35.12`
const DUMP = process.env.PROBE_DUMP === '1'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback
}

const modelName = argOf('--model', 'deepseek-v4.1-flash')
const effortRaw = argOf('--effort', '5')
const { model } = getModel(modelName)
const effort = resolveEffort(effortRaw, model)

const cookieFile = process.env.DOUBAO_COOKIE_FILE
  || defaultCookieFile(join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'desktop', 'node_modules', '@local', 'dsh-llm-doubao'))
const cookie = readCookieFile(cookieFile) ?? readCookieFile(defaultCookieFile(ROOT))
if (!cookie) {
  console.error(`✗ 读不到 cookie：${cookieFile}`)
  console.error('  先跑 node bin/login.mjs，或用 DOUBAO_COOKIE_FILE 指定 cookie 文件')
  process.exit(2)
}
const ids = { cookie, ...parseCookieIds(cookie) }
console.log(`cookie: ${cookie.length} 字符（${cookieFile}）`)
console.log(`模型  : ${model.id}（effort ${effort}）\n`)

const localConversationId = `local_${Date.now()}`

/** 从事件 JSON 里捞正文：兼容 text_block / delta / 顶层 text 几种形状。 */
function textOfEvent(payload) {
  const out = []
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 6) return
    if (typeof node.text === 'string' && node.text) out.push(node.text)
    else if (typeof node.delta === 'string' && node.delta) out.push(node.delta)
    for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value, depth + 1)
  }
  walk(payload)
  return out
}

async function send(messages, { previous, label = '', dump = DUMP } = {}) {
  const conversationId = conversationIdOf(previous)
  const index = previous?.query_list?.at(-1)?.message_index
  const payload = buildDoubaoBody({
    messages, model, effort,
    sectionId: previous?.ack_client_meta?.section_id,
    lastMessageIndex: Number.isInteger(index) ? index + 1 : null,
  })
  payload.client_meta.local_conversation_id = localConversationId
  if (conversationId) {
    payload.client_meta.conversation_id = conversationId
    payload.option.need_create_conversation = false
  }

  const url = `${HOST}${PATH}?${buildQuery(ids)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'agw-js-conv': 'str',
        cookie,
        'user-agent': UA,
        referer: 'chrome://doubao-chat/',
        origin: 'https://www.doubao.com',
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 400)}`)
  }

  const seen = new Set()
  const events = []
  let ack = null
  const pieces = []
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let event = ''
  const handle = (name, data) => {
    if (dump && !seen.has(name)) {
      seen.add(name)
      console.log(`   [原始事件] ${name}: ${data.slice(0, 600)}`)
    }
    let payloadObj
    try {
      payloadObj = JSON.parse(data)
    } catch {
      return
    }
    events.push(name)
    if (name === 'SSE_ACK') ack = payloadObj
    if (name === 'STREAM_CHUNK' || name === 'CHUNK_DELTA') {
      pieces.push(...textOfEvent(payloadObj))
    }
    if (name === 'SSE_REPLY_END' && payloadObj.end_type === 1 && payloadObj.msg_finish_attr?.brief) {
      pieces.splice(0, pieces.length, payloadObj.msg_finish_attr.brief)
    }
  }
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (!line) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) {
        const raw = line.slice(5).trim()
        if (raw) handle(event, raw)
      }
    }
  }
  const answer = pieces.join('').trim()
  console.log(`── ${label} ─────────────────────────────`)
  console.log(`事件序列: ${[...new Set(events)].join(' → ')}`)
  if (ack) {
    const meta = ack.ack_client_meta ?? ack
    const keep = {}
    for (const [key, value] of Object.entries(meta)) {
      if (/id$|index|seq|section|message/i.test(key)) keep[key] = value
    }
    console.log(`ack 关键值: ${JSON.stringify(keep)}`)
  } else {
    console.log('⚠ 没有收到 SSE_ACK')
  }
  console.log(`回答: ${answer.slice(0, 300).replace(/\n/g, ' ⏎ ')}`)
  return { ack, events, answer }
}

const conversationIdOf = (ack) => {
  const meta = ack?.ack_client_meta ?? ack ?? {}
  return String(meta.conversation_id ?? meta.conversationId ?? '')
}

const messagesOf = (turns) => turns.map(([role, content]) => ({ role, content }))

async function main() {
  const q1 = '记住这个暗号：7319。只回复 OK，不要解释。'
  const first = await send(messagesOf([['user', q1]]), { label: '第一轮 · 新建会话' })
  const conversationId = conversationIdOf(first.ack)
  if (!conversationId) {
    console.log('\n✗ 没拿到 conversation_id，后面的续聊测不了')
    return
  }
  console.log(`\nconversation_id = ${conversationId}\n`)

  const q2 = '我刚才让你记的暗号是多少？只回答数字。'
  const second = await send(
    messagesOf([['user', q1], ['assistant', first.answer], ['user', q2]]),
    { previous: first.ack, label: '第二轮 · 带 conversation_id + 全量历史' },
  )

  const q3 = '再确认一次：暗号是多少？只回答数字。'
  const third = await send(messagesOf([['user', q3]]), { previous: second.ack, label: '第三轮 · 带 conversation_id，只发新消息（增量）' })

  console.log('\n──────── 结论 ────────')
  console.log(`全量历史续聊 : ${second.answer.includes('7319') ? '✅ 记得' : '❌ 不记得'}`)
  console.log(`增量续聊     : ${third.answer.includes('7319') ? '✅ 记得（服务端会续上下文）' : '❌ 未召回暗号'}`)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    const response = await fetch(`${HOST}/thread/delete?${buildQuery(ids)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'agw-js-conv': 'str', cookie, origin: 'https://www.doubao.com' },
      body: JSON.stringify({ conversation_id: conversationId }),
      signal: controller.signal,
    })
    const text = await response.text().catch(() => '')
    console.log(`清理测试会话: HTTP ${response.status} ${text.slice(0, 120)}`)
  } catch (error) {
    console.log(`清理测试会话失败: ${error?.message ?? error}`)
  } finally {
    clearTimeout(timer)
  }
}

await main()
