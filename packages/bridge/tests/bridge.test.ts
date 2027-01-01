import { afterEach, describe, expect, it } from 'vitest';
import type { ModelClient, ModelStreamEvent } from '@pulsar/harness';
import { createBridgeServer, type BridgeInstance } from '../src/server.js';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				resolve();
			},
			{ once: true }
		);
	});
}

describe('Pulsar Bridge HTTP + SSE', () => {
	let bridge: BridgeInstance | null = null;

	afterEach(async () => {
		if (bridge) {
			await bridge.close();
			bridge = null;
		}
	});

	it('streams SSE events and applies live steer (cut) inside the same turn over HTTP', async () => {
		let callCount = 0;
		const mockClient: ModelClient = {
			async *stream({ signal }): AsyncIterable<ModelStreamEvent> {
				callCount++;
				if (callCount === 1) {
					for (const word of ['One ', 'Two ', 'Three ', 'Four ', 'Five ']) {
						if (signal.aborted) return;
						yield { delta: word, type: 'text' };
						await sleep(35, signal);
					}
					yield { reason: 'stop', type: 'finish' };
					return;
				}
				yield { delta: 'Steered via bridge!', type: 'text' };
				yield { reason: 'stop', type: 'finish' };
			}
		};

		bridge = await createBridgeServer({
			modelClientFactory: () => mockClient,
			port: 0
		});

		// Create session
		const createRes = await fetch(`${bridge.url}/api/sessions`, {
			body: JSON.stringify({ title: 'Bridge Test' }),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});
		expect(createRes.status).toBe(201);
		const { snapshot } = (await createRes.json()) as { snapshot: { id: string } };
		const sessionId = snapshot.id;

		// Connect SSE listener
		const sseAbort = new AbortController();
		const sseRes = await fetch(`${bridge.url}/api/sessions/${sessionId}/events`, {
			signal: sseAbort.signal
		});
		expect(sseRes.status).toBe(200);

		const receivedTypes: string[] = [];
		const reader = sseRes.body!.getReader();
		const decoder = new TextDecoder();
		let doneResolve!: () => void;
		const turnEnded = new Promise<void>((resolve) => {
			doneResolve = resolve;
		});

		const readLoop = (async () => {
			let buf = '';
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					const blocks = buf.split('\n\n');
					buf = blocks.pop() ?? '';
					for (const block of blocks) {
						const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
						if (!dataLine) continue;
						const evt = JSON.parse(dataLine.slice(5).trim()) as { type: string };
						receivedTypes.push(evt.type);
						if (evt.type === 'turn_end') {
							doneResolve();
						}
					}
				}
			} catch {
				// closed on abort
			}
		})();

		// Start prompt
		await fetch(`${bridge.url}/api/sessions/${sessionId}/prompt`, {
			body: JSON.stringify({ content: 'Count numbers' }),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});

		// Live steer mid-stream
		await sleep(50);
		await fetch(`${bridge.url}/api/sessions/${sessionId}/steer`, {
			body: JSON.stringify({ content: 'Switch to bridge reply', delivery: 'cut' }),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});

		await turnEnded;
		sseAbort.abort();
		await readLoop;

		expect(receivedTypes).toContain('snapshot');
		expect(receivedTypes).toContain('turn_start');
		expect(receivedTypes).toContain('steer_applied');
		expect(receivedTypes).toContain('turn_end');

		// Verify final session snapshot has ONE assistant turn containing the steer segment
		const finalRes = await fetch(`${bridge.url}/api/sessions/${sessionId}`);
		const finalJson = (await finalRes.json()) as {
			snapshot: { entries: Array<{ role: string; segments?: Array<{ type: string }> }> };
		};
		expect(finalJson.snapshot.entries).toHaveLength(2);
		expect(finalJson.snapshot.entries[1].segments?.map((s) => s.type)).toEqual(['text', 'steer', 'text']);
	});
});
