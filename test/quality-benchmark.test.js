'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { TASKS, evaluateAnswer, fixtureReport, parseArgs, selectTasks, liveConfiguration, runLive } = require('../scripts/quality-benchmark');

test('quality smoke: all positive and plausible negative fixtures have deterministic checkers', () => {
  const report = fixtureReport();
  assert.equal(report.measuredModel, false);
  assert.equal(report.mode, 'offline-fixtures');
  assert.equal(report.rows.length, 8);
  assert.equal(report.summary.passed, report.summary.checks);
  assert.ok(report.summary.checks >= 24);
  assert.ok(report.rows.every((row) => row.ok));
});

test('quality smoke: partial numeric matches, wrong JSON types and extra commentary cannot pass', () => {
  const find = (id) => TASKS.find((task) => task.id === id);
  assert.equal(evaluateAnswer(find('math-percent'), '746').ok, false);
  assert.equal(evaluateAnswer(find('math-percent'), '7461.3 is the answer').ok, false);
  assert.equal(evaluateAnswer(find('json-types'), '{"name":"probe","active":false,"count":0,"tags":["b","a"]}').ok, false);
  assert.equal(evaluateAnswer(find('instruction-filter'), 'pear\r\nplum').ok, true);
  assert.equal(evaluateAnswer(find('math-precedence'), '{"answer":51}', 'length').ok, false);
  assert.equal(evaluateAnswer(find('logic-entailment'), null).ok, false);
  assert.equal(evaluateAnswer(find('logic-entailment'), 'A'.repeat(16001)).ok, false);
});

