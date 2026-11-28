'use strict';

// Operational app smoke: creates its own guest chats and removes those chats.
// Run explicitly: node scripts/benchmark.js
// PHOTONN_BASE=http://127.0.0.1:7331, PHOTONN_TIERS=easy
// Guest cookies cannot access authenticated Pro/Reasoning tiers.
// This uses keyword markers except for exact math, not a capability score.
const { TASKS: QUALITY_TASKS, evaluateAnswer } = require('./quality-benchmark');

const percentTask = QUALITY_TASKS.find((task) => task.id === 'math-percent');
const TASKS = [
  { id: 'code-sort', tier: 'easy', text: 'Напиши функцию на Python для сортировки списка словарей по полю age и возвращай новый список.', must: [/python/i, /sorted|sort/i, /age/i] },
  { id: 'math-percent', tier: 'easy', text: percentTask.messages[0].content, check: (answer) => evaluateAnswer(percentTask, answer).ok },
  { id: 'logic', tier: 'pro', text: 'Объясни разницу между процессом и потоком и приведи пример на C++ без лишней воды.', must: [/процесс/i, /поток/i] },
  { id: 'factual', tier: 'pro', text: 'Какие модели используются в photonnAI? Ответь списком.', must: [/minimax/i, /nemotron/i] },
  { id: 'creative', tier: 'easy', text: 'Напиши короткий стих про осень из четырёх строк.', must: [/осен/i] },
  { id: 'analysis', tier: 'pro', text: 'Сравни PostgreSQL и SQLite для небольшого веб-приложения: когда что лучше и какие ограничения?', must: [/PostgreSQL/i, /SQLite/i] }
];

function errorCode(code) { const error = new Error(code); error.code = code; return error; }

function optionsFromEnv(env = process.env) {
  let base;
  try {
    base = new URL(env.PHOTONN_BASE || 'http://127.0.0.1:7331');
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
  } catch (error) { throw errorCode('INVALID_BASE'); }
  const tiers = String(env.PHOTONN_TIERS || 'easy').split(',').map((value) => value.trim()).filter(Boolean);
  if (!tiers.length || tiers.some((tier) => !['easy', 'pro'].includes(tier))) throw errorCode('INVALID_TIERS');
  if (tiers.includes('pro')) throw errorCode('GUEST_TIER_UNSUPPORTED');
  const bounded = (name, fallback, max) => {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < 250 || value > max) throw errorCode('INVALID_BUDGET');
    return value;
  };
  return { base: base.toString().replace(/\/$/, ''), tiers: [...new Set(tiers)],
    timeoutMs: bounded('PHOTONN_BENCH_TIMEOUT_MS', 45000, 120000), budgetMs: bounded('PHOTONN_BENCH_BUDGET_MS', 180000, 300000) };
}

function captureGuestCookie(context, headers) {
  const values = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') || ''];
  for (const value of values) {
    const match = /(?:^|,\s*)uid=([a-f0-9]{32})(?=;|,|$)/i.exec(value);
    if (match) context.uid = match[1];
  }
}

async function readTextLimited(response) {
  const limit = 2 * 1024 * 1024;
  if (!response.body || !response.body.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limit) throw errorCode('RESPONSE_TOO_LARGE');
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) {
        reader.cancel().catch(() => {});
        throw errorCode('RESPONSE_TOO_LARGE');
      }
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}

async function requestText(context, pathname, method, body, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const expiry = new Promise((resolve, reject) => {
    timer = setTimeout(() => { reject(errorCode('TIMEOUT')); controller.abort(); }, timeoutMs);
  });
  const operation = (async () => {
    const headers = {};
    if (context.uid) headers.Cookie = 'uid=' + context.uid;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await context.fetch(context.base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
    captureGuestCookie(context, response.headers);
    if (!response.ok) {
      if (response.body && response.body.cancel) response.body.cancel().catch(() => {});
      throw errorCode('HTTP_' + response.status);
    }
    return readTextLimited(response);
  })();
  try { return await Promise.race([operation, expiry]); }
  finally { clearTimeout(timer); }
}

function parseSseAnswer(raw) {
  let answer = '';
  let complete = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') { complete = true; continue; }
    if (!payload) continue;
    let event;
    try { event = JSON.parse(payload); } catch (error) { throw errorCode('INVALID_SSE'); }
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw errorCode('INVALID_SSE');
    if (event.error) throw errorCode('SSE_ERROR');
    const choice = event.choices && event.choices[0];
    if (choice && choice.finish_reason && choice.finish_reason !== 'stop') throw errorCode('INCOMPLETE_STREAM');
    if (event.final) {
      if (typeof event.final.content !== 'string') throw errorCode('INVALID_FINAL');
      answer = event.final.content;
      complete = true;
    } else {
      const delta = choice && choice.delta;
      if (delta && typeof delta.content === 'string') answer += delta.content;
    }
  }
  if (!answer.trim()) throw errorCode('EMPTY_ANSWER');
  if (!complete) throw errorCode('INCOMPLETE_STREAM');
  return answer.trim();
}

