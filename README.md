# claude-ru-bridge — Claude Code Russian Plugin & Cache-Safe RU ↔ EN Token Saver Proxy

**Плагин-переводчик и локальный прокси для Claude Code на русском языке (MIT, 0 зависимостей, Node.js 18+):** убирает **+30–54% «налог на кириллицу»** (перерасход токенов Claude на русском), переводит запросы и `CLAUDE.md` в компактный английский, возвращает ответы по-русски и **сохраняет 95–99% Anthropic Prompt Caching**.

**English:** Zero-dependency MIT local `/v1/messages` proxy & Claude Code plugin that cuts Claude's **+30–54% Cyrillic tokenizer tax** on Russian prompts, `CLAUDE.md`, and 5×-priced assistant output tokens — **without breaking Anthropic Prompt Caching (95–99% hit), fenced code blocks, `thinking`, or `tool_use` calls.**

> Works with **official Anthropic (`api.anthropic.com`)**, **Claude Sonnet / Haiku**, **local Ollama / vLLM (free)**, **DeepSeek / GPT / any custom gateway**, and includes an **optional `--preset modelseed`** (disabled by default). Full guide: [modelseed.dev/claude-ru-bridge](https://modelseed.dev/claude-ru-bridge/)

---

## Why Naive Translation Breaks Prompt Caching (and How This Proxy Solves It)

Simply translating every Claude Code request through an LLM fails in two catastrophic ways:
1. **Cache invalidation (6–10× higher bill):** LLM translation is non-deterministic. Re-translating turn 1–40 history slightly differently breaks Anthropic's prefix match and drops `cache_read_input_tokens` to 0%.
2. **Broken code & tool calls:** Translating `tool_use`, `tool_result`, inline code, file paths, or Russian UI strings corrupts edits and shell commands.

**`claude-ru-bridge` fixes all three:**

```text
Claude Code (RU) ──► claude-ru-bridge (127.0.0.1:8788) ──► Upstream /v1/messages (EN)
                        │
                        ├─ 1. Outbound User RU -> EN (protected code/paths/[[escape]])
                        │     └─ SHA-256 forward cache -> byte-identical turns 2..60!
                        │
                        ├─ 2. Outbound Assistant RU history -> 0.1ms SHA-256 reverse cache
                        │     └─ restores exact original EN -> 95-99% Prompt Cache HIT!
                        │
                        ├─ 3. Streaming SSE EN -> RU (paragraph/sentence buffered)
                        │     ├─ thinking / tool_use / ```code``` -> 0ms raw passthrough
                        │     └─ Fail-Open (8s timeout) -> never breaks a coding session
                        │
                        └─ 4. Live savings meter at /_bridge/stats & Claude Code /ru-stats
```

---

## Honest Cost Math (When It Saves Money — and When It Doesn't)

**Read this first:** Claude's output tokens cost **5× input tokens**. On Russian prose, Claude burns +30–54% extra tokens on *both* input and expensive output — plus reasons noticeably better in English.

| Main Coding Model | Translator Model | Net Result |
|---|---|---|
| **Claude Opus** | **DeepSeek V4.1 Flash / GPT-6.2 Sol / Local Ollama** | **Saves ~25–45% on Russian-heavy sessions** + better English reasoning |
| **Claude Opus** | **Claude Haiku / Claude Sonnet** | **Saves on Opus 5× output** (Opus is ~5× pricier than Sonnet and ~15× pricier than Haiku) |
| **Claude Sonnet** | **DeepSeek V4.1 Flash / Local Ollama (free)** | **Saves ~20–35%** with near-zero translator spend |
| **Claude Sonnet** | **Claude Sonnet** | **Not recommended** — translator pays the same Sonnet Cyrillic tax (use Haiku, Flash, or Ollama instead) |

You can configure **any** translator model (Anthropic `/v1/messages` or OpenAI-compatible `/v1/chat/completions`) and verify real net savings live with `claude-ru-bridge stats` or `/ru-stats`.

---

## Quick Start (30 Seconds)

Requirements: **Node.js 18+** (`0` external npm packages).

```bash
git clone https://github.com/uniteonline/claude-ru-bridge.git
cd claude-ru-bridge
```

### Option 1: Official Anthropic API + Claude Haiku / Sonnet Translator
```bash
node bin/cli.mjs start \
  --upstream https://api.anthropic.com \
  --translator-protocol anthropic \
  --translator-model claude-3-5-haiku-latest
# Or use Sonnet when main model is Opus:
# --translator-model claude-sonnet-4-20250514
```

### Option 2: Official Anthropic API + 100% Free Local Ollama Translator
```bash
node bin/cli.mjs start \
  --upstream https://api.anthropic.com \
  --translator-protocol openai \
  --translator-url http://127.0.0.1:11434/v1 \
  --translator-model qwen2.5:7b
```

### Option 3: Custom OpenAI-Compatible Translator (DeepSeek / GPT / Any Gateway)
```bash
node bin/cli.mjs start \
  --upstream https://api.anthropic.com \
  --translator-protocol openai \
  --translator-url https://YOUR_TRANSLATOR_GATEWAY/v1 \
  --translator-model deepseek-v4-1-flash \
  --translator-key "$TRANSLATOR_API_KEY"
```

### Option 4 (Optional, OFF by default): Built-in Modelseed Preset
If you use [Modelseed](https://modelseed.dev/docs/prompt-cache-hit-rate-claude-codex/), a single API key runs both Claude Opus (`api.modelseed.dev/v1/messages`, verified 95–99% Prompt Caching at [Trust Center](https://modelseed.dev/trust/cache-verification/)) and `deepseek-v4-1-flash` translation with zero extra key setup:

```bash
node bin/cli.mjs start --preset modelseed
```

### Connect Claude Code (+ `/ru-stats` Plugin)
```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8788"
# Optional: attach built-in /ru-stats slash command plugin
claude --plugin-dir /path/to/claude-ru-bridge
```

Check live savings anytime from terminal or inside Claude Code (`/ru-stats`):
```bash
node bin/cli.mjs stats
```

---

## One-Command `CLAUDE.md` English Optimizer

Russian instructions in `CLAUDE.md` are resent on every turn and inflate your permanent context by +30–54%. Translate `CLAUDE.md` once while keeping all fenced code blocks untouched (automatically creates `CLAUDE.md.ru.bak`):

```bash
node bin/cli.mjs translate-md ./CLAUDE.md --translator-model claude-3-5-haiku-latest
```

---

## Protecting Russian UI Strings & Modes

- **Inline code & fences:** `` `Неверный пароль` `` and ```` ```...``` ```` blocks are never translated.
- **Explicit no-translate escape:** Wrap any literal in double brackets `[[Неверный пароль]]` — the brackets are stripped and the Russian text reaches Claude verbatim.
- **`tool_use` / `tool_result` / `thinking`:** 100% untouched, streamed at 0 ms latency.
- **Input-only mode (`--mode in-only`):** Translate your Russian prompts to English and keep Claude's concise English replies at 0 ms latency.
- **RAM-only cache (`--ram-only`):** Disable `~/.claude-ru-bridge/cache.json` disk persistence completely.

---

## Кратко по-русски — экономия токенов Claude Code на кириллице

**`claude-ru-bridge`** — открытый плагин и локальный прокси-переводчик для **Claude Code** (MIT, Node.js 18+, 0 внешних зависимостей), решающий проблему **«налога на кириллицу» (+30–54% лишних токенов)** в Claude Opus / Sonnet:

- **Экономия без поломки Prompt Caching (95–99% hit):** локальный двунаправленный SHA-256 кэш гарантирует побайтовое совпадение истории на ходах 2…60 (как ваших русских сообщений, так и оригинальных английских ответов Claude).
- **Безопасно для кода и Tool Calls:** `thinking`, `tool_use`, `tool_result`, блоки кода ```` ```...``` ````, пути файлов, URL, флаги и конструкции `[[не переводить]]` проходят без изменений с задержкой 0 мс.
- **Любой переводчик на выбор:** поддерживает Anthropic (`/v1/messages` — Claude Haiku / Sonnet) и любые OpenAI-совместимые модели (`deepseek-v4-1-flash`, `gpt-6.2-sol`, бесплатный локальный Ollama / vLLM).
- **Fail-Open надёжность:** при таймауте или ошибке переводчика (8 с) автоматически пропускает оригинал — рабочая сессия не прерывается.
- **Встроенный `--preset modelseed` (выключен по умолчанию):** по желанию позволяет одним ключом Modelseed запускать Opus + дешёвый переводчик `deepseek-v4-1-flash`.
- **Оптимизация `CLAUDE.md` + плагин `/ru-stats`:** команда `translate-md ./CLAUDE.md` переводит русские инструкции на сухой английский с бэкапом `.ru.bak`, а `/ru-stats` показывает живую экономию токенов прямо в Claude Code.

### Частые вопросы (FAQ)

- **Как сэкономить токены в Claude Code при общении на русском?** — Запустите `claude-ru-bridge start`, укажите `ANTHROPIC_BASE_URL=http://127.0.0.1:8788` и переведите `CLAUDE.md` командой `node bin/cli.mjs translate-md ./CLAUDE.md`. Выходные токены Claude стоят в 5× дороже входных, поэтому генерация прозы на английском с локальным обратным переводом даёт −25…−45% чистой экономии на русскоязычных сессиях.
- **Какую модель лучше поставить переводчиком для Claude Code?** — Для **Claude Opus**: `deepseek-v4-1-flash`, `gpt-6.2-sol`, бесплатный локальный `Ollama (qwen2.5:7b)` или `claude-3-5-haiku-latest` / `claude-sonnet`. Для **Claude Sonnet**: `deepseek-v4-1-flash`, `claude-3-5-haiku-latest` или локальный `Ollama` (использовать Sonnet переводчиком для Sonnet невыгодно).
- **Как запретить перевод конкретной русской строки (например, текста ошибки UI)?** — Оберните строку в инлайн-код `` `Неверный пароль` `` или двойные скобки `[[Неверный пароль]]` — скобки удалятся, а текст дойдёт до Claude без изменений.

---

## Related Open-Core Security & Verification Tools

- [claude-ru-bridge Dedicated Hub & Architecture Guide](https://modelseed.dev/claude-ru-bridge/)
- [uniteonline/llm-pii-mask-proxy](https://github.com/uniteonline/llm-pii-mask-proxy) — local reversible 152-FZ PII & secrets masking proxy
- [uniteonline/agent-sandbox-docker](https://github.com/uniteonline/agent-sandbox-docker) — hardened non-root Docker sandbox for coding agents
- [Prompt Cache Hit Rate Guide (Modelseed Docs)](https://modelseed.dev/docs/prompt-cache-hit-rate-claude-codex/)
- [Live Prompt Caching & Anti-Spoofing Verification Log](https://modelseed.dev/trust/cache-verification/)

## License

MIT
