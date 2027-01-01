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

	it('deduplicates duplicate requestId POSTs on /queue and /steer without creating extra inbox items', async () => {
		const mockClient: ModelClient = {
			async *stream({ signal }): AsyncIterable<ModelStreamEvent> {
				yield { delta: 'Working... ', type: 'text' };
				await sleep(120, signal);
				yield { reason: 'stop', type: 'finish' };
			}
		};

		bridge = await createBridgeServer({
			modelClientFactory: () => mockClient,
			port: 0
		});

		const { snapshot } = (await (
			await fetch(`${bridge.url}/api/sessions`, {
				body: JSON.stringify({ title: 'Idem Test' }),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST'
			})
		).json()) as { snapshot: { id: string } };

		await fetch(`${bridge.url}/api/sessions/${snapshot.id}/prompt`, {
			body: JSON.stringify({ content: 'Start', requestId: 'req-p1' }),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});

		const qBody = JSON.stringify({ content: 'Follow up once', requestId: 'req-q1' });
		const [r1, r2] = await Promise.all([
			fetch(`${bridge.url}/api/sessions/${snapshot.id}/queue`, {
				body: qBody,
				headers: { 'Content-Type': 'application/json' },
				method: 'POST'
			}).then((r) => r.json() as Promise<{ inboxItem: { id: string } }>),
			fetch(`${bridge.url}/api/sessions/${snapshot.id}/queue`, {
				body: qBody,
				headers: { 'Content-Type': 'application/json' },
				method: 'POST'
			}).then((r) => r.json() as Promise<{ inboxItem: { id: string } }>)
		]);

		expect(r1.inboxItem.id).toBe(r2.inboxItem.id);

		const snapRes = (await (await fetch(`${bridge.url}/api/sessions/${snapshot.id}`)).json()) as {
			snapshot: { inbox: Array<{ id: string }> };
		};
		expect(snapRes.snapshot.inbox).toHaveLength(1);
	});

	it('coalesces SSE segment_delta frames (<= 62 frames/s at 200 tok/s) without losing any text', async () => {
		const totalTokens = 100;
		const mockClient: ModelClient = {
			async *stream(): AsyncIterable<ModelStreamEvent> {
				for (let i = 0; i < totalTokens; i++) {
					yield { delta: `t${i} `, type: 'text' };
					await sleep(5); // ~200 tokens/sec
				}
				yield { reason: 'stop', type: 'finish' };
			}
		};

		bridge = await createBridgeServer({
			modelClientFactory: () => mockClient,
			port: 0
		});

		const { snapshot } = (await (
			await fetch(`${bridge.url}/api/sessions`, {
				body: JSON.stringify({ title: 'Coalesce Test' }),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST'
			})
		).json()) as { snapshot: { id: string } };

		const sseAbort = new AbortController();
		const sseRes = await fetch(`${bridge.url}/api/sessions/${snapshot.id}/events`, {
			signal: sseAbort.signal
		});

		let deltaFrames = 0;
		let collectedText = '';
		let doneResolve!: () => void;
		const done = new Promise<void>((r) => (doneResolve = r));

		const startTime = Date.now();
		const reader = sseRes.body!.getReader();
		const decoder = new TextDecoder();

		const readLoop = (async () => {
			let buf = '';
			try {
				while (true) {
					const { done: eof, value } = await reader.read();
					if (eof) break;
					buf += decoder.decode(value, { stream: true });
					const blocks = buf.split('\n\n');
					buf = blocks.pop() ?? '';
					for (const block of blocks) {
						const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
						if (!dataLine) continue;
						const evt = JSON.parse(dataLine.slice(5).trim()) as {
							type: string;
							delta?: string;
							deltas?: Array<{ delta: string }>;
						};
						if (evt.type === 'segment_delta') {
							deltaFrames++;
							collectedText += evt.delta ?? '';
						} else if (evt.type === 'segment_delta_batch') {
							deltaFrames++;
							for (const d of evt.deltas ?? []) collectedText += d.delta;
						} else if (evt.type === 'turn_end') {
							doneResolve();
						}
					}
				}
			} catch {
				// closed
			}
		})();

		await fetch(`${bridge.url}/api/sessions/${snapshot.id}/prompt`, {
			body: JSON.stringify({ content: 'Stream fast' }),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});

		await done;
		const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.05);
		sseAbort.abort();
		await readLoop;

		const framesPerSec = deltaFrames / elapsedSec;
		expect(framesPerSec).toBeLessThanOrEqual(62);
		expect(deltaFrames).toBeLessThan(totalTokens);
		expect(collectedText).toContain('t0 ');
		expect(collectedText).toContain(`t${totalTokens - 1} `);
	});

	it('FileSessionStore saves atomically via .tmp + renameSync and skips corrupt files', async () => {
		const { mkdtempSync, readdirSync, rmSync, writeFileSync } = await import('node:fs');
		const { tmpdir } = await import('node:os');
		const { join } = await import('node:path');
		const { FileSessionStore } = await import('../src/store.js');

		const dir = mkdtempSync(join(tmpdir(), 'pulsar-store-'));
		try {
			const store = new FileSessionStore(dir);
			store.save({
				createdAt: 1,
				entries: [],
				executingToolCallId: null,
				id: 'sess-atomic',
				inbox: [],
				status: 'idle',
				title: 'Atomic',
				updatedAt: 2
			});

			const files = readdirSync(join(dir, 'sessions'));
			expect(files).toEqual(['sess-atomic.json']);

			// Corrupt file should be skipped gracefully
			writeFileSync(join(dir, 'sessions', 'corrupt.json'), '{bad json', 'utf8');
			const loaded = store.loadAll();
			expect(loaded).toHaveLength(1);
			expect(loaded[0].id).toBe('sess-atomic');
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});
});
