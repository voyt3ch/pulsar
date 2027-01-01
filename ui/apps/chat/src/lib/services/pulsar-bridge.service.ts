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

interface BridgeHarnessEvent {
	type: string;
	turnId?: string;
	kind?: 'text' | 'reasoning';
	delta?: string;
	segment?: {
		type: string;
		content?: string;
		delivery?: 'cut' | 'boundary';
	};
	status?: 'done' | 'stopped' | 'error';
	timings?: ChatMessageTimings;
	error?: string;
}

export interface BridgeTurnCallbacks {
	onChunk: (chunk: string) => void;
	onReasoningChunk: (chunk: string) => void;
	onTimings?: (timings?: ChatMessageTimings) => void;
	onComplete: (finalContent?: string, reasoningContent?: string, timings?: ChatMessageTimings) => Promise<void> | void;
	onError?: (error: Error) => void;
}

interface ActiveBridgeTurn {
	sessionId: string;
	turnId: string;
	eventSource: EventSource;
}

/**
 * Connects the full unmodified llama.cpp SvelteKit UI (`llama-chat`) to `@pulsar/bridge`
 * (`/api/pulsar/...`) so every turn runs inside the stateful DSH-style `@pulsar/harness`
 * with true in-turn `Live steer` (`delivery: 'cut'`) and `Steer` (`delivery: 'boundary'`).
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
		options: { delivery: 'cut' | 'boundary'; waitForTools?: boolean; protectCompaction?: boolean }
	): Promise<boolean> {
		const active = this.activeTurns.get(convId);
		if (!active) return false;

		const res = await fetch(`/api/pulsar/sessions/${encodeURIComponent(active.sessionId)}/steer`, {
			body: JSON.stringify({
				content,
				delivery: options.delivery,
				protectCompaction: options.protectCompaction ?? true,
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

	async runTurn(
		convId: string,
		messages: (ApiChatMessageData | (DatabaseMessage & { extra?: DatabaseMessageExtra[] }))[],
		options: { model?: string; temperature?: number; max_tokens?: number; signal?: AbortSignal },
		callbacks: BridgeTurnCallbacks
	): Promise<void> {
		const apiMessages = messages
			.filter((m) => m.role === 'system' || m.role === 'user' || m.role === 'assistant')
			.map((m) => ({
				content:
					typeof m.content === 'string'
						? m.content
						: Array.isArray(m.content)
							? m.content
									.filter((p) => p.type === 'text')
									.map((p) => ('text' in p ? p.text : ''))
									.join('\n')
							: '',
				role: m.role as 'system' | 'user' | 'assistant'
			}))
			.filter((m) => m.role === 'assistant' || m.content.trim().length > 0);

		const sessionId = `llama-${convId}`;

		// Ensure session exists on bridge before opening SSE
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

			let accumulatedText = '';
			let accumulatedReasoning = '';
			let settled = false;

			const cleanup = () => {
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
								segments?: Array<{ type: string; content?: string; delivery?: 'cut' | 'boundary' }>;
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
								callbacks.onChunk(seg.content);
							} else if (seg.type === 'steer' && seg.content) {
								const prefix = accumulatedText.trim() ? '\n\n' : '';
								const badge = `${prefix}> **Steered:** ${seg.content}\n\n`;
								accumulatedText += badge;
								callbacks.onChunk(badge);
							}
						}
					}
					if (turn.status && turn.status !== 'running') {
						settled = true;
						options.signal?.removeEventListener('abort', onAbort);
						cleanup();
						if (turn.status === 'error') {
							const err = new Error(turn.error || 'Bridge turn error');
							callbacks.onError?.(err);
							reject(err);
						} else {
							Promise.resolve(
								callbacks.onComplete(accumulatedText, accumulatedReasoning || undefined, turn.timings)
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
				if (evt.turnId !== turnId || !evt.delta) return;

				if (evt.kind === 'reasoning') {
					accumulatedReasoning += evt.delta;
					callbacks.onReasoningChunk(evt.delta);
					pulsarEffects.emit('onToken', { convId, delta: evt.delta, kind: 'reasoning', turnId });
				} else if (evt.kind === 'text') {
					accumulatedText += evt.delta;
					callbacks.onChunk(evt.delta);
					pulsarEffects.emit('onToken', { convId, delta: evt.delta, kind: 'text', turnId });
				}
			});

			es.addEventListener('steer_applied', (ev) => {
				if (settled) return;
				const evt = JSON.parse((ev as MessageEvent).data) as BridgeHarnessEvent;
				if (evt.turnId !== turnId || !evt.segment?.content) return;

				const prefix = accumulatedText.trim() ? '\n\n' : '';
				const label = evt.segment.delivery === 'cut' ? 'Live Steer' : 'Steered';
				const divider = `${prefix}> **${label}:** ${evt.segment.content}\n\n`;
				accumulatedText += divider;
				callbacks.onChunk(divider);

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
					callbacks.onComplete(accumulatedText, accumulatedReasoning || undefined, evt.timings)
				).then(resolve, reject);
			});

			es.onerror = () => {
				if (settled) return;
				settled = true;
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
