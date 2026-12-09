import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export class BridgeStore {
  constructor(options = {}) {
    this.ramOnly = Boolean(options.ramOnly);
    this.maxEntries = options.maxEntries || 5000;
    this.cacheFile = options.cacheFile || path.join(os.homedir(), '.claude-ru-bridge', 'cache.json');
    this.ruToEn = new Map();
    this.shownRuToOrigEn = new Map();
    this.stats = this._emptyStats();
    if (!this.ramOnly) {
      this._loadFromDisk();
    }
  }

  _emptyStats() {
    return {
      startedAt: new Date().toISOString(),
      requests: 0,
      messagesRequests: 0,
      passthroughRequests: 0,
      translatedUserBlocks: 0,
      translatedAssistantChunks: 0,
      cacheHitsForward: 0,
      cacheHitsReverse: 0,
      fallbacks: 0,
      estInputTokensSaved: 0,
      estOutputTokensSaved: 0,
      upstreamUsage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      translatorUsage: {
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
      },
    };
  }

  resetStats() {
    this.stats = this._emptyStats();
  }

  _loadFromDisk() {
    try {
      if (!fs.existsSync(this.cacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw.ruToEn || {})) {
          if (typeof v === 'string') this.ruToEn.set(k, v);
        }
        for (const [k, v] of Object.entries(raw.shownRuToOrigEn || {})) {
          if (typeof v === 'string') this.shownRuToOrigEn.set(k, v);
        }
      }
    } catch {
      // Ignore corrupt cache file; start fresh cleanly.
    }
  }

  _persistToDisk() {
    if (this.ramOnly) return;
    try {
      const dir = path.dirname(this.cacheFile);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        ruToEn: Object.fromEntries(this.ruToEn),
        shownRuToOrigEn: Object.fromEntries(this.shownRuToOrigEn),
      });
      const tmp = `${this.cacheFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch {
      // Never fail a request because of local disk I/O.
    }
  }

  _trimMap(map) {
    while (map.size > this.maxEntries) {
      const firstKey = map.keys().next().value;
      map.delete(firstKey);
    }
  }

  getForward(ruText) {
    const key = sha256(ruText);
    const val = this.ruToEn.get(key);
    if (val !== undefined) {
      this.stats.cacheHitsForward += 1;
      return val;
    }
    return undefined;
  }

  setForward(ruText, enText) {
    const key = sha256(ruText);
    this.ruToEn.set(key, enText);
    this._trimMap(this.ruToEn);
    this._persistToDisk();
  }

  getReverse(shownRuText) {
    const key = sha256(shownRuText);
    const val = this.shownRuToOrigEn.get(key);
    if (val !== undefined) {
      this.stats.cacheHitsReverse += 1;
      return val;
    }
    return undefined;
  }

  setReverse(shownRuText, origEnText) {
    if (!shownRuText || !origEnText) return;
    const key = sha256(shownRuText);
    this.shownRuToOrigEn.set(key, origEnText);
    this._trimMap(this.shownRuToOrigEn);
    this._persistToDisk();
  }

  recordUpstreamUsage(usage) {
    if (!usage || typeof usage !== 'object') return;
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
      if (typeof usage[k] === 'number' && Number.isFinite(usage[k])) {
        this.stats.upstreamUsage[k] += usage[k];
      }
    }
  }

  recordTranslatorUsage(usage) {
    this.stats.translatorUsage.calls += 1;
    if (!usage || typeof usage !== 'object') return;
    const inTok = usage.input_tokens ?? usage.prompt_tokens ?? 0;
    const outTok = usage.output_tokens ?? usage.completion_tokens ?? 0;
    if (typeof inTok === 'number') this.stats.translatorUsage.input_tokens += inTok;
    if (typeof outTok === 'number') this.stats.translatorUsage.output_tokens += outTok;
  }

  getSnapshot() {
    const u = this.stats.upstreamUsage;
    const totalIn = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
    const cacheHitPct = totalIn > 0 ? Number(((u.cache_read_input_tokens / totalIn) * 100).toFixed(1)) : 0;
    return {
      ...this.stats,
      cacheEntries: {
        forward: this.ruToEn.size,
        reverse: this.shownRuToOrigEn.size,
        ramOnly: this.ramOnly,
      },
      promptCacheHitPct: cacheHitPct,
      estTotalClaudeTokensSaved: this.stats.estInputTokensSaved + this.stats.estOutputTokensSaved,
    };
  }
}
