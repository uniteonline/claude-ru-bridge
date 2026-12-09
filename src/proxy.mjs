import http from 'node:http';
import { BridgeStore } from './cache.mjs';
import { TranslatorClient } from './translator.mjs';
import { hasCyrillic, estimateClaudeTokens } from './protect.mjs';
import { pipeAnthropicSse } from './sse.mjs';

export const STATIC_ENGLISH_DIRECTIVE =
  'Reply with concise technical explanations in English (keep Russian only inside user-requested strings, filenames, or code comments).';

export const MODELSEED_PRESET = {
  upstream: 'https://api.modelseed.dev',
  translatorUrl: 'https://api.modelseed.dev/v1',
  translatorProtocol: 'openai',
  translatorModel: 'deepseek-v4-1-flash',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function extractRequestApiKey(headers) {
  if (headers['x-api-key']) return String(headers['x-api-key']).trim();
  const auth = headers.authorization ? String(headers.authorization) : '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

function appendStaticDirective(system) {
  if (!system) {
    return [{ type: 'text', text: STATIC_ENGLISH_DIRECTIVE }];
  }
  if (typeof system === 'string') {
    if (system.includes(STATIC_ENGLISH_DIRECTIVE)) return system;
    return [
      { type: 'text', text: system },
      { type: 'text', text: STATIC_ENGLISH_DIRECTIVE },
    ];
  }
  if (Array.isArray(system)) {
    const already = system.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.includes(STATIC_ENGLISH_DIRECTIVE));
    if (already) return system;
    // Append at the END without mutating any existing cache_control blocks!
    return [...system, { type: 'text', text: STATIC_ENGLISH_DIRECTIVE }];
  }
  return system;
}

/**
 * Rewrites Anthropic /v1/messages request body:
 * - Restores previously shown Russian assistant turns back to their exact original English (0.1ms SHA-256 hit)
 * - Translates Russian user text blocks -> English with deterministic SHA-256 caching
 * - Never touches tool_use, tool_result, thinking, image, document, or cache_control attributes
 */
export async function rewriteAnthropicRequest({ payload, mode, translator, store, fallbackApiKey }) {
  if (mode === 'passthrough' || !payload || !Array.isArray(payload.messages)) {
    return payload;
  }

  const translateUserText = async (text) => {
    if (!text || !hasCyrillic(text)) return text;
    const cached = store.getForward(text);
    if (cached !== undefined) return cached;
    const { text: en, translated } = await translator.translateRuToEn(text, fallbackApiKey);
    if (translated) {
      store.setForward(text, en);
      store.stats.translatedUserBlocks += 1;
      const saved = Math.max(0, estimateClaudeTokens(text) - estimateClaudeTokens(en));
      store.stats.estInputTokensSaved += saved;
    }
    return en;
  };

  const restoreAssistantText = (text) => {
    if (!text || !hasCyrillic(text)) return text;
    const origEn = store.getReverse(text);
    return origEn !== undefined ? origEn : text;
  };

  const nextMessages = [];
  for (const msg of payload.messages) {
    if (!msg || typeof msg !== 'object') {
      nextMessages.push(msg);
      continue;
    }

    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        nextMessages.push({ ...msg, content: await translateUserText(msg.content) });
      } else if (Array.isArray(msg.content)) {
        const blocks = [];
        for (const block of msg.content) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            blocks.push({ ...block, text: await translateUserText(block.text) });
          } else {
            // tool_result, image, document, etc. — preserve 100% untouched!
            blocks.push(block);
          }
        }
        nextMessages.push({ ...msg, content: blocks });
      } else {
        nextMessages.push(msg);
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (typeof msg.content === 'string') {
        nextMessages.push({ ...msg, content: restoreAssistantText(msg.content) });
      } else if (Array.isArray(msg.content)) {
        const blocks = msg.content.map((block) => {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            return { ...block, text: restoreAssistantText(block.text) };
          }
          // tool_use, thinking, redacted_thinking — preserve 100% untouched!
          return block;
        });
        nextMessages.push({ ...msg, content: blocks });
      } else {
        nextMessages.push(msg);
      }
      continue;
    }

    nextMessages.push(msg);
  }

  const out = { ...payload, messages: nextMessages };
  if (mode === 'both') {
    out.system = appendStaticDirective(payload.system);
  }
  return out;
}

export function resolveBridgeConfig(opts = {}) {
  const useModelseed = opts.preset === 'modelseed';
  const upstream = String(
    opts.upstream ||
      (useModelseed ? MODELSEED_PRESET.upstream : process.env.UPSTREAM_BASE_URL || 'https://api.anthropic.com'),
  ).replace(/\/+$/, '');

  const translatorUrl = String(
    opts.translatorUrl ||
      (useModelseed ? MODELSEED_PRESET.translatorUrl : process.env.TRANSLATOR_BASE_URL || upstream),
  ).replace(/\/+$/, '');

  const translatorProtocol =
    opts.translatorProtocol ||
    (useModelseed ? MODELSEED_PRESET.translatorProtocol : process.env.TRANSLATOR_PROTOCOL || undefined);

  const translatorModel =
    opts.translatorModel ||
    (useModelseed
      ? MODELSEED_PRESET.translatorModel
      : process.env.TRANSLATOR_MODEL || (translatorProtocol === 'openai' ? 'deepseek-v4-1-flash' : 'claude-3-5-haiku-latest'));

  return {
    host: opts.host || '127.0.0.1',
    port: Number(opts.port ?? 8788),
    preset: useModelseed ? 'modelseed' : 'custom',
    mode: opts.mode || 'both', // 'both' | 'in-only' | 'passthrough'
    upstream,
    translatorUrl,
    translatorProtocol,
    translatorModel,
    translatorKey: opts.translatorKey || process.env.TRANSLATOR_API_KEY || '',
    timeoutMs: Number(opts.timeoutMs || 8000),
    ramOnly: Boolean(opts.ramOnly),
    cacheFile: opts.cacheFile,
  };
}

