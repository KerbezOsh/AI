'use strict';

// A small deterministic smoke suite, not an intelligence or equivalence score.
// Default: validate local checker fixtures; no network, credentials or chat data.
// Live: node scripts/quality-benchmark.js --live --model publisher/model
// Save explicitly with --output <path>, preferably a workspace work/ directory.
// This measures direct NVIDIA responses, not photonnAI's orchestration pipeline.

const fs = require('node:fs');
const path = require('node:path');
const { modelGenerationPayload } = require('../lib/nim-reasoning');

const DEFAULT_BASE = 'https://integrate.api.nvidia.com/v1';
const DEFAULT_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const MAX_ANSWER_CHARS = 16000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const SYSTEM = 'Follow the requested output format exactly. Solve the task carefully. Return the answer only, without hidden reasoning, introductory text or Markdown unless explicitly requested.';

function sameValue(actual, expected) {
  if (actual === expected) return true;
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') return false;
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  const left = Object.keys(actual).sort();
  const right = Object.keys(expected).sort();
  return left.length === right.length && left.every((key, i) => key === right[i] && sameValue(actual[key], expected[key]));
}

function exactJson(expected) {
  return (answer) => {
    try { return sameValue(JSON.parse(answer), expected); } catch (error) { return false; }
  };
}

const TASKS = [
  {
    id: 'math-percent', category: 'math', criterion: 'Only the numeric value 7461.3, without explanation.',
    messages: [{ role: 'user', content: 'Вычисли 17% от 43890. Ответь только числом с десятичной точкой, без пояснений и единиц.' }],
    check: (answer) => /^-?\d+(?:\.\d+)?$/.test(answer) && Math.abs(Number(answer) - 7461.3) < 1e-9,
    good: '7461.3', bad: ['746', 'Ответ: 7461.3', '7461.3\n100']
  },
  {
    id: 'math-precedence', category: 'math', criterion: 'One JSON object with exactly {"answer":51}.',
    messages: [{ role: 'user', content: 'Вычисли (18 + 6) / 3 * 7 - 5. Верни только JSON-объект с единственным ключом "answer" и числовым результатом.' }],
    check: exactJson({ answer: 51 }), good: '{"answer":51}',
    bad: ['{"answer":11}', '{"answer":"51"}', '{"answer":51,"explanation":"done"}']
  },
  {
    id: 'instruction-filter', category: 'instructions', criterion: 'Exactly two lines: pear, then plum; no bullets or other words.',
    messages: [{ role: 'user', content: 'Список: pear, apple, plum, banana. Выведи только слова, начинающиеся с p, сохрани исходный порядок. Каждое слово на отдельной строке. Без нумерации и пояснений.' }],
    check: (answer) => answer === 'pear\nplum', good: 'pear\nplum',
    bad: ['plum\npear', '- pear\n- plum', 'pear\napple\nplum']
  },
  {
    id: 'json-types', category: 'json', criterion: 'Exact JSON keys and values, preserving false, zero and array order.',
    messages: [{ role: 'user', content: 'Верни только корректный JSON без Markdown. Объект: name — строка probe; active — булево false; count — число 0; tags — массив строк a и b в этом порядке. Других ключей не добавляй.' }],
    check: exactJson({ name: 'probe', active: false, count: 0, tags: ['a', 'b'] }),
    good: '{"tags":["a","b"],"count":0,"active":false,"name":"probe"}',
    bad: ['{"name":"probe","active":"false","count":0,"tags":["a","b"]}', '{"name":"probe","active":false,"count":"0","tags":["a","b"]}', '```json\n{"name":"probe","active":false,"count":0,"tags":["a","b"]}\n```']
  },
  {
    id: 'logic-entailment', category: 'logic', criterion: 'Exactly A: the valid implication, without reversing it.',
    messages: [{ role: 'user', content: 'Все предметы в коробке синие. Кубик находится в коробке. Что обязательно следует из этих утверждений? A: кубик синий. B: все синие предметы находятся в коробке. C: в коробке только кубики. Ответь ровно одной латинской буквой.' }],
    check: (answer) => answer === 'A', good: 'A', bad: ['B', 'A и B', 'Ответ: A']
  },
  {
    id: 'context-update', category: 'context', criterion: 'Recall the updated project name and unchanged code from earlier turns.',
    messages: [
      { role: 'user', content: 'Для следующих вопросов запомни два значения: проект называется Лира, код проекта amber-47.' },
      { role: 'assistant', content: 'Запомнил название проекта и код.' },
      { role: 'user', content: 'Исправление: проект теперь называется Орбита. Код остаётся прежним.' },
      { role: 'assistant', content: 'Название обновлено, код оставлен прежним.' },
      { role: 'user', content: 'Верни только JSON с текущими значениями: ключ project — название проекта, ключ code — его код. Не добавляй другие ключи.' }
    ],
    check: exactJson({ project: 'Орбита', code: 'amber-47' }), good: '{"project":"Орбита","code":"amber-47"}',
    bad: ['{"project":"Лира","code":"amber-47"}', '{"project":"Орбита","code":"orbit-47"}', '{"project":"Орбита"}']
  },
  {
    id: 'code-repair', category: 'code', criterion: 'Repair only the subtraction operator in the supplied add function. No model code is executed.',
    messages: [{ role: 'user', content: 'Исправь функцию JavaScript так, чтобы она складывала a и b: function add(a, b) { return a - b; }. Замени только оператор вычитания на оператор сложения. Не меняй имена и структуру. Верни только исправленный код, без Markdown и объяснений.' }],
    // A deliberately constrained lexical repair, not a general code evaluator.
    check: (answer) => answer.replace(/\s+/g, '') === 'functionadd(a,b){returna+b;}',
    good: 'function add(a, b) { return a + b; }',
    bad: ['function add(a, b) { return a - b; }', 'function add(a, b) { return String(a) + String(b); }', '```js\nfunction add(a, b) { return a + b; }\n```']
  },
  {
    id: 'code-trace', category: 'code', criterion: 'Trace the supplied JS: input order is unchanged and deduplicated output is numerically sorted.',
    messages: [{ role: 'user', content: 'Не запускай код, определи результат:\nconst a = [3, 1, 3];\nconst b = [...new Set(a)].sort((x, y) => x - y);\nconsole.log(JSON.stringify({ a, b }));\nВерни ровно JSON, который напечатает console.log, без Markdown и объяснений.' }],
    check: exactJson({ a: [3, 1, 3], b: [1, 3] }), good: '{"a":[3,1,3],"b":[1,3]}',
    bad: ['{"a":[1,3],"b":[1,3]}', '{"a":[3,1,3],"b":[3,1]}', '{"a":[3,1,3],"b":[1,3,3]}']
  }
];

