'use strict';

// High-confidence local corrections only. This is not a general maths solver:
// unknown wording, rounding, units and non-terminating decimals abstain.
const MAX_DIGITS = 120;
function gcd(a, b) { a = a < 0n ? -a : a; while (b) { const next = a % b; a = b; b = next; } return a || 1n; }
function rational(n, d = 1n) {
  if (!d || n.toString().length > MAX_DIGITS || d.toString().length > MAX_DIGITS) throw new Error('unsupported');
  if (d < 0n) { n = -n; d = -d; }
  const common = gcd(n, d);
  return { n: n / common, d: d / common };
}
function decimal(text) {
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text) || text.replace(/[^\d]/g, '').length > 40) throw new Error('unsupported');
  const fraction = (text.split('.')[1] || '').length;
  return rational(BigInt(text.replace('.', '')), 10n ** BigInt(fraction));
}
function calculate(source) {
  if (!source || source.length > 256 || /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(source)) return null;
  const input = source.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  let at = 0, count = 0, depth = 0;
  const space = () => { while (/\s/.test(input[at] || '') && at < input.length) at++; };
  function primary() {
    space(); if (++count > 64) throw new Error('unsupported');
    if (input[at] === '+' || input[at] === '-') { const negative = input[at++] === '-'; const value = primary(); return negative ? rational(-value.n, value.d) : value; }
    if (input[at] === '(') { if (++depth > 12) throw new Error('unsupported'); at++; const value = sum(); space(); if (input[at++] !== ')') throw new Error('unsupported'); depth--; return value; }
    const match = /^\d+(?:\.\d+)?/.exec(input.slice(at));
    if (!match) throw new Error('unsupported');
    at += match[0].length;
    return decimal(match[0]);
  }
  function product() {
    let left = primary(); space();
    while (input[at] === '*' || input[at] === '/') {
      const op = input[at++], right = primary();
      left = op === '*' ? rational(left.n * right.n, left.d * right.d) : rational(left.n * right.d, left.d * right.n);
      space();
    }
    return left;
  }
  function sum() {
    let left = product(); space();
    while (input[at] === '+' || input[at] === '-') {
      const op = input[at++], right = product();
      left = rational(left.n * right.d + (op === '+' ? right.n : -right.n) * left.d, left.d * right.d);
      space();
    }
    return left;
  }
  try {
    const percent = /^(\d+(?:\.\d+)?)\s*%\s*(?:от|of)\s*([+-]?\d+(?:\.\d+)?)$/i.exec(input.trim());
    if (percent) { const a = decimal(percent[1]), b = decimal(percent[2]); return rational(a.n * b.n, a.d * b.d * 100n); }
    if (!/[+*/-]/.test(input)) return null;
    const value = sum(); space();
    return at === input.length ? value : null;
  } catch (error) { return null; }
}
function finiteDecimal(value) {
  let d = value.d, twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  const digits = Math.max(twos, fives);
  if (d !== 1n || digits > 24) return null;
  const n = value.n < 0n ? -value.n : value.n;
  let text = (n * (10n ** BigInt(digits)) / value.d).toString().padStart(digits + 1, '0');
  if (digits) text = (text.slice(0, -digits) + '.' + text.slice(-digits)).replace(/0+$/, '').replace(/\.$/, '');
  if (value.n < 0n && n) text = '-' + text;
  return text.length <= 64 ? text : null;
}
function numericContract(request) {
  const directive = /(?:ответь|выведи|верни|answer|return|output)\s+(?:только|only)\s+(?:числом|число|(?:the\s+)?(?:number|numeric value))/i.exec(request);
  if (!directive) return null;
  const tail = request.slice(directive.index + directive[0].length);
  const remainder = tail.replace(/с десятичной (?:точкой|запятой)|with (?:a )?decimal (?:point|comma)|без (?:пояснений|объяснений)(?:\s+и\s+единиц)?|без (?:единиц|markdown)|without (?:explanations?|units?|markdown)|\band\b|[\s.,;:!]/gi, '');
  if (remainder) return null;
  const before = request.slice(0, directive.index).trim().replace(/[.!;]\s*$/, '');
  const expression = before.replace(/^(?:пожалуйста[,\s]*)?(?:вычисли(?:те)?|посчитай(?:те)?|calculate|compute|evaluate)\s*:?\s*/i, '');
  if (expression === before) return null;
  const value = calculate(expression), formatted = value && finiteDecimal(value);
  const comma = /десятичной запятой|decimal comma/i.test(tail), point = /десятичной точкой|decimal point/i.test(tail);
  return formatted === null || (comma && point) ? null : { value, formatted, comma, point };
}
function requiresBareJson(request) {
  const prose = String(request || '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/«[^»]*»|“[^”]*”|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
  if (/в\s+(?:блоке\s+(?:кода|markdown)|кодово[мй]\s+блоке|markdown)|(?:in|inside|using|with)\s+(?:a\s+)?(?:fenced\s+)?(?:markdown|code)\s+(?:block|fence)|сохрани\s+блок\s+кода|preserve\s+(?:the\s+)?code\s+block/i.test(prose)) return false;
  const directive = /(?:верни(?:те)?|выведи(?:те)?|ответь(?:те)?|return|output|respond(?:\s+with)?)\s+(?:(?:только|only|valid|strict|корректный)\s+){1,3}json\b/i.test(prose);
  return directive || /^\s*(?:только|only)\s+json\b/i.test(prose);
}
function repairAnswer({ request, draft }) {
  const original = typeof draft === 'string' ? draft : '';
  const result = { content: original, changed: false, checks: 0, kind: null };
  if (typeof request !== 'string' || request.length > 4096 || !original.trim() || original.length > 200000) return result;
  if (requiresBareJson(request)) {
    result.checks++;
    const match = /^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/i.exec(original.trim());
    if (match) {
      try { JSON.parse(match[1]); return { content: match[1], changed: true, checks: result.checks, kind: 'json_fence' }; } catch (error) { /* Invalid JSON requires a model review, not guessed edits. */ }
    }
  }
  const contract = numericContract(request);
  if (!contract) return result;
  const raw = original.trim();
  result.checks++;
  const expected = contract.comma ? contract.formatted.replace('.', ',') : contract.formatted;
  // For this narrowly parsed, complete task the calculator is authoritative.
  // Do not mistake a correct intermediate value in prose for the final result.
  if (!/^[+-]?\d+(?:[.,]\d+)?$/.test(raw)) return { content: expected, changed: true, checks: result.checks, kind: 'exact_arithmetic' };
  try {
    const actual = decimal(raw.replace(',', '.'));
    const correct = actual.n * contract.value.d === contract.value.n * actual.d;
    const format = (!contract.point || !raw.includes(',')) && (!contract.comma || !raw.includes('.'));
    if (!correct || !format) return { content: expected, changed: true, checks: result.checks, kind: 'exact_arithmetic' };
  } catch (error) { /* Malformed or excessive model output remains unchanged. */ }
  return result;
}
module.exports = { repairAnswer, requiresBareJson };