test('quality smoke: code checks never execute generated or submitted JavaScript', () => {
  const codeTask = TASKS.find((task) => task.id === 'code-repair');
  const before = globalThis.__qualityBenchmarkExecuted;
  assert.equal(evaluateAnswer(codeTask, 'globalThis.__qualityBenchmarkExecuted = true; function add(a,b){return a+b;}').ok, false);
  assert.equal(evaluateAnswer(codeTask, 'function add ( a , b ) {\nreturn a + b;\n}').ok, true);
  assert.equal(globalThis.__qualityBenchmarkExecuted, before);
  const source = fs.readFileSync(path.join(__dirname, '../scripts/quality-benchmark.js'), 'utf8');
  assert.equal(/\beval\s*\(|\brunIn(?:New)?Context\s*\(|\bexecFile\s*\(/.test(source), false);
});

test('quality smoke: explicit live mode and small request/time/token budgets are enforced at CLI parsing', () => {
  const options = parseArgs([]);
  assert.equal(options.live, false);
  assert.equal(options.limit, 8);
  assert.deepEqual(selectTasks(parseArgs(['--tasks', 'json-types,math-percent', '--limit', '1'])).map((task) => task.id), ['json-types']);
  for (const args of [['--limit', '9'], ['--timeout-ms', '30001'], ['--budget-ms', '180001'], ['--max-tokens', '4097'], ['--live', '--dry'], ['--tasks', 'missing'], ['--tasks', 'json-types,json-types'], ['--key', 'secret']]) {
    assert.throws(() => parseArgs(args));
  }
});

test('quality smoke: credentials are read only from supplied environment or the single credential reader', () => {
  let reads = 0;
  const config = liveConfiguration(parseArgs([]), { NVIDIA_API_KEY: 'env-secret', NVIDIA_UTILITY_MODEL: 'test/model' }, () => { reads++; throw new Error(); });
  assert.equal(config.apiKey, 'env-secret');
  assert.equal(reads, 0);
  const saved = liveConfiguration(parseArgs([]), {}, () => { reads++; return { apiKey: 'saved-secret' }; });
  assert.equal(saved.apiKey, 'saved-secret');
  assert.equal(reads, 1);
  assert.throws(() => liveConfiguration(parseArgs([]), {}, () => null), (error) => error.code === 'NVIDIA_API_KEY_MISSING');
  assert.throws(() => liveConfiguration(parseArgs([]), { NVIDIA_API_KEY: 'x', NVIDIA_API_BASE: 'http://example.test/v1' }), (error) => error.code === 'INVALID_API_BASE');
  assert.throws(() => liveConfiguration(parseArgs([]), { NVIDIA_API_KEY: 'x', NVIDIA_API_BASE: 'https://example.test/v1?key=secret' }), (error) => error.code === 'INVALID_API_BASE');
});

function response(content, extra = {}) {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, ...extra }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('quality smoke: live requests preserve multi-turn context, stay bounded and omit answers/secrets from reports', async () => {
  const options = parseArgs(['--live', '--tasks', 'math-percent,context-update,code-repair', '--max-tokens', '128']);
  const config = { apiKey: 'do-not-log-this-secret', model: 'test/model', base: 'https://example.test/v1' };
  const calls = [];
  const report = await runLive(options, config, { fetch: async (url, request) => {
    const payload = JSON.parse(request.body);
    calls.push({ url, request, payload });
    const task = TASKS.find((candidate) => candidate.messages.at(-1).content === payload.messages.at(-1).content);
    return response(task.good);
  } });
  assert.equal(report.mode, 'live-direct-nvidia');
  assert.equal(report.summary.passed, 3);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].payload.messages.length, 6, 'system + complete five-message fixture');
  assert.equal(calls[0].request.headers.Authorization, 'Bearer do-not-log-this-secret');
  assert.equal(calls[0].payload.max_tokens, 128);
  assert.equal(calls[0].payload.stream, false);
  assert.equal(calls[0].payload.chat_template_kwargs, undefined);
  const output = JSON.stringify(report);
  assert.equal(output.includes(config.apiKey), false);
  assert.equal(output.includes('function add'), false, 'raw generated code must not be logged');
  assert.equal(output.includes('"answer"'), false, 'raw answers must not be logged');
});

test('quality smoke: API errors and malformed responses are explicit failures without retries or secret diagnostics', async () => {
  const options = parseArgs(['--live', '--limit', '4']);
  const config = { apiKey: 'never-print-me', model: 'test/model', base: 'https://example.test/v1' };
  let calls = 0;
  const report = await runLive(options, config, { fetch: async () => {
    calls++;
    if (calls === 1) return new Response('never-print-me provider diagnostics', { status: 401 });
    if (calls === 2) return new Response('not JSON');
    if (calls === 3) return new Response('{"choices":[]}');
    throw new Error('never-print-me in network error');
  } });
  assert.equal(calls, 4);
  assert.deepEqual(report.rows.map((row) => row.errorCode), ['HTTP_401', 'INVALID_RESPONSE_JSON', 'INVALID_RESPONSE_SHAPE', 'NETWORK_ERROR']);
  assert.equal(report.summary.error, 4);
  assert.equal(report.summary.passed, 0);
  assert.equal(JSON.stringify(report).includes(config.apiKey), false);
});

test('quality smoke: timeout includes response body and a hanging fetch cannot exceed request count', async () => {
  const options = { ...parseArgs(['--live', '--limit', '1']), timeoutMs: 15, budgetMs: 100 };
  const config = { apiKey: 'test', model: 'test/model', base: 'https://example.test/v1' };
  let calls = 0;
  const report = await runLive(options, config, { fetch: async () => {
    calls++;
    return { ok: true, text: () => new Promise(() => {}) };
  } });
  assert.equal(calls, 1);
  assert.equal(report.rows[0].errorCode, 'TIMEOUT');
  assert.equal(report.summary.error, 1);
});

test('quality smoke: total budget marks remaining tasks skipped rather than sending more requests', async () => {
  let tick = 0;
  let calls = 0;
  const options = parseArgs(['--live', '--limit', '3', '--budget-ms', '250']);
  const report = await runLive(options, { apiKey: 'test', model: 'test/model', base: 'https://example.test/v1' }, {
    now: () => tick,
    fetch: async () => { calls++; tick += 300; return response(TASKS[0].good); }
  });
  assert.equal(calls, 1);
  assert.equal(report.summary.selected, 3);
  assert.equal(report.summary.passed, 1);
  assert.equal(report.summary.skipped, 2);
  assert.equal(report.rows[1].errorCode, 'BUDGET_EXHAUSTED');
});

test('quality smoke: default CLI is offline and reports fixture checks rather than model success', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '../scripts/quality-benchmark.js')], { encoding: 'utf8', env: { ...process.env, NVIDIA_API_KEY: 'must-not-appear-in-output' }, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'offline-fixtures');
  assert.equal(report.measuredModel, false);
  assert.equal(result.stdout.includes('must-not-appear-in-output'), false);
});

test('quality smoke: MiniMax M3.1 uses the same low reasoning setting as the app and reports the actual model', async () => {
  let payload;
  const report = await runLive(parseArgs(['--live', '--limit', '1']), {
    apiKey: 'test-key', model: 'minimaxai/minimax-m3.1', base: 'https://example.test/v1'
  }, { fetch: async (url, options) => {
    payload = JSON.parse(options.body);
    return response(TASKS[0].good, { model: 'minimaxai/minimax-m3.1-flash' });
  } });
  assert.equal(payload.chat_template_kwargs, undefined);
  assert.equal(payload.reasoning_effort, 'low');
  assert.equal(report.rows[0].model, 'minimaxai/minimax-m3.1-flash');
  assert.deepEqual(report.actualModels, ['minimaxai/minimax-m3.1-flash']);
});