function evaluateAnswer(task, raw, finishReason) {
  if (typeof raw !== 'string' || raw.length > MAX_ANSWER_CHARS) return { ok: false, reason: 'invalid_or_oversized_answer' };
  if (finishReason === 'length') return { ok: false, reason: 'response_truncated' };
  if (finishReason !== undefined && finishReason !== 'stop') return { ok: false, reason: 'response_not_completed' };
  const answer = raw.replace(/\r\n/g, '\n').trim();
  try { return task.check(answer) ? { ok: true, reason: 'matched' } : { ok: false, reason: 'criterion_not_met' }; }
  catch (error) { return { ok: false, reason: 'criterion_not_met' }; }
}

function fixtureReport(tasks = TASKS) {
  const rows = tasks.map((task) => {
    const acceptsGood = evaluateAnswer(task, task.good, 'stop').ok;
    const rejectsBad = task.bad.map((answer) => !evaluateAnswer(task, answer, 'stop').ok);
    return { id: task.id, category: task.category, checks: 1 + rejectsBad.length,
      passed: Number(acceptsGood) + rejectsBad.filter(Boolean).length, ok: acceptsGood && rejectsBad.every(Boolean) };
  });
  return { mode: 'offline-fixtures', measuredModel: false,
    note: 'Validates benchmark checkers only. This is not a model quality result.', rows,
    summary: { checks: rows.reduce((n, row) => n + row.checks, 0), passed: rows.reduce((n, row) => n + row.passed, 0) } };
}

function benchmarkError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function integerOption(raw, minimum, maximum) {
  if (!/^\d+$/.test(String(raw)) || Number(raw) < minimum || Number(raw) > maximum) throw benchmarkError('INVALID_NUMERIC_OPTION');
  return Number(raw);
}

