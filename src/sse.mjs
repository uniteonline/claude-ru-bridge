import { estimateClaudeTokens } from './protect.mjs';

/**
 * Splits a streaming text buffer into safe flushable prose segments while
 * passing fenced code blocks (```...```) through immediately with 0ms delay.
 */
function findProseFlushPoint(buf) {
  // 1. Always flush right up to a double newline (paragraph boundary)
  const paraIdx = buf.indexOf('\n\n');
  if (paraIdx !== -1) return paraIdx + 2;

  // 2. If buffer is long enough (>= 180 chars), flush at a clean sentence end or single newline
  if (buf.length >= 180) {
    const sentMatch = buf.match(/^[\s\S]{80,}?[.!?](?=\s)/);
    if (sentMatch) return sentMatch[0].length + 1;
    const nlIdx = buf.lastIndexOf('\n');
    if (nlIdx >= 60) return nlIdx + 1;
  }
  return -1;
}

function formatSseFrame(eventName, dataObj) {
  const lines = [];
  if (eventName) lines.push(`event: ${eventName}`);
  lines.push(`data: ${typeof dataObj === 'string' ? dataObj : JSON.stringify(dataObj)}`);
  return `${lines.join('\n')}\n\n`;
}

/**
 * Transforms an upstream Anthropic SSE Response stream into a client SSE stream:
 * - Passes thinking, tool_use, input_json_delta, ping, and fenced code blocks through at 0ms latency
 * - Incrementally translates English prose paragraphs/sentences into Russian
 * - Registers the exact concatenated (fullShownRu -> fullOriginalEn) mapping in reverse cache
 *   so turn N+1 preserves 95-99% Anthropic Prompt Caching byte-for-byte.
 */