export function createBridgeServer(rawOpts = {}) {
  const config = resolveBridgeConfig(rawOpts);
  const store = rawOpts.store || new BridgeStore({ ramOnly: config.ramOnly, cacheFile: config.cacheFile });
  const translator =
    rawOpts.translator ||
    new TranslatorClient({
      protocol: config.translatorProtocol,
      baseUrl: config.translatorUrl,
      model: config.translatorModel,
      apiKey: config.translatorKey,
      timeoutMs: config.timeoutMs,
      store,
    });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${config.host}:${config.port}`);

    // Local health & stats endpoints for CLI and Claude Code /ru-stats skill
    if (req.method === 'GET' && reqUrl.pathname === '/_bridge/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          mode: config.mode,
          preset: config.preset,
          upstream: config.upstream,
          translator: {
            protocol: translator.protocol,
            baseUrl: translator.baseUrl,
            model: translator.model,
            timeoutMs: translator.timeoutMs,
          },
          cacheEntries: { forward: store.ruToEn.size, reverse: store.shownRuToOrigEn.size },
        }),
      );
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/_bridge/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          mode: config.mode,
          preset: config.preset,
          upstream: config.upstream,
          translatorModel: translator.model,
          translatorProtocol: translator.protocol,
          ...store.getSnapshot(),
        }),
      );
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/_bridge/reset-stats') {
      store.resetStats();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    store.stats.requests += 1;

    try {
      const rawBody = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      const targetUrl = `${config.upstream}${reqUrl.pathname}${reqUrl.search}`;

      const fwdHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (['host', 'content-length', 'connection', 'accept-encoding'].includes(lower)) continue;
        if (v !== undefined) fwdHeaders[lower] = Array.isArray(v) ? v.join(', ') : String(v);
      }

      // Intercept POST /v1/messages for cache-safe RU <-> EN bridging
      if (req.method === 'POST' && reqUrl.pathname === '/v1/messages' && rawBody) {
        store.stats.messagesRequests += 1;
        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          payload = null;
        }

        if (payload && typeof payload === 'object') {
          const fallbackApiKey = extractRequestApiKey(req.headers);
          const rewritten = await rewriteAnthropicRequest({
            payload,
            mode: config.mode,
            translator,
            store,
            fallbackApiKey,
          });
          const bodyBytes = Buffer.from(JSON.stringify(rewritten), 'utf8');
          fwdHeaders['content-type'] = 'application/json';
          fwdHeaders['content-length'] = String(bodyBytes.length);

          const upRes = await fetch(targetUrl, {
            method: 'POST',
            headers: fwdHeaders,
            body: bodyBytes,
          });

          const outHeaders = {};
          upRes.headers.forEach((val, key) => {
            const l = key.toLowerCase();
            if (['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(l)) return;
            outHeaders[l] = val;
          });
          outHeaders['x-claude-ru-bridge'] = config.mode;

          const ct = (upRes.headers.get('content-type') || '').toLowerCase();
          const translateOutput = config.mode === 'both' && upRes.ok;

          if (ct.includes('text/event-stream') && upRes.body) {
            res.writeHead(upRes.status, outHeaders);
            await pipeAnthropicSse({
              upstreamBody: upRes.body,
              res,
              translator,
              store,
              translateOutput,
              fallbackApiKey,
            });
            return;
          }

          // Non-streaming JSON response
          const respBuf = Buffer.from(await upRes.arrayBuffer());
          if (upRes.ok && ct.includes('application/json')) {
            try {
              const data = JSON.parse(respBuf.toString('utf8'));
              if (data.usage) store.recordUpstreamUsage(data.usage);
              if (translateOutput && Array.isArray(data.content)) {
                const nextContent = [];
                for (const block of data.content) {
                  if (block && block.type === 'text' && typeof block.text === 'string') {
                    const { text: ru, translated } = await translator.translateEnToRu(block.text, fallbackApiKey);
                    if (translated) {
                      store.stats.translatedAssistantChunks += 1;
                      const saved = Math.max(0, estimateClaudeTokens(ru) - estimateClaudeTokens(block.text));
                      store.stats.estOutputTokensSaved += saved;
                      store.setReverse(ru, block.text);
                    }
                    nextContent.push({ ...block, text: ru });
                  } else {
                    nextContent.push(block);
                  }
                }
                data.content = nextContent;
              }
              const finalBytes = Buffer.from(JSON.stringify(data), 'utf8');
              outHeaders['content-length'] = String(finalBytes.length);
              res.writeHead(upRes.status, outHeaders);
              res.end(finalBytes);
              return;
            } catch {
              // Fall through to raw bytes
            }
          }

          outHeaders['content-length'] = String(respBuf.length);
          res.writeHead(upRes.status, outHeaders);
          res.end(respBuf);
          return;
        }
      }

      // All other endpoints (/v1/messages/count_tokens, /v1/models, etc.) -> transparent passthrough
      store.stats.passthroughRequests += 1;
      const upRes = await fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: rawBody,
      });
      const outHeaders = {};
      upRes.headers.forEach((val, key) => {
        const l = key.toLowerCase();
        if (['content-encoding', 'transfer-encoding', 'connection'].includes(l)) return;
        outHeaders[l] = val;
      });
      res.writeHead(upRes.status, outHeaders);
      const buf = Buffer.from(await upRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'bridge_upstream_error',
            message: err instanceof Error ? err.message : String(err),
          },
        }),
      );
    }
  });

  return { server, config, store, translator };
}
