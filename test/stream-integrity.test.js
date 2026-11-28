'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ThinkingStream } = require('../lib/nim-reasoning');

// Exercise the real parser without starting the server or loading user state.
const source = fs.readFileSync(path.join(__dirname, '../lib/app.js'), 'utf8');
const start = source.indexOf('async function streamUpstream(');
const end = source.indexOf('\n// ── Аккаунты', start);
assert.ok(start >= 0 && end > start, 'stream parser source is available');
const sandbox = { module: { exports: {} }, ThinkingStream, TextDecoder, setTimeout, clearTimeout };
vm.runInNewContext(source.slice(start, end) + '\nmodule.exports = streamUpstream;', sandbox);
const streamUpstream = sandbox.module.exports;

function event(value) { return 'data: ' + JSON.stringify(value) + '\n\n'; }
function answer(content, finishReason, reasoning) {
  return event({ choices: [{ delta: { content, ...(reasoning ? { reasoning_content: reasoning } : {}) }, ...(finishReason ? { finish_reason: finishReason } : {}) }] });
}
function fixture(chunks, { hold = false, fail = false } = {}) {
  let at = 0, cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (at < chunks.length) controller.enqueue(typeof chunks[at] === 'string' ? Buffer.from(chunks[at++]) : chunks[at++]);
      else if (fail) controller.error(new Error('PRIVATE_UPSTREAM_DIAGNOSTIC'));
      else if (!hold) controller.close();
    },
    cancel() { cancelled = true; }
  });
  return { response: new Response(body), get cancelled() { return cancelled; } };
}

test('stream integrity: CRLF and UTF-8 split across byte chunks preserve all final text', async () => {
  const raw = answer('Привет 🌿', 'stop', 'analysis').replace(/\n/g, '\r\n');
  const chunks = [...Buffer.from(raw)].map((byte) => new Uint8Array([byte]));
  const result = await streamUpstream(fixture(chunks).response);
  assert.equal(result.content, 'Привет 🌿');
  assert.equal(result.reasoning, 'analysis');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.partial, undefined);
});

test('stream integrity: final data event without a trailing newline is processed', async () => {
  const result = await streamUpstream(fixture([answer('first '), answer('last', 'stop').trimEnd()]).response);
  assert.equal(result.content, 'first last');
  assert.equal(result.finishReason, 'stop');
});

test('stream integrity: multiline SSE data and comments form a single JSON event', async () => {
  const result = await streamUpstream(fixture([': keep alive\r\n\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"valid"},"finish_reason":"stop"}]}\r\n\r\n']).response);
  assert.equal(result.content, 'valid');
  assert.equal(result.finishReason, 'stop');
});

test('stream integrity: premature EOF is an explicit partial answer, never normal completion', async () => {
  const result = await streamUpstream(fixture([answer('unfinished answer')]).response);
  assert.equal(result.content, 'unfinished answer');
  assert.equal(result.partial, true);
  assert.equal(result.finishReason, 'incomplete');
  assert.equal(result.incompleteReason, 'eof');
});

test('stream integrity: stop completes promptly and ignores bytes after the terminal event', async () => {
  const upstream = fixture([answer('complete', 'stop') + 'data: [DONE]\n\n' + answer('unexpected tail')], { hold: true });
  const result = await streamUpstream(upstream.response, { idleMs: 30 });
  assert.equal(result.content, 'complete');
  assert.equal(result.partial, undefined);
  assert.equal(upstream.cancelled, true);
});

test('stream integrity: DONE ends reading but absent finish_reason remains explicitly incomplete', async () => {
  const upstream = fixture([answer('partial') + 'data: [DONE]\n\n' + answer('unexpected tail')], { hold: true });
  const result = await streamUpstream(upstream.response, { idleMs: 30 });
  assert.equal(result.content, 'partial');
  assert.equal(result.partial, true);
  assert.equal(result.incompleteReason, 'missing_finish');
  assert.equal(upstream.cancelled, true);
});

