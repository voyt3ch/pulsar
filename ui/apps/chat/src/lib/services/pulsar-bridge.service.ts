import type { ApiChatMessageData, ChatMessageTimings, DatabaseMessage, DatabaseMessageExtra } from '#lib/types';

export interface PulsarEffectHooks {
	onTurnStart?: (payload: { convId: string; turnId: string }) => void;
	onToken?: (payload: { convId: string; turnId: string; kind: 'text' | 'reasoning'; delta: string }) => void;
	onSteer?: (payload: { convId: string; turnId: string; content: string; delivery: 'cut' | 'boundary' }) => void;
	onTurnEnd?: (payload: { convId: string; turnId: string; status: 'done' | 'stopped' | 'error' }) => void;
}

class PulsarEffectsRegistry {
	private readonly listeners = new Set<PulsarEffectHooks>();

	register(hooks: PulsarEffectHooks): () => void {
		this.listeners.add(hooks);
		return () => {
			this.listeners.delete(hooks);
		};
	}

	emit<K extends keyof PulsarEffectHooks>(
		event: K,
		payload: Parameters<NonNullable<PulsarEffectHooks[K]>>[0]
	): void {
		for (const listener of this.listeners) {
			const fn = listener[event];
			if (typeof fn === 'function') {
				try {
					(fn as (p: unknown) => void)(payload);
				} catch (err) {
					console.warn(`[PulsarEffects] hook ${String(event)} failed:`, err);
				}
			}
		}
	}
}

export const pulsarEffects = new PulsarEffectsRegistry();

declare global {
	interface Window {
		PulsarEffects?: PulsarEffectsRegistry;
	}
}

if (typeof window !== 'undefined') {
	window.PulsarEffects = pulsarEffects;
}

interface BridgeToolCall {
	id: string;
	type: 'function';
	function: { name: string; arguments: string };
}

interface BridgeApiMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content?: string;
	tool_calls?: BridgeToolCall[];
	tool_call_id?: string;
}

interface BridgeHarnessEvent {
	type: string;
	turnId?: string;
	kind?: 'text' | 'reasoning';
	delta?: string;
	deltas?: Array<{ turnId: string; segmentId: string; kind: 'text' | 'reasoning'; delta: string }>;
	segment?: {
		type: string;
		content?: string;
		delivery?: 'cut' | 'boundary';
		toolCallId?: string;
		name?: string;
		arguments?: string;
	};
	status?: 'done' | 'stopped' | 'error';
	timings?: ChatMessageTimings;
	error?: string;
}

export interface BridgeTurnCallbacks {
	onChunk: (chunk: string) => void;
	onReasoningChunk: (chunk: string) => void;
	onTimings?: (timings?: ChatMessageTimings) => void;
	onComplete: (
		finalContent?: string,
		reasoningContent?: string,
		timings?: ChatMessageTimings,
		toolCalls?: string
	) => Promise<void> | void;
	onError?: (error: Error) => void;
}

interface ActiveBridgeTurn {
	sessionId: string;
	turnId: string;
	eventSource: EventSource;
}