async function runTask(task, context) {
  const remaining = () => Math.min(context.timeoutMs, context.deadline - context.now());
  if (remaining() <= 0) throw errorCode('BUDGET_EXHAUSTED');
  const rawChat = await requestText(context, '/api/chats', 'POST', undefined, remaining());
  let chat;
  try { chat = JSON.parse(rawChat).chat; } catch (error) { throw errorCode('INVALID_CHAT_RESPONSE'); }
  if (!chat || typeof chat.id !== 'string' || !/^[a-z0-9-]{1,100}$/i.test(chat.id)) throw errorCode('INVALID_CHAT_RESPONSE');
  context.created.add(chat.id);
  if (!context.uid) throw errorCode('GUEST_COOKIE_MISSING');
  if (remaining() <= 0) throw errorCode('BUDGET_EXHAUSTED');
  const started = context.now();
  const raw = await requestText(context, '/api/chat', 'POST', { chatId: chat.id, text: task.text, tier: task.tier, autoPro: false }, remaining());
  const answer = parseSseAnswer(raw);
  const missing = (task.must || []).filter((pattern) => !pattern.test(answer)).map(String);
  const ok = task.check ? task.check(answer) : missing.length === 0;
  return { id: task.id, tier: task.tier, ms: Math.max(0, context.now() - started), chars: answer.length,
    ok, check: task.check ? 'exact_numeric' : 'keyword_markers_only', missing };
}

async function cleanupChats(context) {
  const result = { created: context.created.size, deleted: 0, failed: 0, skipped: 0 };
  const deadline = context.now() + 10000;
  for (const id of context.created) {
    // Never list or touch other chats, and never use an account/admin cookie.
    if (!context.uid || context.now() >= deadline) { result.skipped++; continue; }
    try { await requestText(context, '/api/chats/' + encodeURIComponent(id), 'DELETE', undefined, Math.min(3000, deadline - context.now())); result.deleted++; }
    catch (error) { result.failed++; }
  }
  return result;
}

async function runAppSmoke(options, dependencies = {}) {
  const now = dependencies.now || Date.now;
  const context = { ...options, now, fetch: dependencies.fetch || fetch, uid: '', created: new Set(), deadline: now() + options.budgetMs };
  const rows = [];
  let cleanup;
  try {
    for (const tier of options.tiers) {
      for (const task of TASKS.filter((item) => item.tier === tier)) {
        try { rows.push(await runTask(task, context)); }
        catch (error) {
          const code = /^(?:HTTP_\d{3}|TIMEOUT|RESPONSE_TOO_LARGE|INVALID_SSE|SSE_ERROR|INVALID_FINAL|EMPTY_ANSWER|INCOMPLETE_STREAM|BUDGET_EXHAUSTED|GUEST_COOKIE_MISSING|INVALID_CHAT_RESPONSE)$/.test(error.code || '') ? error.code : 'REQUEST_FAILED';
          rows.push({ id: task.id, tier, ok: false, errorCode: code });
        }
      }
    }
  } finally { cleanup = await cleanupChats(context); }
  return { mode: 'app-operational-smoke', base: options.base, at: new Date().toISOString(),
    note: 'Guest Flash operational streaming/ownership smoke. Only math is checked exactly; keyword markers do not measure general answer quality. Authenticated tiers are not measured.',
    rows, summary: { passed: rows.filter((row) => row.ok).length, total: rows.length }, cleanup };
}

if (require.main === module) {
  Promise.resolve().then(() => runAppSmoke(optionsFromEnv())).then((report) => {
    console.log(JSON.stringify(report, null, 2));
    if (report.summary.passed !== report.summary.total || report.cleanup.failed || report.cleanup.skipped) process.exitCode = 1;
  }).catch((error) => {
    const code = /^(?:INVALID_BASE|INVALID_TIERS|INVALID_BUDGET|GUEST_TIER_UNSUPPORTED)$/.test(error.code || '') ? error.code : 'APP_BENCHMARK_FAILED';
    console.error(JSON.stringify({ error: code }));
    process.exitCode = 2;
  });
}

module.exports = { TASKS, optionsFromEnv, parseSseAnswer, runAppSmoke, captureGuestCookie };
