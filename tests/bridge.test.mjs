import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { protectSegments, restoreSegments, hasCyrillic, estimateClaudeTokens } from '../src/protect.mjs';
import { createBridgeServer, resolveBridgeConfig, STATIC_ENGLISH_DIRECTIVE } from '../src/proxy.mjs';
import { TranslatorClient } from '../src/translator.mjs';
import { translateMarkdownFile } from '../bin/cli.mjs';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ server: srv, url: `http://127.0.0.1:${port}` });
    });
  });
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
  });
}

test('protectSegments preserves code fences, inline code, URLs, paths, flags, and [[escape]]', () => {
  const input = 'Почини баг в ./src/auth.ts с флагом --strict и текстом [[Неверный пароль]] и `const x = 1`:\n```ts\nconst msg = "Ошибка";\n```\nСм. https://example.com/docs';
  const { protectedText, slots, hasTranslatableCyrillic } = protectSegments(input);

  assert.equal(hasTranslatableCyrillic, true);
  assert.ok(!protectedText.includes('const msg = "Ошибка"'));
  assert.ok(!protectedText.includes('Неверный пароль'));
  assert.ok(!protectedText.includes('./src/auth.ts'));
  assert.ok(!protectedText.includes('https://example.com/docs'));
  assert.equal(slots.length, 6);

  const restored = restoreSegments(protectedText.replace('Почини баг в', 'Fix bug in'), slots);
  assert.equal(restored.ok, true);
  assert.ok(restored.text.includes('Fix bug in ./src/auth.ts'));
  assert.ok(restored.text.includes('Неверный пароль'));
  assert.ok(!restored.text.includes('[[Неверный пароль]]'));
  assert.ok(restored.text.includes('const msg = "Ошибка";'));
  assert.ok(restored.text.includes('https://example.com/docs'));

  // Pure English / pure code inside fences should bypass translation
  const onlyCode = protectSegments('```js\n// комментарий\nconsole.log(1);\n```');
  assert.equal(onlyCode.hasTranslatableCyrillic, false);
  assert.equal(hasCyrillic('Fix bug in auth.ts'), false);
  assert.ok(estimateClaudeTokens('Привет мир, проверь авторизацию') > estimateClaudeTokens('Hello world, check auth'));
});

test('resolveBridgeConfig keeps Modelseed preset OFF by default and activates only with --preset modelseed', () => {
  const def = resolveBridgeConfig({});
  assert.equal(def.preset, 'custom');
  assert.equal(def.upstream, 'https://api.anthropic.com');

  const ms = resolveBridgeConfig({ preset: 'modelseed' });
  assert.equal(ms.preset, 'modelseed');
  assert.equal(ms.upstream, 'https://api.modelseed.dev');
  assert.equal(ms.translatorUrl, 'https://api.modelseed.dev/v1');
  assert.equal(ms.translatorProtocol, 'openai');
  assert.equal(ms.translatorModel, 'deepseek-v4-1-flash');
});

