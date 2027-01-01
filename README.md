# Pulsar

The full `llama.cpp` SvelteKit Web UI (`ui/apps/chat` + `ui/lib/*`), backed by a stateful Node Bridge & DSH-style Agent Harness for true in-turn steering against stock `llama-server`:

```
Full llama.cpp SvelteKit UI (ui/apps/chat)
  → Node HTTP + SSE Bridge (@pulsar/bridge on :3090)
    → Stateful DSH-style Agent Harness (@pulsar/harness)
      → Stock llama-server (OpenAI-compatible /v1/chat/completions on :8080)
```

## Quick Start

1. Start stock `llama-server` on port `8080` (or set `LLAMA_SERVER_URL`):

   ```bash
   llama-server -m /path/to/model.gguf --port 8080
   ```

2. Install dependencies for the monorepo and the ported `llama.cpp` UI:

   ```bash
   npm run setup
   ```

3. Start Pulsar (Bridge on `:3090`, full `llama.cpp` SvelteKit UI on `:5173`):

   ```bash
   # Fast production-built UI (recommended for daily use):
   npm run build
   npm run dev:prod

   # Or hot-reloading Vite dev server (for UI development):
   npm run dev
   ```

4. Open `http://127.0.0.1:5173` in your browser.

## Environment Variables

- `LLAMA_SERVER_URL` — Target `llama-server` origin (default `http://127.0.0.1:8080`).
- `PULSAR_ENABLE_TOOLS=1` — Enables the built-in demo tools (`get_time`, `calculate`, `delayed_echo`). Note: this build is **text + demo tools only** (no host shell/filesystem execution). Tool calls and tool results are preserved end-to-end across turns and can also be toggled live via `PATCH /api/pulsar/config`.
- `PULSAR_CONTEXT_WINDOW` — Context window token budget for automatic compaction (default `524288`; compacts when `prompt_n > 0.8 * contextWindow`).

## Key Features

- **100% Unmodified `llama.cpp` SvelteKit UI**: Preserves all native components, styling, Dexie persistence, branching, markdown/KaTeX/highlight.js, attachments, MCP, voice, settings, and themes.
- **In-Turn Live Steer (`delivery: 'cut'`)**: Interrupts only the active model stream attempt (`attemptSignal`), keeps partial text, injects your steering message **inside the same assistant bubble** (display-only divider — never written back into persisted model text), and continues streaming immediately with `cache_prompt: true`.
- **Automatic Context Compaction**: Compacts older history when `prompt_n > 0.8 * PULSAR_CONTEXT_WINDOW`, emits `compaction_start` / `compaction_end`, and protects active compaction from Live Steer cuts.
- **Resilient Bridge**: Atomic `.tmp` + `renameSync` session persistence, 10-minute `requestId` idempotency on `/prompt`, `/steer`, and `/queue`, 16ms / 4-token SSE delta coalescing, and `requestAnimationFrame` UI batching.
- **Custom JS / Effects Hooks**: Register custom effects on `window.PulsarEffects.register({ onTurnStart, onToken, onSteer, onTurnEnd })` (`onToken` throttled to ≤ 10/sec per turn).

## Workspace Layout

- `packages/harness` (`@pulsar/harness`) — Stateful DSH-style agent loop, `DurableInbox`, two-level abort signals, `OpenAICompatibleClient`.
- `packages/bridge` (`@pulsar/bridge`) — HTTP + SSE server (`/api/pulsar/...`) with JSON session persistence.
- `ui/` — Full ported `llama.cpp` SvelteKit UI (`ui/apps/chat` + `ui/lib/*`), wired to `@pulsar/bridge` via `src/lib/services/pulsar-bridge.service.ts`.
