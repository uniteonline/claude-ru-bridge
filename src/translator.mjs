import { protectSegments, restoreSegments, hasCyrillic } from './protect.mjs';

const RU_TO_EN_SYSTEM = [
  'You are a deterministic technical translator for a software engineering AI assistant.',
  'Translate the user message from Russian into concise, unambiguous technical English.',
  'STRICT RULES:',
  '1. NEVER modify, drop, split, or renumber any @@KEEP_N@@ placeholder token.',
  '2. Keep code identifiers, variable names, JSON keys, SQL/CLI terms, and quoted Russian UI literals (e.g. error messages in quotes) verbatim.',
  '3. If the user explicitly asks to write documentation, comments, or UI copy in Russian, preserve that requirement in English (e.g. "Write the README in Russian").',
  '4. Output ONLY the translated text with no preamble, notes, or quotes.',
].join('\n');

const EN_TO_RU_SYSTEM = [
  'You are a technical translator for a software developer using Claude Code.',
  'Translate the assistant explanation from English into clear, natural technical Russian.',
  'STRICT RULES:',
  '1. NEVER modify, drop, split, or renumber any @@KEEP_N@@ placeholder token.',
  '2. Preserve all Markdown headings, bullet lists, bold/italic markers, file names, symbol names, and technical terms.',
  '3. Keep concise engineering tone; do not add commentary or extra explanations.',
  '4. Output ONLY the translated Russian text.',
].join('\n');

export function inferTranslatorProtocol(model, baseUrl, explicitProtocol) {
  if (explicitProtocol === 'anthropic' || explicitProtocol === 'openai') {
    return explicitProtocol;
  }
  const u = String(baseUrl || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (u.includes('api.anthropic.com') || (m.startsWith('claude-') && !u.endsWith('/v1'))) {
    return 'anthropic';
  }
  return 'openai';
}

export class TranslatorClient {
  constructor(config = {}) {
    this.protocol = inferTranslatorProtocol(config.model, config.baseUrl, config.protocol);
    this.baseUrl = String(config.baseUrl || (this.protocol === 'anthropic' ? 'https://api.anthropic.com' : 'http://127.0.0.1:11434/v1')).replace(/\/+$/, '');
    this.model = config.model || (this.protocol === 'anthropic' ? 'claude-3-5-haiku-latest' : 'deepseek-v4-1-flash');
    this.apiKey = config.apiKey || '';
    this.timeoutMs = Number(config.timeoutMs || 8000);
    this.store = config.store || null;
  }

  /**
   * Low-level raw translation call. Supports both Anthropic /v1/messages
   * and OpenAI-compatible /v1/chat/completions (DeepSeek, GPT, Ollama, vLLM).
   */
  async _callModel(systemPrompt, userText, fallbackApiKey = '') {
    const key = this.apiKey || fallbackApiKey || '';
    const signal = AbortSignal.timeout(this.timeoutMs);

    if (this.protocol === 'anthropic') {
      const endpoint = this.baseUrl.endsWith('/v1')
        ? `${this.baseUrl}/messages`
        : `${this.baseUrl}/v1/messages`;
      const headers = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      };
      if (key) headers['x-api-key'] = key;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: this.model,
          max_tokens: Math.min(4096, Math.max(512, Math.ceil(userText.length * 1.6))),
          temperature: 0,
          system: systemPrompt,
          messages: [{ role: 'user', content: userText }],
        }),
      });
      if (!res.ok) {
        throw new Error(`Anthropic translator HTTP ${res.status}`);
      }
      const data = await res.json();
      if (this.store) this.store.recordTranslatorUsage(data.usage);
      const text = (data.content || [])
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
      return text;
    }

    // OpenAI-compatible protocol (/v1/chat/completions)
    const endpoint = this.baseUrl.endsWith('/chat/completions')
      ? this.baseUrl
      : this.baseUrl.endsWith('/v1')
        ? `${this.baseUrl}/chat/completions`
        : `${this.baseUrl}/v1/chat/completions`;
    const headers = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userText },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible translator HTTP ${res.status}`);
    }
    const data = await res.json();
    if (this.store) this.store.recordTranslatorUsage(data.usage);
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
    }
    return '';
  }

  /**
   * Translates RU -> EN with code/path protection and strict Fail-Open behavior.
   * Returns `{ text, translated, fallback }`.
   */
  async translateRuToEn(text, fallbackApiKey = '') {
    if (!text || !hasCyrillic(text)) {
      return { text, translated: false, fallback: false };
    }
    const { protectedText, slots, hasTranslatableCyrillic } = protectSegments(text);
    if (!hasTranslatableCyrillic) {
      // Only Cyrillic inside protected code/[[escape]] segments — restore (unwrapping [[...]]) without API call.
      const restored = restoreSegments(protectedText, slots);
      return { text: restored.ok ? restored.text : text, translated: false, fallback: false };
    }
    try {
      const raw = await this._callModel(RU_TO_EN_SYSTEM, protectedText, fallbackApiKey);
      if (!raw || !raw.trim()) throw new Error('Empty translation');
      const restored = restoreSegments(raw, slots);
      if (!restored.ok) throw new Error(`Placeholder @@KEEP_${restored.missingIndex}@@ dropped`);
      return { text: restored.text, translated: true, fallback: false };
    } catch {
      if (this.store) this.store.stats.fallbacks += 1;
      return { text, translated: false, fallback: true };
    }
  }

  /**
   * Translates EN -> RU with code/path protection and strict Fail-Open behavior.
   * Skips chunks that have no Latin letters (whitespace, numbers, punctuation, or already Russian).
   */
  async translateEnToRu(text, fallbackApiKey = '') {
    if (!text || !/[A-Za-z]/.test(text)) {
      return { text, translated: false, fallback: false };
    }
    const { protectedText, slots } = protectSegments(text);
    const proseOnly = protectedText.replace(/@@KEEP_\d+@@/g, '');
    if (!/[A-Za-z]{2,}/.test(proseOnly)) {
      return { text, translated: false, fallback: false };
    }
    // Preserve leading/trailing whitespace around streaming segments so paragraphs concatenate cleanly.
    const leadWs = (protectedText.match(/^\s*/) || [''])[0];
    const trailWs = (protectedText.match(/\s*$/) || [''])[0];
    const core = protectedText.slice(leadWs.length, protectedText.length - trailWs.length);
    if (!core) return { text, translated: false, fallback: false };

    try {
      const raw = await this._callModel(EN_TO_RU_SYSTEM, core, fallbackApiKey);
      if (!raw || !raw.trim()) throw new Error('Empty translation');
      const recombined = `${leadWs}${raw.trim()}${trailWs}`;
      const restored = restoreSegments(recombined, slots);
      if (!restored.ok) throw new Error(`Placeholder @@KEEP_${restored.missingIndex}@@ dropped`);
      return { text: restored.text, translated: true, fallback: false };
    } catch {
      if (this.store) this.store.stats.fallbacks += 1;
      return { text, translated: false, fallback: true };
    }
  }
}