function parseArgs(argv) {
  const options = { live: false, help: false, limit: 8, timeoutMs: 15000, budgetMs: 90000, maxTokens: 768, taskIds: null, model: null, output: null };
  let explicitDry = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') { options.live = true; continue; }
    if (arg === '--dry') { explicitDry = true; continue; }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (!['--limit', '--timeout-ms', '--budget-ms', '--max-tokens', '--tasks', '--model', '--output'].includes(arg)) throw benchmarkError('UNKNOWN_OPTION');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw benchmarkError('MISSING_OPTION_VALUE');
    if (arg === '--limit') options.limit = integerOption(value, 1, TASKS.length);
    if (arg === '--timeout-ms') options.timeoutMs = integerOption(value, 250, 30000);
    if (arg === '--budget-ms') options.budgetMs = integerOption(value, 250, 180000);
    if (arg === '--max-tokens') options.maxTokens = integerOption(value, 64, 4096);
    if (arg === '--tasks') {
      options.taskIds = value.split(',');
      if (new Set(options.taskIds).size !== options.taskIds.length || options.taskIds.some((id) => !TASKS.some((task) => task.id === id))) throw benchmarkError('UNKNOWN_OR_DUPLICATE_TASK');
    }
    if (arg === '--model') options.model = value;
    if (arg === '--output') options.output = value;
  }
  if (explicitDry && options.live) throw benchmarkError('CONFLICTING_MODES');
  return options;
}

function selectTasks(options) {
  const tasks = options.taskIds ? options.taskIds.map((id) => TASKS.find((task) => task.id === id)) : TASKS;
  return tasks.slice(0, options.limit);
}

function liveConfiguration(options, env = process.env, keyReader) {
  let apiKey = String(env.NVIDIA_API_KEY || '').trim();
  if (!apiKey) {
    try {
      const key = keyReader ? keyReader() : JSON.parse(fs.readFileSync(path.join(__dirname, '../data/key.json'), 'utf8'));
      if (key && typeof key.apiKey === 'string') apiKey = key.apiKey.trim();
    } catch (error) { /* Only the credential file is optional; no other project data is read. */ }
  }
  if (!apiKey) throw benchmarkError('NVIDIA_API_KEY_MISSING');
  const model = options.model || env.PHOTONN_QUALITY_MODEL || env.NVIDIA_UTILITY_MODEL ||
    String(env.NVIDIA_FLASH_MODELS || '').split(',').map((value) => value.trim()).find(Boolean) || DEFAULT_MODEL;
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.:@+-]+$/i.test(model)) throw benchmarkError('INVALID_MODEL');
  let base;
  try {
    base = new URL(env.NVIDIA_API_BASE || DEFAULT_BASE);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
    if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) || base.username || base.password || base.search || base.hash) throw new Error();
  } catch (error) { throw benchmarkError('INVALID_API_BASE'); }
  return { apiKey, model, base: base.toString().replace(/\/$/, '') };
}

async function readJsonLimited(response) {
  let text = '';
  if (response.body && response.body.getReader) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) { reader.cancel().catch(() => {}); throw benchmarkError('RESPONSE_TOO_LARGE'); }
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
  } else {
    text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw benchmarkError('RESPONSE_TOO_LARGE');
  }
  try { return JSON.parse(text); } catch (error) { throw benchmarkError('INVALID_RESPONSE_JSON'); }
}

async function requestAnswer(task, options, config, fetcher, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((resolve, reject) => {
    timer = setTimeout(() => { reject(benchmarkError('TIMEOUT')); controller.abort(); }, timeoutMs);
  });
  const operation = (async () => {
    const response = await fetcher(config.base + '/chat/completions', {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(modelGenerationPayload(config.model, { model: config.model, messages: [{ role: 'system', content: SYSTEM }].concat(task.messages),
        max_tokens: options.maxTokens, temperature: 0, top_p: 0.95,
        stream: false }, { thinking: false }))
    });
    if (!response.ok) {
      if (response.body && response.body.cancel) response.body.cancel().catch(() => {});
      throw benchmarkError('HTTP_' + (Number.isInteger(response.status) ? response.status : 'ERROR'));
    }
    const data = await readJsonLimited(response);
    const choice = data && data.choices && data.choices[0];
    if (!choice || !choice.message || typeof choice.message.content !== 'string') throw benchmarkError('INVALID_RESPONSE_SHAPE');
    const usage = {};
    for (const field of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
      const value = data.usage && data.usage[field];
      if (Number.isSafeInteger(value) && value >= 0 && value <= 10000000) usage[field] = value;
    }
    const reportedModel = typeof data.model === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.:@+-]+$/i.test(data.model) && data.model.length <= 200 ? data.model : null;
    return { answer: choice.message.content, model: reportedModel || config.model, modelSource: reportedModel ? 'response' : 'requested', finishReason: ['stop', 'length', 'content_filter', 'tool_calls'].includes(choice.finish_reason) ? choice.finish_reason : 'other', usage };
  })();
  try { return await Promise.race([operation, expired]); }
  finally { clearTimeout(timer); }
}