test('stream integrity: filtered, tool-call and unknown completion reasons reject', async () => {
  for (const finishReason of ['content_filter', 'tool_calls', 'function_call', 'unknown']) {
    await assert.rejects(streamUpstream(fixture([answer('unfinished', finishReason)]).response), (error) => error.status === 502 && error.streamIntegrity === true && /^UPSTREAM_/.test(error.code));
  }
});

test('stream integrity: upstream error and malformed events cannot become a successful partial answer', async () => {
  for (const suffix of [event({ error: { message: 'PRIVATE_UPSTREAM_DIAGNOSTIC' } }), 'data: {broken\n\n', 'data: null\n\n']) {
    await assert.rejects(streamUpstream(fixture([answer('earlier text'), suffix]).response), (error) => error.streamIntegrity === true && !/PRIVATE_UPSTREAM_DIAGNOSTIC/.test(error.message));
  }
});

test('stream integrity: oversized unterminated events cancel the reader at the byte limit', async () => {
  const upstream = fixture(['data: ' + 'x'.repeat(4 * 1024 * 1024)], { hold: true });
  await assert.rejects(streamUpstream(upstream.response), (error) => error.code === 'UPSTREAM_RESPONSE_TOO_LARGE');
  assert.equal(upstream.cancelled, true);
});

test('stream integrity: timeout cancels a stalled reader and preserves only an explicit partial final answer', async () => {
  const upstream = fixture([answer('partial answer')], { hold: true });
  const result = await streamUpstream(upstream.response, { idleMs: 15 });
  assert.equal(result.content, 'partial answer');
  assert.equal(result.partial, true);
  assert.equal(result.incompleteReason, 'timeout');
  assert.equal(upstream.cancelled, true);
});

test('stream integrity: user cancellation interrupts readers which ignore fetch signals', async () => {
  const upstream = fixture([answer('partial')], { hold: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10);
  await assert.rejects(streamUpstream(upstream.response, { signal: controller.signal }), (error) => error.cancelled === true && error.status === 499);
  clearTimeout(timer);
  assert.equal(upstream.cancelled, true);
});

test('stream integrity: an already cancelled request reads no content', async () => {
  const upstream = fixture([answer('must not be shown', 'stop')]);
  const controller = new AbortController(); controller.abort();
  let shown = false;
  await assert.rejects(streamUpstream(upstream.response, { signal: controller.signal, onContent() { shown = true; } }), (error) => error.cancelled === true);
  assert.equal(shown, false);
  assert.equal(upstream.cancelled, true);
});

test('stream integrity: network disconnect preserves text only as incomplete', async () => {
  const result = await streamUpstream(fixture([answer('received text')], { fail: true }).response);
  assert.equal(result.content, 'received text');
  assert.equal(result.partial, true);
  assert.equal(result.incompleteReason, 'network');
});

test('stream integrity: JSON fallback has the same finish-state and error checks as SSE', async () => {
  const json = (finishReason) => JSON.stringify({ choices: [{ message: { content: 'answer' }, finish_reason: finishReason }] }, null, 2);
  assert.equal((await streamUpstream(fixture([json('stop')]).response)).content, 'answer');
  assert.equal((await streamUpstream(fixture([json('length')]).response)).partial, true);
  assert.equal((await streamUpstream(fixture([json(undefined)]).response)).finishReason, 'incomplete');
  await assert.rejects(streamUpstream(fixture([json('content_filter')]).response), (error) => error.code === 'UPSTREAM_CONTENT_FILTER');
  await assert.rejects(streamUpstream(fixture([JSON.stringify({ error: { message: 'PRIVATE_UPSTREAM_DIAGNOSTIC' } })]).response), (error) => error.code === 'UPSTREAM_STREAM_ERROR' && !/PRIVATE_UPSTREAM_DIAGNOSTIC/.test(error.message));
});

test('stream integrity: hidden reasoning or search placeholders cannot substitute for a final answer', async () => {
  for (const content of ['<think>private</think>', '[SEARCH:example query]']) {
    await assert.rejects(streamUpstream(fixture([answer(content, 'stop')]).response), (error) => error.emptyAnswer === true);
  }
});
