import type { SteerDelivery, TurnSegment } from '@pulsar/harness';

export interface PulsarEffectHooks {
	onTurnStart?: (payload: { sessionId: string; turnId: string }) => void;
	onToken?: (payload: { sessionId: string; turnId: string; kind: 'text' | 'reasoning'; delta: string }) => void;
	onSteer?: (payload: { sessionId: string; turnId: string; content: string; delivery: SteerDelivery }) => void;
	onToolCall?: (payload: { sessionId: string; turnId: string; segment: Extract<TurnSegment, { type: 'tool_call' }> }) => void;
	onTurnEnd?: (payload: { sessionId: string; turnId: string; status: 'done' | 'stopped' | 'error' }) => void;
}

/**
 * Extensible JS & Visual Effects registry.
 * Custom user scripts can call `window.PulsarEffects.register({ onToken, onSteer, ... })`
 * to drive canvas effects, shaders, audio cues, or custom animations without touching core chat state.
 */
class EffectsRegistry {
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

export const pulsarEffects = new EffectsRegistry();

declare global {
	interface Window {
		PulsarEffects?: EffectsRegistry;
	}
}

if (typeof window !== 'undefined') {
	window.PulsarEffects = pulsarEffects;
}
