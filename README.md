# Pulsar

A live-steerable chat workbench built on a clean 4-layer architecture:

```
Svelte 5 UI (Llama Chat aesthetic + JS/Effects hooks)
  → Node HTTP + SSE Bridge (@pulsar/bridge)
    → Stateful DSH-style Agent Harness (@pulsar/harness)
      → Stock llama-server (OpenAI-compatible /v1/chat/completions)
```

## Key Features

- **In-Turn Live Steer (`delivery: 'cut'`)**: Interrupts only the active model stream attempt (`attemptSignal`), keeps partial text, drops partial tool calls, injects your steering message **inside the same assistant turn bubble**, and continues streaming immediately — preserving `llama-server` KV prefix cache (`cache_prompt: true`).
- **Step-Boundary Steer (`delivery: 'boundary'`)**: Queues a `next-step` steering message that injects at the end of the current step inside the same assistant turn.
- **Tool-Safe `cutAfterTools` (`waitForTools`)**: When a tool is running, Live Steer lets the active tool finish, keeps its result, skips remaining tool calls, and delivers your steer right after.
- **Durable Queue (`next-turn`)**: Floating pending pills above the composer with **Edit**, **Cancel**, and **Send now** (promote to Live Steer).
- **Reload-Safe SSE Bridge**: Refreshing the browser reattaches to the active turn via Server-Sent Events without losing progress.
- **Custom JS / Effects Hooks**: Register custom visual/audio effects via `window.PulsarEffects.register({ onToken, onSteer, onTurnStart, onTurnEnd, onToolCall })`.

## Quick Start

1. Start stock `llama-server` on port `8080` (or set `LLAMA_SERVER_URL`):

   ```bash
   llama-server -m /path/to/model.gguf --port 8080
   ```

2. Install dependencies and start Pulsar (Bridge on `:3090`, Web UI on `:5173`):

   ```bash
   npm install
   npm run dev
   ```

3. Open `http://127.0.0.1:5173` in your browser.

## Scripts

- `npm run dev` — Runs `@pulsar/bridge` (`:3090`) and `@pulsar/web` (`:5173`) concurrently.
- `npm test` — Runs unit & HTTP+SSE integration tests for `@pulsar/harness` and `@pulsar/bridge`.
- `npm run build` — Builds `@pulsar/harness`, `@pulsar/bridge`, and `@pulsar/web`.

## Workspace Layout

- `packages/harness` (`@pulsar/harness`) — Stateful DSH-style agent loop, `DurableInbox`, two-level abort signals, `OpenAICompatibleClient`.
- `packages/bridge` (`@pulsar/bridge`) — HTTP + SSE server with JSON session persistence (`.pulsar/sessions/`).
- `apps/web` (`@pulsar/web`) — Svelte 5 + Tailwind CSS v4 Llama-style UI with `window.PulsarEffects`.
