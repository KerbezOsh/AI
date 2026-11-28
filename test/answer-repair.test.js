'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { repairAnswer } = require('../lib/answer-repair');
const fix = (request, draft) => repairAnswer({ request, draft });

test('local repair removes only the wrapper of valid JSON explicitly requested without Markdown', () => {
  const json = '{"ok":false,"count":0,"items":["a","b"],"note":"```"}';
  const result = fix('Верни только JSON без Markdown.', '```json\n' + json + '\n```');
  assert.equal(result.content, json);
  assert.equal(result.changed, true);
  for (const draft of [json, 'Text\n```json\n{}\n```', '```json\n{"a":}\n```', '```json\n{}\n```\n```json\n{}\n```']) assert.equal(fix('Верни только JSON', draft).changed, false);
  assert.equal(fix('Объясни этот JSON', '```json\n{}\n```').changed, false);
});

test('local arithmetic repairs exact bare numeric answers, including precedence and decimal arithmetic', () => {
  for (const [expression, wrong, expected] of [
    ['2+2', '5', '4'], ['17 * 19', '322', '323'], ['(18 + 6) / 3 * 7 - 5', '11', '51'],
    ['0.1+0.2', '0.30000000000000004', '0.3'], ['17% от 43890', '746', '7461.3'],
    ['-2 * (3 + 4)', '14', '-14'], ['1/8', '0.12', '0.125'], ['2 - 2', '-1', '0']
  ]) {
    const request = 'Вычисли ' + expression + '. Ответь только числом.';
    const result = fix(request, wrong);
    assert.equal(result.content, expected, expression);
    assert.equal(result.kind, 'exact_arithmetic');
    assert.equal(fix(request, expected).changed, false, 'correct answer remains unchanged');
  }
  assert.equal(fix('Calculate 17% of 43890. Return only the number.', '746').content, '7461.3');
  assert.equal(fix('Вычисли 17% от 43890. Ответь только числом с десятичной точкой, без пояснений и единиц.', '746').content, '7461.3');
});

test('local arithmetic respects explicit decimal separators and preserves already-correct bytes', () => {
  assert.equal(fix('Вычисли 1/8. Ответь только числом с десятичной запятой.', '0.12').content, '0,125');
  assert.equal(fix('Вычисли 1/8. Ответь только числом с десятичной точкой.', '0,125').content, '0.125');
  assert.equal(fix('Вычисли 2+2. Ответь только числом.', '  4\n').content, '  4\n');
});

test('local arithmetic abstains on ambiguous, unsupported or context-dependent questions', () => {
  for (const request of [
    'Вычисли 1/3. Ответь только числом.', 'Вычисли 1/0. Ответь только числом.',
    'Вычисли 2026-11-28. Ответь только числом.', 'Вычисли 1,000+1. Ответь только числом.',
    'Вычисли 2**8. Ответь только числом.', 'Вычисли 2^8. Ответь только числом.',
    'Вычисли 2+2 рублей. Ответь только числом.', 'Вычисли 1/8. Ответь только числом, округли до сотых.',
    'Вычисли 1+2. Ответь только числом и прибавь 1.', 'Вычисли скидку 17% от цены. Ответь только числом.',
    'Какова столица? Ответь только числом.', 'Вычисли 43 890+1. Ответь только числом.',
    'Вычисли ' + '('.repeat(20) + '1+1' + ')'.repeat(20) + '. Ответь только числом.',
    'Вычисли Math.random()+1. Ответь только числом.'
  ]) assert.equal(fix(request, '5').changed, false, request);
  assert.equal(fix('Вычисли 2+2. Ответь только числом.', 'Промежуточное 4, итог 5').content, '4');
  assert.equal(fix('Вычисли 2+2 и объясни решение.', '5').changed, false);
});
