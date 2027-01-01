import type { HarnessEvent, SessionSnapshot, SteerDelivery } from '@pulsar/harness';
import { pulsarEffects } from './effects.js';

export interface SessionSummary {
	id: string;
	title: string;
	status: 'idle' | 'running';
	messageCount: number;
	inboxCount: number;
	createdAt: number;
	updatedAt: number;
}

export interface BridgeHealth {
	ok: boolean;
	llamaOk: boolean;
	llamaServerUrl: string;
	models: string[];
	sessions: number;
}

export interface BridgeRuntimeConfig {
	llamaServerUrl: string;
	model: string;
	systemPrompt: string;
	temperature: number | null;
	enableTools: boolean;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, {
		...init,
		headers: {
			'Content-Type': 'application/json',
			...(init?.headers ?? {})
		}
	});
	if (!res.ok) {
		const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
		throw new Error(err.error || `HTTP ${res.status}`);
	}
	return (await res.json()) as T;
}

export const bridgeApi = {
	createSession: (title?: string) =>
		apiJson<{ snapshot: SessionSnapshot }>('/api/sessions', {
			body: JSON.stringify({ title }),
			method: 'POST'
		}),

	deleteSession: (id: string) =>
		apiJson<{ deleted: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),

	editInboxItem: (sessionId: string, itemId: string, content: string) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(itemId)}`, {
			body: JSON.stringify({ content }),
			method: 'PATCH'
		}),

	getConfig: () => apiJson<BridgeRuntimeConfig>('/api/config'),

	getHealth: () => apiJson<BridgeHealth>('/api/health'),

	listSessions: () => apiJson<{ sessions: SessionSummary[] }>('/api/sessions'),

	promoteInboxItem: (
		sessionId: string,
		itemId: string,
		options?: { waitForTools?: boolean; protectCompaction?: boolean }
	) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(itemId)}/promote`, {
			body: JSON.stringify(options ?? {}),
			method: 'POST'
		}),

	prompt: (sessionId: string, content: string) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
			body: JSON.stringify({ content }),
			method: 'POST'
		}),

	queue: (sessionId: string, content: string) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/queue`, {
			body: JSON.stringify({ content }),
			method: 'POST'
		}),

	removeInboxItem: (sessionId: string, itemId: string) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(itemId)}`, {
			method: 'DELETE'
		}),

	steer: (
		sessionId: string,
		content: string,
		options: { delivery: SteerDelivery; waitForTools?: boolean; protectCompaction?: boolean }
	) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/steer`, {
			body: JSON.stringify({ content, ...options }),
			method: 'POST'
		}),

	stop: (sessionId: string) =>
		apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' }),

	updateConfig: (patch: Partial<BridgeRuntimeConfig>) =>
		apiJson<BridgeRuntimeConfig>('/api/config', {
			body: JSON.stringify(patch),
			method: 'PATCH'
		})
};

/**
 * Pure reducer that applies a HarnessEvent from SSE onto the local SessionSnapshot,
 * and emits lifecycle hooks to `window.PulsarEffects`.
 */
export function applyHarnessEvent(current: SessionSnapshot | null, event: HarnessEvent): SessionSnapshot | null {
	if (event.type === 'snapshot') {
		return event.snapshot;
	}
	if (!current) return null;

	const next: SessionSnapshot = {
		...current,
		entries: [...current.entries],
		updatedAt: Date.now()
	};

	switch (event.type) {
		case 'user_message': {
			next.entries.push(event.entry);
			if (next.entries.length === 1 && next.title === 'New chat') {
				next.title = event.entry.content.slice(0, 60) + (event.entry.content.length > 60 ? '…' : '');
			}
			return next;
		}
		case 'turn_start': {
			next.status = 'running';
			next.entries.push(event.entry);
			pulsarEffects.emit('onTurnStart', { sessionId: next.id, turnId: event.turnId });
			return next;
		}
		case 'segment_upsert': {
			const idx = next.entries.findIndex((e) => e.id === event.turnId && e.role === 'assistant');
			if (idx === -1) return next;
			const turn = next.entries[idx];
			if (turn.role !== 'assistant') return next;

			const segments = [...turn.segments];
			const segIdx = segments.findIndex((s) => s.id === event.segment.id);
			if (segIdx === -1) segments.push(event.segment);
			else segments[segIdx] = event.segment;

			next.entries[idx] = { ...turn, segments };

			if (event.segment.type === 'tool_call') {
				next.executingToolCallId = event.segment.status === 'running' ? event.segment.toolCallId : null;
				pulsarEffects.emit('onToolCall', {
					segment: event.segment,
					sessionId: next.id,
					turnId: event.turnId
				});
			}
			return next;
		}
		case 'segment_delta': {
			const idx = next.entries.findIndex((e) => e.id === event.turnId && e.role === 'assistant');
			if (idx === -1) return next;
			const turn = next.entries[idx];
			if (turn.role !== 'assistant') return next;

			const segments = [...turn.segments];
			const segIdx = segments.findIndex((s) => s.id === event.segmentId);
			if (segIdx !== -1) {
				const seg = segments[segIdx];
				if (seg.type === 'text' || seg.type === 'reasoning') {
					segments[segIdx] = { ...seg, content: seg.content + event.delta };
				}
			}
			next.entries[idx] = { ...turn, segments };
			pulsarEffects.emit('onToken', {
				delta: event.delta,
				kind: event.kind,
				sessionId: next.id,
				turnId: event.turnId
			});
			return next;
		}
		case 'steer_applied': {
			const idx = next.entries.findIndex((e) => e.id === event.turnId && e.role === 'assistant');
			if (idx === -1) return next;
			const turn = next.entries[idx];
			if (turn.role !== 'assistant') return next;

			next.entries[idx] = { ...turn, segments: [...turn.segments, event.segment] };
			pulsarEffects.emit('onSteer', {
				content: event.segment.content,
				delivery: event.segment.delivery,
				sessionId: next.id,
				turnId: event.turnId
			});
			return next;
		}
		case 'inbox_updated': {
			next.inbox = event.inbox;
			return next;
		}
		case 'turn_end': {
			next.status = 'idle';
			next.executingToolCallId = null;
			const idx = next.entries.findIndex((e) => e.id === event.turnId && e.role === 'assistant');
			if (idx !== -1) {
				const turn = next.entries[idx];
				if (turn.role === 'assistant') {
					next.entries[idx] = {
						...turn,
						error: event.error,
						status: event.status,
						timings: event.timings
					};
				}
			}
			pulsarEffects.emit('onTurnEnd', {
				sessionId: next.id,
				status: event.status,
				turnId: event.turnId
			});
			return next;
		}
		default:
			return next;
	}
}

export function subscribeSessionEvents(
	sessionId: string,
	onEvent: (event: HarnessEvent) => void,
	onConnectionChange?: (connected: boolean) => void
): () => void {
	const url = `/api/sessions/${encodeURIComponent(sessionId)}/events`;
	const es = new EventSource(url);

	const eventTypes: HarnessEvent['type'][] = [
		'snapshot',
		'user_message',
		'turn_start',
		'segment_upsert',
		'segment_delta',
		'steer_applied',
		'inbox_updated',
		'turn_end'
	];

	es.onopen = () => onConnectionChange?.(true);
	es.onerror = () => onConnectionChange?.(false);

	for (const type of eventTypes) {
		es.addEventListener(type, (e) => {
			try {
				const parsed = JSON.parse((e as MessageEvent).data) as HarnessEvent;
				onEvent(parsed);
			} catch {
				// ignore malformed event
			}
		});
	}

	return () => {
		es.close();
	};
}