async function runLive(options, config, dependencies = {}) {
  const fetcher = dependencies.fetch || fetch;
  const now = dependencies.now || Date.now;
  const started = now();
  const rows = [];
  for (const task of selectTasks(options)) {
    const remaining = options.budgetMs - (now() - started);
    if (remaining <= 0) {
      rows.push({ id: task.id, category: task.category, status: 'skipped', errorCode: 'BUDGET_EXHAUSTED' });
      continue;
    }
    const before = now();
    try {
      const result = await requestAnswer(task, options, config, fetcher, Math.min(options.timeoutMs, remaining));
      const checked = evaluateAnswer(task, result.answer, result.finishReason);
      rows.push({ id: task.id, category: task.category, model: result.model.split(config.apiKey).join('[REDACTED]'), modelSource: result.modelSource, status: checked.ok ? 'passed' : 'failed', reason: checked.reason,
        elapsedMs: Math.max(0, now() - before), answerChars: result.answer.length, finishReason: result.finishReason, usage: result.usage, criterion: task.criterion });
    } catch (error) {
      const code = error && /^(?:HTTP_\d{3}|HTTP_ERROR|TIMEOUT|RESPONSE_TOO_LARGE|INVALID_RESPONSE_JSON|INVALID_RESPONSE_SHAPE)$/.test(error.code || '') ? error.code : 'NETWORK_ERROR';
      rows.push({ id: task.id, category: task.category, status: 'error', errorCode: code, elapsedMs: Math.max(0, now() - before) });
    }
  }
  const summary = { selected: rows.length, passed: 0, failed: 0, error: 0, skipped: 0 };
  for (const row of rows) summary[row.status]++;
  return { mode: 'live-direct-nvidia', measuredModel: true, at: new Date().toISOString(),
    model: config.model.split(config.apiKey).join('[REDACTED]'), actualModels: [...new Set(rows.filter((row) => row.modelSource === 'response').map((row) => row.model))], endpointOrigin: new URL(config.base).origin,
    note: 'Eight-task deterministic smoke at most. Not a general intelligence score, model equivalence claim or measurement of photonnAI orchestration.',
    limits: { maxRequests: rows.length, maxTokensPerRequest: options.maxTokens, timeoutMs: options.timeoutMs, budgetMs: options.budgetMs },
    elapsedMs: Math.max(0, now() - started), summary, rows };
}

const HELP = `Usage: node scripts/quality-benchmark.js [--dry | --live] [options]
Default: offline positive/negative checker fixtures; no credentials or network.
--live                 Explicitly allow at most 8 direct NVIDIA requests, no retries.
--model publisher/id   Override PHOTONN_QUALITY_MODEL / NVIDIA model environment.
--tasks id,id          Choose tasks in this order (see default offline report for ids).
--limit 1..8           Limit selected tasks; default 8.
--timeout-ms 250..30000  Per-request timeout including reading the response; default 15000.
--budget-ms 250..180000 Total wall-time budget; default 90000.
--max-tokens 64..4096  Completion cap per request; default 768; allow room for reasoning.
--output path          Explicit JSON output path; otherwise prints only to stdout.
Credentials: NVIDIA_API_KEY, or the existing data/key.json credential only.
No chat/history files are read or written. Raw model answers and credentials are not logged.
`;

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) { console.log(HELP); return 0; }
  const report = options.live ? await runLive(options, liveConfiguration(options)) : fixtureReport(selectTasks(options));
  const output = JSON.stringify(report, null, 2);
  if (options.output) {
    const target = path.resolve(options.output);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, output + '\n');
  }
  console.log(output);
  return options.live ? Number(report.summary.passed !== report.summary.selected) : Number(report.rows.some((row) => !row.ok));
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    const code = error && /^(?:INVALID_NUMERIC_OPTION|UNKNOWN_OPTION|MISSING_OPTION_VALUE|UNKNOWN_OR_DUPLICATE_TASK|CONFLICTING_MODES|NVIDIA_API_KEY_MISSING|INVALID_MODEL|INVALID_API_BASE)$/.test(error.code || '') ? error.code : 'BENCHMARK_FAILED';
    console.error(JSON.stringify({ error: code }));
    process.exitCode = 2;
  });
}

module.exports = { TASKS, evaluateAnswer, fixtureReport, parseArgs, selectTasks, liveConfiguration, runLive, sameValue };