test('Non-streaming /v1/messages: RU->EN + EN->RU + Turn 2 bidirectional cache hits preserve byte-identical Prompt Cache', async () => {
  const upstreamSeen = [];
  let translatorCalls = 0;

  const mockTranslator = await startMockServer(async (req, res) => {
    const body = await readJson(req);
    translatorCalls += 1;
    const sys = body.messages[0].content;
    const user = body.messages[1].content;
    const isRuToEn = sys.includes('from Russian');
    const out = isRuToEn
      ? user.replace('Исправь утечку памяти в', 'Fix memory leak in')
      : user.replace('I fixed the leak in', 'Я исправил утечку в');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: out } }],
      usage: { prompt_tokens: 40, completion_tokens: 20 },
    }));
  });

  const mockUpstream = await startMockServer(async (req, res) => {
    const body = await readJson(req);
    upstreamSeen.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'text', text: 'I fixed the leak in `src/worker.ts`.' },
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/worker.ts' } },
      ],
      usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: upstreamSeen.length > 1 ? 100 : 0 },
    }));
  });

  const { server: bridge } = createBridgeServer({
    port: 0,
    ramOnly: true,
    upstream: mockUpstream.url,
    translatorUrl: `${mockTranslator.url}/v1`,
    translatorProtocol: 'openai',
    translatorModel: 'deepseek-v4-1-flash',
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;

  try {
    // Turn 1
    const r1 = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
      body: JSON.stringify({
        model: 'claude-opus-5-5-kiro',
        system: [{ type: 'text', text: 'Base system', cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Исправь утечку памяти в `src/worker.ts`', cache_control: { type: 'ephemeral' } },
              { type: 'tool_result', tool_use_id: 'tu_0', content: 'Лог ошибки без перевода' },
            ],
          },
        ],
      }),
    });
    const d1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(upstreamSeen[0].messages[0].content[0].text, 'Fix memory leak in `src/worker.ts`');
    assert.deepEqual(upstreamSeen[0].messages[0].content[0].cache_control, { type: 'ephemeral' });
    assert.equal(upstreamSeen[0].messages[0].content[1].content, 'Лог ошибки без перевода');
    assert.equal(upstreamSeen[0].system[0].cache_control.type, 'ephemeral');
    assert.equal(upstreamSeen[0].system[1].text, STATIC_ENGLISH_DIRECTIVE);
    assert.equal(d1.content[0].text, 'Я исправил утечку в `src/worker.ts`.');
    assert.equal(d1.content[1].type, 'tool_use');
    assert.equal(translatorCalls, 2); // 1 RU->EN + 1 EN->RU

    // Turn 2: Claude Code resends Turn 1 Russian user msg + Turn 1 Russian assistant msg + new English user msg
    const r2 = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
      body: JSON.stringify({
        model: 'claude-opus-5-5-kiro',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Исправь утечку памяти в `src/worker.ts`' }] },
          { role: 'assistant', content: [{ type: 'text', text: d1.content[0].text }] },
          { role: 'user', content: 'Run tests now' },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    // Byte-identical restored English history!
    assert.equal(upstreamSeen[1].messages[0].content[0].text, 'Fix memory leak in `src/worker.ts`');
    assert.equal(upstreamSeen[1].messages[1].content[0].text, 'I fixed the leak in `src/worker.ts`.');
    // Only the new output reply needed translation (NOT the 2 cached history messages!)
    assert.equal(translatorCalls, 3);

    const stats = await (await fetch(`${bridgeUrl}/_bridge/stats`)).json();
    assert.equal(stats.cacheHitsForward, 1);
    assert.equal(stats.cacheHitsReverse, 1);
    assert.equal(stats.fallbacks, 0);
  } finally {
    bridge.close();
    mockUpstream.server.close();
    mockTranslator.server.close();
  }
});

test('Streaming SSE: thinking, tool_use, and fenced code pass through untouched while prose translates EN->RU and caches reverse', async () => {
  const upstreamSeen = [];

  const mockTranslator = await startMockServer(async (req, res) => {
    const body = await readJson(req);
    const user = body.messages[1].content;
    const out = user
      .replace('Here is the fix:', 'Вот исправление:')
      .replace('Done and verified.', 'Готово и проверено.');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: out } }] }));
  });

  const mockUpstream = await startMockServer(async (req, res) => {
    upstreamSeen.push(await readJson(req));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      ['message_start', { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 50, cache_read_input_tokens: 450 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Internal English thought' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Here is the fix:\n\n' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '```js\nconst ok = "do not translate";\n```\n' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done and verified.' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"npm test"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 2 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } }],
      ['message_stop', { type: 'message_stop' }],
    ];
    for (const [ev, obj] of events) {
      res.write(`event: ${ev}\ndata: ${JSON.stringify(obj)}\n\n`);
    }
    res.end();
  });

  const { server: bridge, store } = createBridgeServer({
    port: 0,
    ramOnly: true,
    upstream: mockUpstream.url,
    translatorUrl: `${mockTranslator.url}/v1`,
    translatorProtocol: 'openai',
    translatorModel: 'deepseek-v4-1-flash',
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;

  try {
    const res = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5-kiro', stream: true, messages: [{ role: 'user', content: 'Fix bug' }] }),
    });
    const sseText = await res.text();
    assert.ok(sseText.includes('"thinking":"Internal English thought"'));
    assert.ok(sseText.includes('Вот исправление:'));
    assert.ok(sseText.includes('const ok = \\"do not translate\\";'));
    assert.ok(sseText.includes('Готово и проверено.'));
    assert.ok(sseText.includes('{\\"command\\":\\"npm test\\"}'));

    // Reconstruct exact shown assistant text and confirm reverse cache restores original English byte-for-byte!
    const textDeltas = [];
    for (const line of sseText.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const obj = JSON.parse(line.slice(5).trim());
      if (obj.type === 'content_block_delta' && obj.delta?.type === 'text_delta') {
        textDeltas.push(obj.delta.text);
      }
    }
    const fullShownRu = textDeltas.join('');
    const restoredEn = store.getReverse(fullShownRu);
    assert.equal(restoredEn, 'Here is the fix:\n\n```js\nconst ok = "do not translate";\n```\nDone and verified.');
    assert.equal(store.getSnapshot().promptCacheHitPct, 90);
  } finally {
    bridge.close();
    mockUpstream.server.close();
    mockTranslator.server.close();
  }
});