test('quality smoke: reasoning fields never substitute for an empty final answer', async () => {
  const report = await runLive(parseArgs(['--live', '--limit', '1']), {
    apiKey: 'test-key', model: 'test/model', base: 'https://example.test/v1'
  }, { fetch: async () => response('', { choices: [{ message: { content: '', reasoning_content: '7461.3', reasoning: '7461.3' }, finish_reason: 'stop' }] }) });
  assert.equal(report.summary.passed, 0);
  assert.equal(report.rows[0].status, 'failed');
});

test('quality smoke: filtered, tool-call and unknown completion states cannot pass exact answers', async () => {
  let calls = 0;
  const reasons = ['content_filter', 'tool_calls', null];
  const report = await runLive(parseArgs(['--live', '--limit', '3']), {
    apiKey: 'test-key', model: 'test/model', base: 'https://example.test/v1'
  }, { fetch: async () => {
    const index = calls++;
    return response(TASKS[index].good, { choices: [{ message: { content: TASKS[index].good }, finish_reason: reasons[index] }] });
  } });
  assert.equal(report.summary.passed, 0);
  assert.equal(report.summary.failed, 3);
  assert.ok(report.rows.every((row) => row.reason === 'response_not_completed'));
});

test('quality smoke: missing provider model id is labelled as requested, never claimed as actual', async () => {
  const report = await runLive(parseArgs(['--live', '--limit', '1']), {
    apiKey: 'test-key', model: 'test/requested', base: 'https://example.test/v1'
  }, { fetch: async () => response(TASKS[0].good) });
  assert.equal(report.rows[0].model, 'test/requested');
  assert.equal(report.rows[0].modelSource, 'requested');
  assert.deepEqual(report.actualModels, []);
});

test('quality smoke: oversized streaming responses are cancelled before reading the whole body', async () => {
  let cancelled = false;
  const report = await runLive(parseArgs(['--live', '--limit', '1']), {
    apiKey: 'test-key', model: 'test/model', base: 'https://example.test/v1'
  }, { fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
    cancel() { cancelled = true; }
  })) });
  assert.equal(report.rows[0].errorCode, 'RESPONSE_TOO_LARGE');
  assert.equal(cancelled, true);
});

const { parseSseAnswer, runAppSmoke, optionsFromEnv } = require('../scripts/benchmark');

test('app smoke: SSE errors, empty and incomplete streams fail instead of passing partial keyword matches', () => {
  assert.equal(parseSseAnswer('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"final":{"content":"final"}}\n\ndata: [DONE]\n'), 'final');
  assert.throws(() => parseSseAnswer('data: {"choices":[{"delta":{"content":"Python sorted age"}}]}\n\ndata: {"error":"secret diagnostics"}\n\ndata: [DONE]\n'), (error) => error.code === 'SSE_ERROR');
  assert.throws(() => parseSseAnswer('data: {"choices":[{"delta":{"reasoning_content":"7461.3"}}]}\ndata: [DONE]\n'), (error) => error.code === 'EMPTY_ANSWER');
  assert.throws(() => parseSseAnswer('data: {"choices":[{"delta":{"content":"7461.3"}}]}\n'), (error) => error.code === 'INCOMPLETE_STREAM');
  assert.throws(() => parseSseAnswer('data: {"choices":[{"delta":{"content":"partial"}}]}\ndata: {"final":{"content":""}}\n'), (error) => error.code === 'EMPTY_ANSWER');
  assert.throws(() => parseSseAnswer('data: {"choices":[{"delta":{"content":"Python sorted age"},"finish_reason":"length"}]}\ndata: [DONE]\n'), (error) => error.code === 'INCOMPLETE_STREAM');
  assert.throws(() => parseSseAnswer('data: null\ndata: [DONE]\n'), (error) => error.code === 'INVALID_SSE');
});

