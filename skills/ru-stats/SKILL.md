---
name: ru-stats
description: Show live Cyrillic token savings, Anthropic Prompt Cache hit rate, translation cache hits, and fallback counts from the local claude-ru-bridge proxy.
---

When the user invokes `/ru-stats`, fetch the local bridge telemetry from `http://127.0.0.1:8788/_bridge/stats` (or `CLAUDE_RU_BRIDGE_URL` if set) using `curl -sS` and display a concise summary table in Russian:

1. Requests proxied & mode (`both` / `in-only` / `passthrough`)
2. Forward (`RU -> EN`) and reverse (`EN -> RU`) deterministic cache hit counts
3. Upstream Prompt Cache hit rate (`cache_read_input_tokens / total_input_tokens`)
4. Estimated Claude Cyrillic tokens saved vs translator token overhead
5. Fail-open fallback count (should be `0` during healthy operation)

If `http://127.0.0.1:8788/_bridge/stats` is unreachable, tell the user how to start the local proxy:
`claude-ru-bridge start` and export `ANTHROPIC_BASE_URL=http://127.0.0.1:8788`.
