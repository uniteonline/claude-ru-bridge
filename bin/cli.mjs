#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeServer, resolveBridgeConfig } from '../src/proxy.mjs';
import { TranslatorClient } from '../src/translator.mjs';
import { estimateClaudeTokens, hasCyrillic } from '../src/protect.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`claude-ru-bridge v1.0.0 (MIT) — Cache-safe RU <-> EN proxy & Claude Code plugin

Usage:
  claude-ru-bridge start [options]       Start local Anthropic /v1/messages translation proxy
  claude-ru-bridge stats [--port 8788]   Print live session token savings from running bridge
  claude-ru-bridge translate-md <file>   Translate Russian CLAUDE.md / AGENTS.md to English (creates .ru.bak)
  claude-ru-bridge plugin-path           Print local path to .claude-plugin for "claude --plugin-dir"

Options for "start" and "translate-md":
  --port <n>                      Local listen port (default: 8788)
  --host <ip>                     Local bind address (default: 127.0.0.1)
  --upstream <url>                Upstream Anthropic base URL (default: https://api.anthropic.com)
  --mode <both|in-only|passthrough>
                                  Translation direction (default: both)
  --translator-protocol <anthropic|openai>
                                  Translator wire protocol (auto-inferred if omitted)
  --translator-url <url>          Translator base URL (defaults to --upstream)
  --translator-model <id>         Translator model (e.g. claude-3-5-haiku-latest, claude-sonnet-4-20250514,
                                  deepseek-v4-1-flash, gpt-6.2-sol, qwen2.5:7b)
  --translator-key <key>          Separate API key for translator (falls back to incoming request key)
  --timeout-ms <ms>               Fail-open timeout per translation call (default: 8000)
  --ram-only                      Keep SHA-256 translation cache in RAM only (no disk file)
  --preset modelseed              Optional preset (OFF by default): routes upstream + deepseek-v4-1-flash
                                  translator through https://api.modelseed.dev with a single API key
  --dry-run                       Print resolved configuration & Claude Code env exports, then exit
  -h, --help                      Show this help

Examples:
  # 1) Official Anthropic + Claude Haiku / Sonnet translator
  claude-ru-bridge start --translator-model claude-3-5-haiku-latest

  # 2) Official Anthropic + 100% free local Ollama translator
  claude-ru-bridge start --translator-protocol openai --translator-url http://127.0.0.1:11434/v1 --translator-model qwen2.5:7b

  # 3) Optional Modelseed preset (1 key: Opus 5.5 main + DeepSeek V4.1 Flash translator)
  claude-ru-bridge start --preset modelseed
`);
}

export function parseArgs(argv) {
  const args = argv.slice(2);
  let command = 'start';
  let idx = 0;
  if (args[0] && !args[0].startsWith('-')) {
    command = args[0];
    idx = 1;
  }
  const opts = { positional: [] };
  for (let i = idx; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--ram-only') opts.ramOnly = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--port') opts.port = Number(args[++i]);
    else if (a === '--host') opts.host = args[++i];
    else if (a === '--upstream') opts.upstream = args[++i];
    else if (a === '--mode') opts.mode = args[++i];
    else if (a === '--translator-protocol') opts.translatorProtocol = args[++i];
    else if (a === '--translator-url') opts.translatorUrl = args[++i];
    else if (a === '--translator-model') opts.translatorModel = args[++i];
    else if (a === '--translator-key') opts.translatorKey = args[++i];
    else if (a === '--timeout-ms') opts.timeoutMs = Number(args[++i]);
    else if (a === '--preset') opts.preset = args[++i];
    else if (a === '--cache-file') opts.cacheFile = args[++i];
    else if (!a.startsWith('-')) opts.positional.push(a);
  }
  return { command, opts };
}

export async function translateMarkdownFile(filePath, translator, fallbackApiKey = '') {
  const absPath = path.resolve(filePath);
  const original = fs.readFileSync(absPath, 'utf8');
  if (!hasCyrillic(original)) {
    return { changed: false, absPath, beforeTokens: estimateClaudeTokens(original), afterTokens: estimateClaudeTokens(original) };
  }

  // Split by fenced code blocks so code is never touched and large files translate cleanly section by section
  const parts = original.split(/(```[\s\S]*?```)/g);
  const translatedParts = [];
  let hadFallback = false;

  for (const part of parts) {
    if (!part || part.startsWith('```') || !hasCyrillic(part)) {
      translatedParts.push(part);
      continue;
    }
    const res = await translator.translateRuToEn(part, fallbackApiKey);
    if (res.fallback) hadFallback = true;
    translatedParts.push(res.text);
  }

  const next = translatedParts.join('');
  if (hadFallback && next === original) {
    return { changed: false, fallback: true, absPath, beforeTokens: estimateClaudeTokens(original), afterTokens: estimateClaudeTokens(original) };
  }

  const backupPath = `${absPath}.ru.bak`;
  if (!fs.existsSync(backupPath)) {
    fs.writeFileSync(backupPath, original, 'utf8');
  }
  fs.writeFileSync(absPath, next, 'utf8');

  return {
    changed: true,
    fallback: hadFallback,
    absPath,
    backupPath,
    beforeTokens: estimateClaudeTokens(original),
    afterTokens: estimateClaudeTokens(next),
  };
}

