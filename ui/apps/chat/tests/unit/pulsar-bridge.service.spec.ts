import { afterEach, describe, expect, it, vi } from 'vitest';
import { pulsarBridgeService } from '../../src/lib/services/pulsar-bridge.service';

class MockEventSource {
	static latest: MockEventSource | null = null;
	private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
	onerror: (() => void) | null = null;
	closed = false;

	constructor(public readonly url: string) {
		MockEventSource.latest = this;
	}

	addEventListener(type: string, fn: (ev: MessageEvent) => void) {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}

	emit(type: string, data: unknown) {
		const ev = { data: JSON.stringify(data) } as MessageEvent;
		for (const fn of this.listeners.get(type) ?? []) {
			fn(ev);
		}
	}

	close() {
		this.closed = true;
	}
}

describe('pulsarBridgeService', () => {
	const originalFetch = globalThis.fetch;
	const originalEventSource = globalThis.EventSource;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		globalThis.EventSource = originalEventSource;
		MockEventSource.latest = null;
		vi.restoreAllMocks();
	});

	it('never pollutes onComplete finalContent with **Steered:** or **Live Steer:** markers and supports batched deltas', async () => {
		let capturedBody: Record<string, unknown> | null = null;

		globalThis.fetch = vi.fn(async (_url, init) => {
			capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			return new Response(JSON.stringify({ sessionId: 'llama-c1', turnId: 'turn-1' }), {
				headers: { 'Content-Type': 'application/json' },
				status: 200
			});
		}) as unknown as typeof fetch;

		globalThis.EventSource = MockEventSource as unknown as typeof EventSource;

		const streamedChunks: string[] = [];
		let persistedContent: string | undefined;
		let persistedToolCalls: string | undefined;

		const runPromise = pulsarBridgeService.runTurn(
			'c1',
			[
				{ content: 'What time is it?', role: 'user' },
				{
					content: '',
					role: 'assistant',
					tool_calls: [{ function: { arguments: '{}', name: 'get_time' }, id: 'tc1', type: 'function' }]
				},
				{ content: '{"utc":"2027-01-01T00:00:00Z"}', role: 'tool', tool_call_id: 'tc1' },
				{ content: 'Now count slowly', role: 'user' }
			],
			{},
			{
				onChunk: (chunk) => streamedChunks.push(chunk),
				onComplete: (finalContent, _reasoning, _timings, toolCalls) => {
					persistedContent = finalContent;
					persistedToolCalls = toolCalls;
				},
				onReasoningChunk: () => {}
			}
		);

		// Wait a tick for EventSource to connect
		await new Promise((r) => setTimeout(r, 10));
		const es = MockEventSource.latest!;
		expect(es).not.toBeNull();

		// Emit single delta, steer_applied, batched deltas, tool_call upsert, and turn_end
		es.emit('segment_delta', { delta: 'One, two, ', kind: 'text', segmentId: 's1', turnId: 'turn-1', type: 'segment_delta' });
		es.emit('steer_applied', {
			segment: { content: 'Switch topic!', delivery: 'cut', id: 's2', timestamp: 1, type: 'steer' },
			turnId: 'turn-1',
			type: 'steer_applied'
		});
		es.emit('segment_delta_batch', {
			deltas: [
				{ delta: 'Redirected ', kind: 'text', segmentId: 's3', turnId: 'turn-1' },
				{ delta: 'answer.', kind: 'text', segmentId: 's3', turnId: 'turn-1' }
			],
			type: 'segment_delta_batch'
		});
		es.emit('segment_upsert', {
			segment: { arguments: '{}', id: 's4', name: 'get_time', status: 'done', toolCallId: 'tc2', type: 'tool_call' },
			turnId: 'turn-1',
			type: 'segment_upsert'
		});
		es.emit('turn_end', { status: 'done', turnId: 'turn-1', type: 'turn_end' });

		await runPromise;

		// Persisted finalContent MUST NOT contain **Steered:** or **Live Steer:**
		expect(persistedContent).toBeDefined();
		expect(persistedContent).not.toContain('**Steered:**');
		expect(persistedContent).not.toContain('**Live Steer:**');
		expect(persistedContent).toContain('One, two,');
		expect(persistedContent).toContain('Redirected answer.');

		// Display chunks SHOULD show the live steer divider
		expect(streamedChunks.join('')).toContain('**Live Steer:** Switch topic!');

		// Tool history was preserved in the outgoing POST /api/pulsar/turns body
		const sentMessages = (capturedBody as unknown as { messages: Array<{ role: string; tool_calls?: unknown[]; tool_call_id?: string }> }).messages;
		expect(sentMessages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))).toBe(true);
		expect(sentMessages.some((m) => m.role === 'tool' && m.tool_call_id === 'tc1')).toBe(true);

		// Observed tool calls in the turn were preserved in onComplete instead of blanked
		expect(persistedToolCalls).toContain('get_time');
	});
});
