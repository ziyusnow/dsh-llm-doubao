import assert from 'node:assert/strict';
import { startRelay } from '../lib/relay.js';

const request = globalThis.fetch;
const sent = [];
const relay = await startRelay({ port: 0, getCookie: () => 'sessionid=test' });
globalThis.fetch = async (_, options) => {
  sent.push(JSON.parse(options.body));
  const ack = {
    ack_client_meta: { conversation_id: 'conversation', section_id: 'section' },
    query_list: [{ message_index: sent.length * 5 - 4 }],
  };
  return new Response([
    ['SSE_ACK', ack],
    ['CHUNK_DELTA', { text: 'OK' }],
    ['SSE_REPLY_END', { end_type: 1 }],
    ['SSE_REPLY_END', { end_type: 3 }],
  ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
};

async function ask(messages) {
  const response = await request(relay.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).choices[0].message;
}

try {
  const history = [{ role: 'system', content: 'system' }];
  for (const content of ['first', 'second', 'third']) {
    history.push({ role: 'user', content });
    history.push(await ask(history));
  }
  await ask(history.slice(0, 2));
  assert.deepEqual(sent.map(p => p.messages.length), [1, 1, 1, 1]);
  assert.deepEqual(sent.map(p => p.option.need_create_conversation), [true, false, false, true]);
  assert.deepEqual(sent.map(p => p.client_meta.last_message_index), [null, 2, 7, null]);
  for (const [i, text] of ['second', 'third'].entries()) {
    const p = sent[i + 1];
    assert.equal(p.client_meta.conversation_id, 'conversation');
    assert.equal(p.client_meta.last_section_id, 'section');
    assert.equal(p.messages[0].content_block[0].content.text_block.text, text);
  }
  console.log('PASS');
} finally {
  globalThis.fetch = request;
  await relay.close();
}