async function main() {
  const { command, opts } = parseArgs(process.argv);
  if (opts.help || command === 'help') {
    printHelp();
    process.exit(0);
  }

  if (command === 'plugin-path') {
    console.log(REPO_ROOT);
    process.exit(0);
  }

  if (command === 'stats') {
    const host = opts.host || '127.0.0.1';
    const port = opts.port || 8788;
    try {
      const res = await fetch(`http://${host}:${port}/_bridge/stats`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const s = await res.json();
      console.log('\n=== claude-ru-bridge live stats ===');
      console.log(`Mode:                ${s.mode} (preset: ${s.preset})`);
      console.log(`Upstream:            ${s.upstream}`);
      console.log(`Translator:          ${s.translatorModel} (${s.translatorProtocol})`);
      console.log(`Messages proxied:    ${s.messagesRequests} (passthrough: ${s.passthroughRequests})`);
      console.log(`Forward cache hits:  ${s.cacheHitsForward} (stored: ${s.cacheEntries.forward})`);
      console.log(`Reverse cache hits:  ${s.cacheHitsReverse} (stored: ${s.cacheEntries.reverse})`);
      console.log(`Prompt Cache hit %:  ${s.promptCacheHitPct}% (cache_read=${s.upstreamUsage.cache_read_input_tokens})`);
      console.log(`Est. Claude saved:   ~${s.estTotalClaudeTokensSaved} tokens (in=${s.estInputTokensSaved}, out=${s.estOutputTokensSaved})`);
      console.log(`Translator usage:    ${s.translatorUsage.calls} calls (in=${s.translatorUsage.input_tokens}, out=${s.translatorUsage.output_tokens})`);
      console.log(`Fail-open fallbacks: ${s.fallbacks}\n`);
    } catch (err) {
      console.error(`Could not connect to claude-ru-bridge at http://${host}:${port}/_bridge/stats (${err.message})`);
      process.exit(1);
    }
    return;
  }

  if (command === 'translate-md') {
    const target = opts.positional[0] || 'CLAUDE.md';
    if (!fs.existsSync(target)) {
      console.error(`File not found: ${target}`);
      process.exit(1);
    }
    const cfg = resolveBridgeConfig(opts);
    const key = cfg.translatorKey || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || process.env.MODELSEED_API_KEY || '';
    const translator = new TranslatorClient({
      protocol: cfg.translatorProtocol,
      baseUrl: cfg.translatorUrl,
      model: cfg.translatorModel,
      apiKey: key,
      timeoutMs: Math.max(cfg.timeoutMs, 20000),
    });
    const r = await translateMarkdownFile(target, translator, key);
    if (!r.changed) {
      console.log(r.fallback ? 'Translation failed (fail-open): file left untouched.' : 'No Cyrillic found — file left untouched.');
      return;
    }
    const saved = Math.max(0, r.beforeTokens - r.afterTokens);
    const pct = r.beforeTokens > 0 ? ((saved / r.beforeTokens) * 100).toFixed(1) : '0.0';
    console.log(`Translated: ${r.absPath}`);
    console.log(`Backup:     ${r.backupPath}`);
    console.log(`Est. Claude tokens: ${r.beforeTokens} -> ${r.afterTokens} (-${saved} tokens / -${pct}%)`);
    return;
  }

  if (command === 'start') {
    const cfg = resolveBridgeConfig(opts);
    if (opts.dryRun) {
      console.log(JSON.stringify({
        dryRun: true,
        listen: `http://${cfg.host}:${cfg.port}`,
        preset: cfg.preset,
        mode: cfg.mode,
        upstream: cfg.upstream,
        translatorProtocol: cfg.translatorProtocol || 'auto',
        translatorUrl: cfg.translatorUrl,
        translatorModel: cfg.translatorModel,
        timeoutMs: cfg.timeoutMs,
        ramOnly: cfg.ramOnly,
        claudeCodeEnv: {
          ANTHROPIC_BASE_URL: `http://${cfg.host}:${cfg.port}`,
        },
        pluginDir: REPO_ROOT,
      }, null, 2));
      return;
    }

    const { server, config, translator } = createBridgeServer(opts);
    server.listen(config.port, config.host, () => {
      console.log(`\nclaude-ru-bridge v1.0.0 listening on http://${config.host}:${config.port}`);
      console.log(`  Mode:       ${config.mode} (preset: ${config.preset})`);
      console.log(`  Upstream:   ${config.upstream}`);
      console.log(`  Translator: ${translator.model} via ${translator.protocol} (${translator.baseUrl})`);
      console.log(`  Cache:      ${config.ramOnly ? 'RAM-only' : config.cacheFile || '~/.claude-ru-bridge/cache.json'}`);
      console.log(`\nConnect Claude Code:`);
      console.log(`  export ANTHROPIC_BASE_URL="http://${config.host}:${config.port}"`);
      console.log(`  claude --plugin-dir "${REPO_ROOT}"\n`);
    });
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
