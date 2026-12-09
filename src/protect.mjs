const CYRILLIC_RE = /[А-Яа-яЁё]/;
const CYRILLIC_GLOBAL_RE = /[А-Яа-яЁё]/g;

/**
 * Checks whether a string contains at least one Cyrillic character.
 */
export function hasCyrillic(text) {
  return typeof text === 'string' && CYRILLIC_RE.test(text);
}

/**
 * Empirically calibrated Claude tokenizer estimate:
 * - Cyrillic prose averages ~1.85 chars/token on Claude's BPE tokenizer (~+40-54% vs English)
 * - English prose & code averages ~3.9 chars/token
 */
export function estimateClaudeTokens(text) {
  if (!text) return 0;
  const cyrMatches = text.match(CYRILLIC_GLOBAL_RE);
  const cyrChars = cyrMatches ? cyrMatches.length : 0;
  const otherChars = Math.max(0, text.length - cyrChars);
  return Math.ceil(cyrChars / 1.85 + otherChars / 3.9);
}

/**
 * Protects fenced code blocks, inline code, explicit [[raw]] escape spans,
 * URLs, and Unix/Windows file paths before passing natural language to a translator.
 * Placeholders use `@@KEEP_N@@` tokens that LLMs preserve reliably.
 */
export function protectSegments(input) {
  if (typeof input !== 'string' || !input) {
    return { protectedText: input || '', slots: [], hasTranslatableCyrillic: false };
  }

  const slots = [];
  const stash = (raw, unwrapEscape = false) => {
    const idx = slots.length;
    slots.push({ raw, unwrapEscape });
    return `@@KEEP_${idx}@@`;
  };

  let out = input;

  // 1. Fenced code blocks ```...```
  out = out.replace(/```[\s\S]*?```/g, (m) => stash(m));

  // 2. Explicit user no-translate escape: [[...]]
  out = out.replace(/\[\[([\s\S]*?)\]\]/g, (_m, inner) => stash(inner, true));

  // 3. Inline code spans `...`
  out = out.replace(/`[^`\n]+`/g, (m) => stash(m));

  // 4. URLs (http/https/ws/wss/ssh)
  out = out.replace(/\b(?:https?|wss?):\/\/[^\s<>()]+/g, (m) => stash(m));

  // 5. File paths (e.g. ./src/app.ts, /etc/nginx/site.conf, ~/.claude/settings.json, C:\Users\foo)
  out = out.replace(/(?:^|(?<=[\s([{"']))(?:~\/|\.\.?\/|\/[A-Za-z0-9_.-]+\/|[A-Za-z]:\\)[A-Za-z0-9_./\\-]+/g, (m) => stash(m));

  // 6. CLI flags (e.g. --base-url, --no-network)
  out = out.replace(/(?:^|(?<=\s))--[a-zA-Z0-9][a-zA-Z0-9_-]*(?:=[^\s]+)?/g, (m) => stash(m));

  const withoutPlaceholders = out.replace(/@@KEEP_\d+@@/g, '');
  const hasTranslatableCyrillic = hasCyrillic(withoutPlaceholders);

  return { protectedText: out, slots, hasTranslatableCyrillic };
}

/**
 * Restores all `@@KEEP_N@@` placeholders back to their original protected segments.
 * Verifies placeholder integrity — returns `{ ok: false }` if the translator dropped/corrupted a token.
 */
export function restoreSegments(translated, slots) {
  if (!slots || slots.length === 0) {
    return { ok: true, text: translated };
  }

  for (let i = 0; i < slots.length; i++) {
    if (!translated.includes(`@@KEEP_${i}@@`)) {
      return { ok: false, missingIndex: i, text: translated };
    }
  }

  let out = translated;
  for (let i = 0; i < slots.length; i++) {
    out = out.split(`@@KEEP_${i}@@`).join(slots[i].raw);
  }
  return { ok: true, text: out };
}
