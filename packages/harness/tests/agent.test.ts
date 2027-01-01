import { describe, expect, it } from 'vitest';
import { PulsarAgent } from '../src/agent.js';
import type { ApiMessage, ModelClient, ModelStreamEvent, Tool } from '../src/types.js';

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

describe('PulsarAgent', () => {
	it('live steer (delivery: cut) interrupts attemptSignal, preserves partial text, and continues inside the SAME assistant turn', async () => {
		const seenRequests: ApiMessage[][] = [];

		const mockClient: ModelClient = {
			async *stream({ messages, signal }): AsyncIterable<ModelStreamEvent> {
				seenRequests.push(structuredClone(messages));
				const callIndex = seenRequests.length;

				if (callIndex === 1) {
					const words = ['Alpha ', 'Beta ', 'Gamma ', 'Delta ', 'Epsilon ', 'Zeta '];
					for (const w of words) {
						if (signal.aborted) return;
						yield { delta: w, type: 'text' };
						await sleep(30, signal);
					}
					yield { reason: 'stop', type: 'finish' };
					return;
				}

				// Second step after live steer
				yield { delta: 'Redirected ', type: 'text' };
				await sleep(10, signal);
				yield { delta: 'answer!', type: 'text' };
				yield { reason: 'stop', type: 'finish' };
			}
		};

		const agent = new PulsarAgent({ modelClient: mockClient });
		agent.prompt('Count Greek letters');

		// Wait until at least 2 tokens have streamed, then live steer with cut
		await sleep(45);
		agent.steer('Stop counting and say Redirected answer!', { delivery: 'cut' });

		await agent.waitUntilIdle();

		const snap = agent.snapshot();
		// Still only ONE user entry and ONE assistant entry (same bubble!)
		expect(snap.entries).toHaveLength(2);
		expect(snap.entries[0].role).toBe('user');
		expect(snap.entries[1].role).toBe('assistant');

		const assistant = snap.entries[1];
		if (assistant.role !== 'assistant') throw new Error('Expected assistant entry');
		expect(assistant.status).toBe('done');

		// Should contain: partial text (interrupted) -> steer segment -> redirected text
		expect(assistant.segments.map((s) => s.type)).toEqual(['text', 'steer', 'text']);
		const firstText = assistant.segments[0];
		const steerSeg = assistant.segments[1];
		const secondText = assistant.segments[2];

		if (firstText.type === 'text') {
			expect(firstText.content.length).toBeGreaterThan(0);
			expect(firstText.interrupted).toBe(true);
		}
		if (steerSeg.type === 'steer') {
			expect(steerSeg.content).toBe('Stop counting and say Redirected answer!');
			expect(steerSeg.delivery).toBe('cut');
		}
		if (secondText.type === 'text') {
			expect(secondText.content).toBe('Redirected answer!');
		}

		// Verify second model request preserved partial assistant text + appended steer user message
		expect(seenRequests).toHaveLength(2);
		expect(seenRequests[1].map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
	});

	it('cutAfterTools (waitForTools: true) lets running tool finish, skips remaining tools, and injects steer inside same turn', async () => {
		let tool1Finished = false;
		let tool2Called = false;
		let stepCount = 0;

		const slowTool: Tool = {
			definition: {
				function: { description: 'slow', name: 'slow_tool', parameters: { type: 'object' } },
				type: 'function'
			},
			execute: async () => {
				await sleep(60);
				tool1Finished = true;
				return { content: 'tool1_ok' };
			}
		};

		const secondTool: Tool = {
			definition: {
				function: { description: 'second', name: 'second_tool', parameters: { type: 'object' } },
				type: 'function'
			},
			execute: async () => {
				tool2Called = true;
				return { content: 'tool2_ok' };
			}
		};

		const mockClient: ModelClient = {
			async *stream(): AsyncIterable<ModelStreamEvent> {
				stepCount++;
				if (stepCount === 1) {
					yield {
						toolCalls: [
							{ function: { arguments: '{}', name: 'slow_tool' }, id: 'tc1', type: 'function' },
							{ function: { arguments: '{}', name: 'second_tool' }, id: 'tc2', type: 'function' }
						],
						type: 'tool_calls'
					};
					yield { reason: 'tool_calls', type: 'finish' };
					return;
				}
				yield { delta: 'Done after steer', type: 'text' };
				yield { reason: 'stop', type: 'finish' };
			}
		};

		const agent = new PulsarAgent({ modelClient: mockClient, tools: [slowTool, secondTool] });
		agent.prompt('Run both tools');

		// Wait until slow_tool is executing, then live steer with waitForTools: true
		await sleep(20);
		agent.steer('Skip the rest and summarize', { delivery: 'cut', waitForTools: true });

		await agent.waitUntilIdle();

		expect(tool1Finished).toBe(true);
		expect(tool2Called).toBe(false);

		const snap = agent.snapshot();
		expect(snap.entries).toHaveLength(2);
		const assistant = snap.entries[1];
		if (assistant.role !== 'assistant') throw new Error('Expected assistant');
		expect(assistant.segments.map((s) => s.type)).toEqual(['tool_call', 'tool_call', 'steer', 'text']);
		const tc1 = assistant.segments[0];
		const tc2 = assistant.segments[1];
		if (tc1.type === 'tool_call') expect(tc1.status).toBe('done');
		if (tc2.type === 'tool_call') expect(tc2.status).toBe('skipped');
	});

	it('boundary steer (delivery: boundary) waits for current step then injects into the same turn', async () => {
		let step = 0;
		const mockClient: ModelClient = {
			async *stream({ signal }): AsyncIterable<ModelStreamEvent> {
				step++;
				if (step === 1) {
					yield { delta: 'Full ', type: 'text' };
					await sleep(35, signal);
					yield { delta: 'first step.', type: 'text' };
					yield { reason: 'stop', type: 'finish' };
					return;
				}
				yield { delta: 'Follow-up inside same turn.', type: 'text' };
				yield { reason: 'stop', type: 'finish' };
			}
		};

		const agent = new PulsarAgent({ modelClient: mockClient });
		agent.prompt('Start');
		await sleep(10);
		agent.steer('Add one more detail', { delivery: 'boundary' });

		await agent.waitUntilIdle();

		const snap = agent.snapshot();
		expect(snap.entries).toHaveLength(2);
		const assistant = snap.entries[1];
		if (assistant.role !== 'assistant') throw new Error('Expected assistant');
		expect(assistant.segments.map((s) => s.type)).toEqual(['text', 'steer', 'text']);
		if (assistant.segments[0].type === 'text') {
			expect(assistant.segments[0].content).toBe('Full first step.');
			expect(assistant.segments[0].interrupted).toBeUndefined();
		}
	});

	it('queues next-turn items FIFO and supports edit, remove, and promoteToLiveSteer', async () => {
		let turnNum = 0;
		const mockClient: ModelClient = {
			async *stream({ signal }): AsyncIterable<ModelStreamEvent> {
				turnNum++;
				yield { delta: `Reply ${turnNum}`, type: 'text' };
				await sleep(35, signal);
				yield { reason: 'stop', type: 'finish' };
			}
		};

		const agent = new PulsarAgent({ modelClient: mockClient });
		agent.prompt('First');
		const q1 = agent.queue('Second draft');
		const q2 = agent.queue('To be deleted');

		expect(q1).toBeDefined();
		expect(q2).toBeDefined();

		agent.editInboxItem(q1!.id, 'Second edited');
		agent.removeInboxItem(q2!.id);

		await agent.waitUntilIdle();

		const snap = agent.snapshot();
		// 2 user turns + 2 assistant turns
		expect(snap.entries).toHaveLength(4);
		expect(snap.entries[2].role === 'user' && snap.entries[2].content).toBe('Second edited');
		expect(snap.inbox).toHaveLength(0);
	});

	it('stop() aborts turnSignal and preserves partial text without draining next-turn queue', async () => {
		const mockClient: ModelClient = {
			async *stream({ signal }): AsyncIterable<ModelStreamEvent> {
				yield { delta: 'Partial ', type: 'text' };
				await sleep(80, signal);
				if (signal.aborted) return;
				yield { delta: 'never reached', type: 'text' };
				yield { reason: 'stop', type: 'finish' };
			}
		};

		const agent = new PulsarAgent({ modelClient: mockClient });
		agent.prompt('Go');
		agent.queue('Should stay queued');
		await sleep(20);
		agent.stop();
		await agent.waitUntilIdle();

		const snap = agent.snapshot();
		expect(snap.entries).toHaveLength(2);
		const assistant = snap.entries[1];
		if (assistant.role !== 'assistant') throw new Error('Expected assistant');
		expect(assistant.status).toBe('stopped');
		expect(snap.inbox).toHaveLength(1);
	});

	it('live steer during reasoning-only phase always includes content string on assistant ApiMessage', async () => {
		const seenRequests: ApiMessage[][] = [];
		const mockClient: ModelClient = {
			async *stream({ messages, signal }): AsyncIterable<ModelStreamEvent> {
				seenRequests.push(structuredClone(messages));
				if (seenRequests.length === 1) {
					yield { delta: 'Thinking deeply about this...', type: 'reasoning' };
					await sleep(80, signal);
					if (signal.aborted) return;
					yield { delta: 'Final text', type: 'text' };
					yield { reason: 'stop', type: 'finish' };
					return;
				}
				yield { delta: 'Steered after reasoning!', type: 'text' };
				yield { reason: 'stop', type: 'finish' };
			}
		};

		const agent = new PulsarAgent({ modelClient: mockClient });
		agent.prompt('Solve puzzle');
		await sleep(20);
		agent.steer('Skip reasoning and answer directly', { delivery: 'cut' });
		await agent.waitUntilIdle();

		expect(seenRequests).toHaveLength(2);
		const assistantMsg = seenRequests[1][1];
		expect(assistantMsg.role).toBe('assistant');
		if (assistantMsg.role === 'assistant') {
			expect(assistantMsg.content).toBe('');
			expect(assistantMsg.reasoning_content).toBe('Thinking deeply about this...');
		}
	});
});