test('Fail-Open: broken translator HTTP 500 never breaks /v1/messages and increments fallbacks', async () => {
  const mockBrokenTranslator = await startMockServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'translator down' }));
  });
  const mockUpstream = await startMockServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: `Echo: ${body.messages[0].content}` }],
    }));
  });

  const { server: bridge } = createBridgeServer({
    port: 0,
    ramOnly: true,
    upstream: mockUpstream.url,
    translatorUrl: `${mockBrokenTranslator.url}/v1`,
    translatorProtocol: 'openai',
    timeoutMs: 2000,
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;

  try {
    const res = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet', messages: [{ role: 'user', content: 'Проверь сборку' }] }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.content[0].text, 'Echo: Проверь сборку');
    const stats = await (await fetch(`${bridgeUrl}/_bridge/stats`)).json();
    assert.ok(stats.fallbacks >= 1);
  } finally {
    bridge.close();
    mockUpstream.server.close();
    mockBrokenTranslator.server.close();
  }
});

test('Anthropic translator protocol & translate-md helper preserve code fences and write .ru.bak', async () => {
  const mockAnthropicTranslator = await startMockServer(async (req, res) => {
    assert.equal(req.url, '/v1/messages');
    const body = await readJson(req);
    const translated = body.messages[0].content.replace('Правила проекта', 'Project rules');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      content: [{ type: 'text', text: translated }],
      usage: { input_tokens: 30, output_tokens: 15 },
    }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ru-bridge-'));
  const mdPath = path.join(tmpDir, 'CLAUDE.md');
  fs.writeFileSync(mdPath, '# Правила проекта\n\n```bash\n# не трогать\nnpm test\n```\n', 'utf8');

  try {
    const translator = new TranslatorClient({
      protocol: 'anthropic',
      baseUrl: mockAnthropicTranslator.url,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'sk-ant-test',
    });
    const result = await translateMarkdownFile(mdPath, translator);
    assert.equal(result.changed, true);
    assert.ok(fs.existsSync(`${mdPath}.ru.bak`));
    const updated = fs.readFileSync(mdPath, 'utf8');
    assert.ok(updated.includes('# Project rules'));
    assert.ok(updated.includes('# не трогать\nnpm test'));
  } finally {
    mockAnthropicTranslator.server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('in-only mode translates input without translating output, and /v1/messages/count_tokens passes through', async () => {
  let translatorCalls = 0;
  const mockTranslator = await startMockServer(async (req, res) => {
    translatorCalls += 1;
    const body = await readJson(req);
    const out = body.messages[1].content.replace('Объясни ошибку', 'Explain the error');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: out } }] }));
  });
  const mockUpstream = await startMockServer(async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 77 }));
      return;
    }
    assert.equal(body.system, undefined);
    assert.equal(body.messages[0].content, 'Explain the error');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'English reply kept untouched.' }],
    }));
  });

  const { server: bridge } = createBridgeServer({
    port: 0,
    ramOnly: true,
    mode: 'in-only',
    upstream: mockUpstream.url,
    translatorUrl: `${mockTranslator.url}/v1`,
    translatorProtocol: 'openai',
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;

  try {
    const cRes = await fetch(`${bridgeUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.deepEqual(await cRes.json(), { input_tokens: 77 });

    const mRes = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet', messages: [{ role: 'user', content: 'Объясни ошибку' }] }),
    });
    const data = await mRes.json();
    assert.equal(data.content[0].text, 'English reply kept untouched.');
    assert.equal(translatorCalls, 1);
  } finally {
    bridge.close();
    mockUpstream.server.close();
    mockTranslator.server.close();
  }
});