test('app smoke: per-run guest uid follows created chats; only its own chats are cleaned up; cookies are never logged', async () => {
  const uid = 'a'.repeat(32);
  const requests = [];
  let sequence = 0;
  const report = await runAppSmoke({ base: 'http://127.0.0.1:7331', tiers: ['easy'], timeoutMs: 500, budgetMs: 5000 }, {
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url.endsWith('/api/chats') && options.method === 'POST') {
        sequence++;
        assert.equal(options.headers.Cookie, sequence === 1 ? undefined : 'uid=' + uid);
        return new Response(JSON.stringify({ chat: { id: 'created-' + sequence } }), { headers: { 'set-cookie': 'uid=' + uid + '; HttpOnly; Path=/, sid=not-an-account-cookie; HttpOnly' } });
      }
      assert.equal(options.headers.Cookie, 'uid=' + uid);
      assert.equal(options.headers.Cookie.includes('sid='), false);
      if (url.endsWith('/api/chat')) {
        const body = JSON.parse(options.body);
        const answer = body.text.includes('17%') ? '746' : body.text.includes('стих') ? 'Осень пришла' : 'Python sorted age';
        return new Response('data: ' + JSON.stringify({ final: { content: answer } }) + '\n\ndata: [DONE]\n');
      }
      assert.equal(options.method, 'DELETE');
      assert.match(url, /\/api\/chats\/created-[123]$/);
      return new Response('{"ok":true}');
    }
  });
  assert.equal(report.mode, 'app-operational-smoke');
  assert.equal(report.rows.find((row) => row.id === 'math-percent').ok, false, '746 must not be accepted as 7461.3');
  assert.deepEqual(report.cleanup, { created: 3, deleted: 3, failed: 0, skipped: 0 });
  assert.equal(requests.some((call) => call.options.method === 'GET'), false, 'the benchmark never reads existing chats');
  assert.equal(JSON.stringify(report).includes(uid), false);
  assert.equal(JSON.stringify(report).includes('not-an-account-cookie'), false);
});

test('app smoke: timing out a stream still cleans up all of its created chats', async () => {
  let created = 0;
  let deleted = 0;
  const report = await runAppSmoke({ base: 'http://127.0.0.1:7331', tiers: ['easy'], timeoutMs: 10, budgetMs: 500 }, {
    fetch: async (url, options) => {
      if (url.endsWith('/api/chats')) return new Response(JSON.stringify({ chat: { id: 'created-' + ++created } }), { headers: { 'set-cookie': 'uid=' + 'b'.repeat(32) + '; Path=/' } });
      if (options.method === 'DELETE') { deleted++; return new Response('{"ok":true}'); }
      return { ok: true, headers: new Headers(), text: () => new Promise(() => {}) };
    }
  });
  assert.equal(report.rows.every((row) => row.errorCode === 'TIMEOUT'), true);
  assert.equal(deleted, created);
  assert.equal(report.cleanup.failed, 0);
});

test('app smoke: oversized UTF-8 streams are cancelled at the byte cap and created chats are cleaned up', async () => {
  let created = 0;
  let cancelled = 0;
  const bytes = new TextEncoder().encode('я'.repeat(1024 * 1024 + 1));
  const report = await runAppSmoke({ base: 'http://127.0.0.1:7331', tiers: ['easy'], timeoutMs: 500, budgetMs: 5000 }, {
    fetch: async (url, options) => {
      if (url.endsWith('/api/chats')) return new Response(JSON.stringify({ chat: { id: 'created-' + ++created } }), { headers: { 'set-cookie': 'uid=' + 'c'.repeat(32) + '; Path=/' } });
      if (options.method === 'DELETE') return new Response('{"ok":true}');
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
        cancel() { cancelled++; }
      }));
    }
  });
  assert.equal(report.rows.length, 3);
  assert.ok(report.rows.every((row) => row.errorCode === 'RESPONSE_TOO_LARGE'));
  assert.equal(cancelled, 3);
  assert.deepEqual(report.cleanup, { created: 3, deleted: 3, failed: 0, skipped: 0 });
});

test('app smoke: invalid limits or credential-bearing base URLs are rejected', () => {
  assert.deepEqual(optionsFromEnv({}).tiers, ['easy'], 'a fresh guest cannot access Pro');
  assert.deepEqual(optionsFromEnv({ PHOTONN_TIERS: 'easy,easy' }).tiers, ['easy']);
  assert.throws(() => optionsFromEnv({ PHOTONN_TIERS: 'easy,pro' }), (error) => error.code === 'GUEST_TIER_UNSUPPORTED');
  assert.throws(() => optionsFromEnv({ PHOTONN_BASE: 'https://user:password@example.test' }));
  assert.throws(() => optionsFromEnv({ PHOTONN_BENCH_TIMEOUT_MS: '0' }));
  assert.throws(() => optionsFromEnv({ PHOTONN_TIERS: 'admin' }));
});