function parseStoredToolCalls(raw: unknown): BridgeToolCall[] | undefined {
	if (!raw) return undefined;
	if (Array.isArray(raw)) return raw as BridgeToolCall[];
	if (typeof raw === 'string' && raw.trim()) {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (Array.isArray(parsed) && parsed.length > 0) return parsed as BridgeToolCall[];
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function scheduleFrame(fn: () => void): { cancel: () => void } {
	if (typeof requestAnimationFrame === 'function') {
		const id = requestAnimationFrame(fn);
		return { cancel: () => cancelAnimationFrame(id) };
	}
	const id = setTimeout(fn, 16);
	return { cancel: () => clearTimeout(id) };
}

/**
 * Connects the full unmodified llama.cpp SvelteKit UI (`llama-chat`) to `@pulsar/bridge`
 * (`/api/pulsar/...`) so every turn runs inside the stateful DSH-style `@pulsar/harness`:
 * - Clean persistence: inline steer dividers are display-only and NEVER written into `finalContent`.
 * - Preserves `tool_calls` and `tool` role messages end-to-end across turns.
 * - Accepts both single `segment_delta` and coalesced `segment_delta_batch` frames.
 * - Batches UI chunk flushes on `requestAnimationFrame` and throttles `PulsarEffects.onToken` to <= 10/s.
 */
class PulsarBridgeService {
	private activeTurns = new Map<string, ActiveBridgeTurn>();
	private bridgeAvailable: boolean | null = null;

	async isAvailable(): Promise<boolean> {
		if (this.bridgeAvailable !== null) return this.bridgeAvailable;
		try {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 1200);
			const res = await fetch('/api/pulsar/health', { signal: ctrl.signal });
			clearTimeout(timer);
			this.bridgeAvailable = res.ok;
		} catch {
			this.bridgeAvailable = false;
		}
		return this.bridgeAvailable;
	}

	hasActiveTurn(convId: string): boolean {
		return this.activeTurns.has(convId);
	}

	async steer(
		convId: string,
		content: string,
		options: {
			delivery: 'cut' | 'boundary';
			waitForTools?: boolean;
			protectCompaction?: boolean;
			requestId?: string;
		}
	): Promise<boolean> {
		const active = this.activeTurns.get(convId);
		if (!active) return false;

		const requestId =
			options.requestId ??
			(typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
				? crypto.randomUUID()
				: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

		const res = await fetch(`/api/pulsar/sessions/${encodeURIComponent(active.sessionId)}/steer`, {
			body: JSON.stringify({
				content,
				delivery: options.delivery,
				protectCompaction: options.protectCompaction ?? true,
				requestId,
				waitForTools: options.waitForTools ?? true
			}),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});
		return res.ok;
	}

	async stop(convId: string): Promise<void> {
		const active = this.activeTurns.get(convId);
		if (!active) return;
		try {
			await fetch(`/api/pulsar/sessions/${encodeURIComponent(active.sessionId)}/stop`, {
				method: 'POST'
			});
		} catch {
			// ignore stop errors
		}
	}

	/** Convert llama-chat history to OpenAI-compatible ApiMessage[], preserving tool_calls and tool results. */
	serializeHistory(
		messages: (ApiChatMessageData | (DatabaseMessage & { extra?: DatabaseMessageExtra[] }))[]
	): BridgeApiMessage[] {
		const result: BridgeApiMessage[] = [];

		for (const m of messages) {
			const role = m.role as string;
			const textContent =
				typeof m.content === 'string'
					? m.content
					: Array.isArray(m.content)
						? m.content
								.filter((p) => p.type === 'text')
								.map((p) => ('text' in p ? p.text : ''))
								.join('\n')
						: '';

			if (role === 'system' || role === 'user') {
				if (textContent.trim().length > 0) {
					result.push({ content: textContent, role });
				}
				continue;
			}

			if (role === 'assistant') {
				const rawToolCalls =
					('tool_calls' in m ? m.tool_calls : undefined) ?? ('toolCalls' in m ? m.toolCalls : undefined);
				const toolCalls = parseStoredToolCalls(rawToolCalls);
				const msg: BridgeApiMessage = { role: 'assistant' };
				if (textContent || !toolCalls) msg.content = textContent;
				if (toolCalls && toolCalls.length > 0) msg.tool_calls = toolCalls;
				result.push(msg);
				continue;
			}

			if (role === 'tool') {
				const toolCallId =
					('tool_call_id' in m ? (m.tool_call_id as string | undefined) : undefined) ??
					('toolCallId' in m ? (m.toolCallId as string | undefined) : undefined);
				if (toolCallId) {
					result.push({
						content: textContent,
						role: 'tool',
						tool_call_id: toolCallId
					});
				}
			}
		}

		return result;
	}

	async runTurn(
		convId: string,
		messages: (ApiChatMessageData | (DatabaseMessage & { extra?: DatabaseMessageExtra[] }))[],
		options: { model?: string; temperature?: number; max_tokens?: number; signal?: AbortSignal },
		callbacks: BridgeTurnCallbacks
	): Promise<void> {
		const apiMessages = this.serializeHistory(messages);
		const sessionId = `llama-${convId}`;

		const startRes = await fetch('/api/pulsar/turns', {
			body: JSON.stringify({
				maxTokens: options.max_tokens && options.max_tokens > 0 ? options.max_tokens : undefined,
				messages: apiMessages,
				model: options.model || undefined,
				sessionId,
				temperature: options.temperature
			}),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});

		if (!startRes.ok) {
			const detail = await startRes.text().catch(() => startRes.statusText);
			throw new Error(`Pulsar Bridge HTTP ${startRes.status}: ${detail}`);
		}

		const { turnId } = (await startRes.json()) as { sessionId: string; turnId: string };

		return new Promise<void>((resolve, reject) => {
			const es = new EventSource(`/api/pulsar/sessions/${encodeURIComponent(sessionId)}/events`);
			this.activeTurns.set(convId, { eventSource: es, sessionId, turnId });

			// Clean persisted text (NEVER polluted with `> **Steered:**` display markers)
			let accumulatedText = '';
			let accumulatedReasoning = '';
			let hasDisplayText = false;
			const observedToolCalls = new Map<string, BridgeToolCall>();
			let settled = false;

			// rAF batching buffers for smooth UI rendering
			let pendingTextDelta = '';
			let pendingReasoningDelta = '';
			let pendingFrame: { cancel: () => void } | null = null;

			// Throttle PulsarEffects.onToken to <= 10/sec per turn
			let lastTokenEffectAt = 0;

			const flushUiDeltas = () => {
				pendingFrame?.cancel();
				pendingFrame = null;

				if (pendingReasoningDelta) {
					const r = pendingReasoningDelta;
					pendingReasoningDelta = '';
					callbacks.onReasoningChunk(r);
				}
				if (pendingTextDelta) {
					const t = pendingTextDelta;
					pendingTextDelta = '';
					hasDisplayText = true;
					callbacks.onChunk(t);
				}
			};

			const queueDelta = (kind: 'text' | 'reasoning', delta: string) => {
				if (!delta) return;
				if (kind === 'reasoning') {
					accumulatedReasoning += delta;
					pendingReasoningDelta += delta;
				} else {
					accumulatedText += delta;
					pendingTextDelta += delta;
				}

				const now = Date.now();
				if (now - lastTokenEffectAt >= 100) {
					lastTokenEffectAt = now;
					pulsarEffects.emit('onToken', { convId, delta, kind, turnId });
				}

				if (!pendingFrame) {
					pendingFrame = scheduleFrame(flushUiDeltas);
				}
			};

			const serializedToolCalls = (): string | undefined => {
				if (observedToolCalls.size === 0) return undefined;
				return JSON.stringify([...observedToolCalls.values()]);
			};

			const cleanup = () => {
				pendingFrame?.cancel();
				pendingFrame = null;
				if (this.activeTurns.get(convId)?.eventSource === es) {
					this.activeTurns.delete(convId);
				}
				es.close();
			};

			const onAbort = () => {
				void this.stop(convId);
			};
			options.signal?.addEventListener('abort', onAbort, { once: true });

			pulsarEffects.emit('onTurnStart', { convId, turnId });

			// Reconcile any tokens already emitted before SSE connected via initial snapshot
			es.addEventListener('snapshot', (ev) => {
				if (settled) return;
				try {
					const data = JSON.parse((ev as MessageEvent).data) as {
						snapshot?: {
							entries?: Array<{
								id: string;
								role: string;
								status?: string;
								error?: string;
								timings?: ChatMessageTimings;
								segments?: Array<{
									type: string;
									content?: string;
									delivery?: 'cut' | 'boundary';
									toolCallId?: string;
									name?: string;
									arguments?: string;
								}>;
							}>;
						};
					};
					const turn = data.snapshot?.entries?.find((e) => e.id === turnId);
					if (!turn || !turn.segments) return;
					if (accumulatedText.length === 0 && accumulatedReasoning.length === 0) {
						for (const seg of turn.segments) {
							if (seg.type === 'reasoning' && seg.content) {
								accumulatedReasoning += seg.content;
								callbacks.onReasoningChunk(seg.content);
							} else if (seg.type === 'text' && seg.content) {
								accumulatedText += seg.content;
								hasDisplayText = true;
								callbacks.onChunk(seg.content);
							} else if (seg.type === 'tool_call' && seg.toolCallId && seg.name) {
								observedToolCalls.set(seg.toolCallId, {
									function: { arguments: seg.arguments ?? '{}', name: seg.name },
									id: seg.toolCallId,
									type: 'function'
								});
							} else if (seg.type === 'steer' && seg.content) {
								// Display-only divider during streaming; never added to accumulatedText
								const prefix = hasDisplayText ? '\n\n' : '';
								const label = seg.delivery === 'cut' ? 'Live Steer' : 'Steered';
								hasDisplayText = true;
								callbacks.onChunk(`${prefix}> **${label}:** ${seg.content}\n\n`);
							}
						}
					}
					if (turn.status && turn.status !== 'running') {
						settled = true;
						flushUiDeltas();
						options.signal?.removeEventListener('abort', onAbort);
						cleanup();
						if (turn.status === 'error') {
							const err = new Error(turn.error || 'Bridge turn error');
							callbacks.onError?.(err);
							reject(err);
						} else {
							Promise.resolve(
								callbacks.onComplete(
									accumulatedText,
									accumulatedReasoning || undefined,
									turn.timings,
									serializedToolCalls()
								)
							).then(resolve, reject);
						}
					}
				} catch {
					// ignore malformed snapshot
				}
			});

			es.addEventListener('segment_delta', (ev) => {
				if (settled) return;
				const evt = JSON.parse((ev as MessageEvent).data) as BridgeHarnessEvent;
				if (evt.turnId !== turnId || !evt.delta || !evt.kind) return;
				queueDelta(evt.kind, evt.delta);
			});

			es.addEventListener('segment_delta_batch', (ev) => {
				if (settled) return;
				const evt = JSON.parse((ev as MessageEvent).data) as BridgeHarnessEvent;
				for (const item of evt.deltas ?? []) {
					if (item.turnId !== turnId || !item.delta) continue;
					queueDelta(item.kind, item.delta);
				}
			});

			es.addEventListener('segment_upsert', (ev) => {
				if (settled) return;
				const evt = JSON.parse((ev as MessageEvent).data) as BridgeHarnessEvent;
				if (evt.turnId !== turnId || !evt.segment) return;
				if (evt.segment.type === 'tool_call' && evt.segment.toolCallId && evt.segment.name) {
					observedToolCalls.set(evt.segment.toolCallId, {
						function: { arguments: evt.segment.arguments ?? '{}', name: evt.segment.name },
						id: evt.segment.toolCallId,
						type: 'function'
					});
				}
			});

			es.addEventListener('steer_applied', (ev) => {
				if (settled) return;
				const evt = JSON.parse((ev as MessageEvent).data) as BridgeHarnessEvent;
				if (evt.turnId !== turnId || !evt.segment?.content) return;

				flushUiDeltas();
				// Separate clean accumulatedText segments with a blank line, but keep display divider display-only
				if (accumulatedText && !accumulatedText.endsWith('\n')) {
					accumulatedText += '\n\n';
				}
				const prefix = hasDisplayText ? '\n\n' : '';
				const label = evt.segment.delivery === 'cut' ? 'Live Steer' : 'Steered';
				hasDisplayText = true;
				callbacks.onChunk(`${prefix}> **${label}:** ${evt.segment.content}\n\n`);

				pulsarEffects.emit('onSteer', {
					content: evt.segment.content,
					convId,
					delivery: evt.segment.delivery ?? 'boundary',
					turnId
				});
			});

			es.addEventListener('turn_end', (ev) => {
				if (settled) return;
				settled = true;
				flushUiDeltas();
				options.signal?.removeEventListener('abort', onAbort);
				cleanup();

				const evt = JSON.parse((ev as MessageEvent).data) as BridgeHarnessEvent;
				if (evt.timings) callbacks.onTimings?.(evt.timings);

				pulsarEffects.emit('onTurnEnd', {
					convId,
					status: evt.status ?? 'done',
					turnId
				});

				if (evt.status === 'error') {
					const err = new Error(evt.error || 'Pulsar harness error');
					callbacks.onError?.(err);
					reject(err);
					return;
				}

				Promise.resolve(
					callbacks.onComplete(
						accumulatedText,
						accumulatedReasoning || undefined,
						evt.timings,
						serializedToolCalls()
					)
				).then(resolve, reject);
			});

			es.onerror = () => {
				if (settled) return;
				settled = true;
				flushUiDeltas();
				options.signal?.removeEventListener('abort', onAbort);
				cleanup();
				const err = new Error('Lost SSE connection to Pulsar Bridge');
				callbacks.onError?.(err);
				reject(err);
			};
		});
	}
}

export const pulsarBridgeService = new PulsarBridgeService();
