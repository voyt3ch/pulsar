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
   npm run dev
   ```

4. Open `http://127.0.0.1:5173` in your browser.

## Key Features

- **100% Unmodified `llama.cpp` SvelteKit UI**: Preserves all native components, styling, Dexie persistence, branching, markdown/KaTeX/highlight.js, attachments, MCP, voice, settings, and themes.
- **In-Turn Live Steer (`delivery: 'cut'`)**: Interrupts only the active model stream attempt (`attemptSignal`), keeps partial text, injects your steering message **inside the same assistant bubble**, and continues streaming immediately with `cache_prompt: true`.
- **Step-Boundary Steer (`delivery: 'boundary'`)**: Claims `next-step` steering messages at step boundaries inside the same turn.
- **Durable Queue (`next-turn`) & Floating Pills**: Queue follow-ups while generating with Edit, Cancel, and **Send immediately** (promotes directly to Live Steer).
- **Custom JS / Effects Hooks**: Register custom effects on `window.PulsarEffects.register({ onTurnStart, onToken, onSteer, onTurnEnd })`.

## Workspace Layout

- `packages/harness` (`@pulsar/harness`) — Stateful DSH-style agent loop, `DurableInbox`, two-level abort signals, `OpenAICompatibleClient`.
- `packages/bridge` (`@pulsar/bridge`) — HTTP + SSE server (`/api/pulsar/...`) with JSON session persistence.
- `ui/` — Full ported `llama.cpp` SvelteKit UI (`ui/apps/chat` + `ui/lib/*`), wired to `@pulsar/bridge` via `src/lib/services/pulsar-bridge.service.ts`.