export async function pipeAnthropicSse({ upstreamBody, res, translator, store, translateOutput, fallbackApiKey }) {
  const decoder = new TextDecoder();
  const blockState = new Map(); // index -> { type, inCodeFence, buf, origEn, shownRu }

  let rawBuf = '';

  const emitTextDelta = (index, text) => {
    if (!text) return;
    res.write(
      formatSseFrame('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text },
      }),
    );
  };

  const flushProse = async (index, state, chunk) => {
    if (!chunk) return;
    if (!translateOutput) {
      state.shownRu += chunk;
      emitTextDelta(index, chunk);
      return;
    }
    const { text: ru, translated } = await translator.translateEnToRu(chunk, fallbackApiKey);
    if (translated && store) {
      store.stats.translatedAssistantChunks += 1;
      const saved = Math.max(0, estimateClaudeTokens(ru) - estimateClaudeTokens(chunk));
      store.stats.estOutputTokensSaved += saved;
    }
    state.shownRu += ru;
    emitTextDelta(index, ru);
  };

  const processTextDelta = async (index, state, deltaText) => {
    state.origEn += deltaText;
    if (!translateOutput) {
      state.shownRu += deltaText;
      emitTextDelta(index, deltaText);
      return;
    }

    state.buf += deltaText;

    while (state.buf.length > 0) {
      if (state.inCodeFence) {
        // Inside fenced code block: stream everything immediately until closing ```
        const closeIdx = state.buf.indexOf('```');
        if (closeIdx === -1) {
          // Hold back up to 2 trailing backticks in case ``` is split across chunks
          const safeLen = state.buf.endsWith('``')
            ? state.buf.length - 2
            : state.buf.endsWith('`')
              ? state.buf.length - 1
              : state.buf.length;
          if (safeLen > 0) {
            const rawCode = state.buf.slice(0, safeLen);
            state.buf = state.buf.slice(safeLen);
            state.shownRu += rawCode;
            emitTextDelta(index, rawCode);
          }
          break;
        }
        // Emit through the end of the closing ``` line
        const afterFence = closeIdx + 3;
        const nlAfter = state.buf.indexOf('\n', afterFence);
        const endIdx = nlAfter !== -1 ? nlAfter + 1 : afterFence;
        const rawCode = state.buf.slice(0, endIdx);
        state.buf = state.buf.slice(endIdx);
        state.inCodeFence = false;
        state.shownRu += rawCode;
        emitTextDelta(index, rawCode);
        continue;
      }

      // Outside fenced code block: look for opening ``` first
      const openIdx = state.buf.indexOf('```');
      if (openIdx !== -1) {
        const before = state.buf.slice(0, openIdx);
        if (before) {
          await flushProse(index, state, before);
        }
        // Check if opening fence header line (e.g. ```ts\n) is complete
        const nlAfter = state.buf.indexOf('\n', openIdx + 3);
        if (nlAfter === -1) {
          // Wait for newline after ```lang before streaming code body
          state.buf = state.buf.slice(openIdx);
          break;
        }
        const fenceOpen = state.buf.slice(openIdx, nlAfter + 1);
        state.buf = state.buf.slice(nlAfter + 1);
        state.inCodeFence = true;
        state.shownRu += fenceOpen;
        emitTextDelta(index, fenceOpen);
        continue;
      }

      // No ``` in buffer — check for clean paragraph or sentence boundary
      // Hold back trailing 1-2 backticks in case ``` starts across chunk boundary
      const holdBack = state.buf.endsWith('``') ? 2 : state.buf.endsWith('`') ? 1 : 0;
      const inspectable = holdBack ? state.buf.slice(0, -holdBack) : state.buf;
      const flushAt = findProseFlushPoint(inspectable);
      if (flushAt === -1) break;
      const piece = state.buf.slice(0, flushAt);
      state.buf = state.buf.slice(flushAt);
      await flushProse(index, state, piece);
    }
  };

  const handleFrame = async (rawFrame) => {
    const trimmed = rawFrame.trim();
    if (!trimmed) return;

    let eventName = '';
    const dataLines = [];
    for (const line of rawFrame.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const dataStr = dataLines.join('\n');
    if (!dataStr) {
      res.write(`${rawFrame}\n\n`);
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      res.write(`${rawFrame}\n\n`);
      return;
    }

    const type = parsed.type || eventName;

    if (type === 'message_start') {
      if (store && parsed.message?.usage) store.recordUpstreamUsage(parsed.message.usage);
      res.write(formatSseFrame(eventName || 'message_start', parsed));
      return;
    }

    if (type === 'message_delta') {
      if (store && parsed.usage) store.recordUpstreamUsage(parsed.usage);
      res.write(formatSseFrame(eventName || 'message_delta', parsed));
      return;
    }

    if (type === 'content_block_start') {
      const idx = parsed.index ?? 0;
      const bType = parsed.content_block?.type || 'text';
      blockState.set(idx, {
        type: bType,
        inCodeFence: false,
        buf: '',
        origEn: '',
        shownRu: '',
      });
      res.write(formatSseFrame(eventName || 'content_block_start', parsed));
      return;
    }

    if (type === 'content_block_delta') {
      const idx = parsed.index ?? 0;
      const state = blockState.get(idx);
      if (state && state.type === 'text' && parsed.delta?.type === 'text_delta' && typeof parsed.delta.text === 'string') {
        await processTextDelta(idx, state, parsed.delta.text);
        return;
      }
      // thinking_delta, signature_delta, input_json_delta (tool_use) -> 0ms raw passthrough
      res.write(formatSseFrame(eventName || 'content_block_delta', parsed));
      return;
    }

    if (type === 'content_block_stop') {
      const idx = parsed.index ?? 0;
      const state = blockState.get(idx);
      if (state && state.type === 'text') {
        if (state.buf.length > 0) {
          const tail = state.buf;
          state.buf = '';
          if (state.inCodeFence) {
            state.shownRu += tail;
            emitTextDelta(idx, tail);
          } else {
            await flushProse(idx, state, tail);
          }
        }
        // Record exact byte-for-byte reverse mapping so turn N+1 restores original English!
        if (store && state.shownRu && state.origEn && state.shownRu !== state.origEn) {
          store.setReverse(state.shownRu, state.origEn);
        }
        blockState.delete(idx);
      }
      res.write(formatSseFrame(eventName || 'content_block_stop', parsed));
      return;
    }

    res.write(formatSseFrame(eventName || type, parsed));
  };

  for await (const chunk of upstreamBody) {
    rawBuf += decoder.decode(chunk, { stream: true });
    let sepIdx;
    while ((sepIdx = rawBuf.search(/\r?\n\r?\n/)) !== -1) {
      const match = rawBuf.slice(sepIdx).match(/^\r?\n\r?\n/);
      const frame = rawBuf.slice(0, sepIdx);
      rawBuf = rawBuf.slice(sepIdx + match[0].length);
      await handleFrame(frame);
    }
  }

  rawBuf += decoder.decode();
  if (rawBuf.trim()) {
    await handleFrame(rawBuf);
  }
  res.end();
}
