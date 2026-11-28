'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { repairAnswer } = require('../lib/answer-repair');

test('repair audit: an explicit fenced-JSON request preserves its Markdown wrapper', () => {
  const draft = '```json\n{"ok":true}\n```';
  for (const request of [
    'Верни только JSON в блоке кода Markdown.',
    'Return only JSON inside a fenced code block.',
    'Объясни фразу «только JSON». Сохрани блок кода.'
  ]) {
    const result = repairAnswer({ request, draft });
    assert.equal(result.changed, false, request);
    assert.equal(result.content, draft, request);
  }
});

test('repair audit: contradictory decimal-separator requirements abstain from correction', () => {
  const result = repairAnswer({
    request: 'Calculate 1/8. Return only the number with a decimal point and with a decimal comma.',
    draft: '0.12'
  });
  assert.equal(result.changed, false);
});
