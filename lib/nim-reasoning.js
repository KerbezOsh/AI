'use strict';
// Model-specific controls: MiniMax-M3.1 cannot disable reasoning. Its template
// ignores the older M3 thinking_mode and that flag can break structured output.
// https://docs.nvidia.com/nim/large-language-models/2.1.6/get-started/advanced/model-specific-deployment-considerations
// Nemotron 3/3.5 uses enable_thinking, not a generic thinking flag:
// https://github.com/NVIDIA-AI-Blueprints/nemotron-voice-agent/blob/main/docs/how-to/configure-llm.md
function modelGenerationPayload(model, payload, options = {}) {
  const result = Object.assign({}, payload), kwargs = Object.assign({}, payload.chat_template_kwargs || {});
  const thinking = typeof options.thinking === 'boolean' ? options.thinking : typeof kwargs.thinking === 'boolean' ? kwargs.thinking : typeof kwargs.enable_thinking === 'boolean' ? kwargs.enable_thinking : kwargs.thinking_mode ? kwargs.thinking_mode === 'enabled' : Boolean(options.deep);
  const name = String(model || '').toLowerCase();
  if (/minimax[^/]*\/minimax-m3[.]1(?:[-/]|$)/.test(name)) { delete kwargs.thinking; delete kwargs.enable_thinking; delete kwargs.thinking_mode; delete kwargs.reasoning_effort; result.reasoning_effort = thinking ? 'high' : 'low'; }
  else if (/minimax[^/]*\/minimax-m3(?:[-/]|$)/.test(name)) { delete kwargs.thinking; delete kwargs.enable_thinking; kwargs.thinking_mode = thinking ? 'enabled' : 'disabled'; }
  else if (/^nvidia\/(?:[^/]*-)?nemotron-3(?:[.-]|$)/.test(name)) { delete kwargs.thinking; delete kwargs.thinking_mode; kwargs.enable_thinking = thinking; }
  else if (/glm[-_]?5[.-]3[-_]?flash/.test(name)) { delete kwargs.thinking; delete kwargs.enable_thinking; delete kwargs.thinking_mode; delete kwargs.reasoning_effort; result.reasoning_effort = thinking ? 'high' : 'low'; }
  else if (/glm[-_]?5[.-]2/.test(name)) { delete kwargs.thinking; delete kwargs.thinking_mode; kwargs.enable_thinking = thinking; }
  // An unknown model keeps its own defaults; do not guess its template schema.
  else { delete kwargs.thinking; }
  if (Object.keys(kwargs).length) result.chat_template_kwargs = kwargs; else delete result.chat_template_kwargs;
  return result;
}
const OPEN = /^\s*<(thinking|think|mm:think)(?:\s[^>]*)?>/i, CLOSE = /<\/(?:thinking|think|mm:think)\s*>/i;
const TAGS = ['<thinking', '<think', '<mm:think'], CLOSERS = ['</thinking>', '</think>', '</mm:think>'];
function partialTail(text, tag) { for (let n = Math.min(text.length, tag.length - 1); n > 0; n--) if (tag.slice(0, n).toLowerCase() === text.slice(-n).toLowerCase()) return n; return 0; }
class ThinkingStream {
  constructor() { this.mode = 'undecided'; this.buf = ''; }
  push(chunk) {
    let reasoning = '', content = ''; this.buf += String(chunk || '');
    for (let i = 0; this.buf && i < 12; i++) {
      if (this.mode === 'answer') { content += this.buf; this.buf = ''; break; }
      if (this.mode === 'undecided') {
        const trimmed = this.buf.replace(/^\s+/, ''); if (!trimmed) { this.buf = ''; break; }
        const open = OPEN.exec(trimmed);
        if (open) { this.mode = 'thinking'; this.buf = trimmed.slice(open[0].length); continue; }
        const lower = trimmed.toLowerCase();
        if (TAGS.some((tag) => tag.startsWith(lower) || (lower.startsWith(tag) && !lower.includes('>')))) break;
        this.mode = 'answer'; this.buf = trimmed; continue;
      }
      const close = CLOSE.exec(this.buf);
      if (!close) { const hold = Math.max(...CLOSERS.map((tag) => partialTail(this.buf, tag))); reasoning += this.buf.slice(0, this.buf.length - hold); this.buf = this.buf.slice(this.buf.length - hold); break; }
      reasoning += this.buf.slice(0, close.index); this.buf = this.buf.slice(close.index + close[0].length).replace(/^\s+/, ''); this.mode = 'answer';
    }
    return { reasoning, content };
  }
  finish() { const hidden = this.mode === 'thinking' || (this.mode === 'undecided' && TAGS.some((tag) => tag.startsWith(this.buf.toLowerCase()))); const out = { reasoning: hidden ? this.buf : '', content: hidden ? '' : this.buf }; this.buf = ''; return out; }
}
module.exports = { modelGenerationPayload, ThinkingStream };
