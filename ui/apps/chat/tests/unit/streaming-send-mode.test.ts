import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/services/database.service.ts', () => ({
	DatabaseService: {
		createMessageBranch: vi.fn(),
		getConversation: vi.fn(),
		getConversationMessages: vi.fn(),
		updateConversation: vi.fn(),
		updateCurrentNode: vi.fn(),
		updateMessage: vi.fn()
	}
}));

import {
	SETTING_CONFIG_DEFAULT,
	SETTINGS_KEYS,
	settingsAdvancedSections
} from '#lib/constants/index.ts';
import { StreamingSendMode } from '#lib/enums/index.ts';
import { ChatService } from '#lib/services/chat.service.ts';
import { DatabaseService } from '#lib/services/database.service.ts';
import { AgenticGates } from '#lib/stores/agentic/gates.svelte.ts';
import { agenticStore } from '#lib/stores/agentic/index.svelte.ts';
import { draftMessagesStore } from '#lib/stores/chat/drafts.svelte.ts';
import { chatStore } from '#lib/stores/chat/index.svelte.ts';
import { conversationsStore } from '#lib/stores/conversations/index.svelte.ts';
import { settingsStore } from '#lib/stores/settings/index.svelte.ts';

async function openConversation(id: string) {
	vi.mocked(DatabaseService.getConversation).mockResolvedValue({
		currNode: null,
		id,
		lastModified: 1000,
		name: id
	});
	vi.mocked(DatabaseService.getConversationMessages).mockResolvedValue([]);

	expect(await conversationsStore.loadConversation(id)).toBe(true);
}

beforeEach(() => {
	vi.restoreAllMocks();
	chatStore.clearPendingMessage('conv-1');
	agenticStore.clearSteeringMessage('conv-1');
	draftMessagesStore.clearDraftMessage('conv-1');
	draftMessagesStore.takeReturnedMessage('conv-1');
	settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.STEER);
	vi.spyOn(ChatService, 'cancelServerStream').mockResolvedValue();
});

describe('streaming send mode settings', () => {
	it('defaults to Steer after step and appears in the Chat > While generating group', () => {
		expect(SETTING_CONFIG_DEFAULT[SETTINGS_KEYS.STREAMING_SEND_MODE]).toBe(StreamingSendMode.STEER);

		const sections = settingsAdvancedSections(true);
		const chatSection = sections.find((s) => s.slug === 'chat');
		const whileGenerating = chatSection?.groups.find((g) => g.title === 'While generating');

		expect(whileGenerating?.fields.some((f) => f.key === SETTINGS_KEYS.STREAMING_SEND_MODE)).toBe(
			true
		);
	});
});

describe('multi-message FIFO queue & steering modes', () => {
	it('preserves multiple queued steering messages in FIFO order without overwriting', () => {
		agenticStore.injectSteeringMessage('conv-1', 'first');
		agenticStore.injectSteeringMessage('conv-1', 'second');
		agenticStore.injectSteeringMessage('conv-1', 'third');

		expect(agenticStore.getPendingSteeringMessages('conv-1').map((m) => m.content)).toEqual([
			'first',
			'second',
			'third'
		]);

		expect(agenticStore.consumePendingSteeringMessage('conv-1')?.content).toBe('first');
		expect(agenticStore.consumePendingSteeringMessage('conv-1')?.content).toBe('second');
		expect(agenticStore.consumePendingSteeringMessage('conv-1')?.content).toBe('third');
		expect(agenticStore.consumePendingSteeringMessage('conv-1')).toBeNull();
	});

	it('updates, removes, and promotes individual queued messages without losing others', async () => {
		await openConversation('conv-1');
		const abortSpy = vi.spyOn(chatStore, 'abortCurrentFlow').mockResolvedValue();

		chatStore.injectPendingMessage('conv-1', 'one');
		chatStore.injectPendingMessage('conv-1', 'two');
		chatStore.injectPendingMessage('conv-1', 'three');

		chatStore.updatePendingMessage('conv-1', 1, 'two edited');
		expect(chatStore.getPendingMessages('conv-1').map((m) => m.content)).toEqual([
			'one',
			'two edited',
			'three'
		]);

		chatStore.returnQueuedMessage('conv-1', 'pending', 0);
		expect(draftMessagesStore.takeReturnedMessage('conv-1')?.message).toBe('one');
		expect(chatStore.getPendingMessages('conv-1').map((m) => m.content)).toEqual([
			'two edited',
			'three'
		]);

		await chatStore.sendPendingMessageImmediately('conv-1', 'pending', 1);
		expect(abortSpy).toHaveBeenCalledWith('conv-1');
		expect(chatStore.getPendingMessages('conv-1').map((m) => m.content)).toEqual([
			'three',
			'two edited'
		]);
	});

	it('differentiates Queue, Steer, and Live Steer while an agentic loop is running', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'isRunning').mockReturnValue(true);
		const abortSpy = vi.spyOn(chatStore, 'abortCurrentFlow').mockResolvedValue();

		// Queue mode: waits for full run, does not interrupt loop
		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.QUEUE);
		await chatStore.sendMessage('wait until done');
		expect(agenticStore.shouldInterruptLoop('conv-1')).toBe(false);
		expect(abortSpy).not.toHaveBeenCalled();

		// Steer mode: interrupts loop at next safe turn boundary, does not abort mid-stream
		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.STEER);
		await chatStore.sendMessage('steer after step');
		expect(agenticStore.shouldInterruptLoop('conv-1')).toBe(true);
		expect(abortSpy).not.toHaveBeenCalled();

		// Live Steer override: prepends to front and aborts current flow immediately
		await chatStore.sendMessage('urgent redirect', undefined, {
			streamingMode: StreamingSendMode.LIVE_STEER
		});
		expect(abortSpy).toHaveBeenCalledWith('conv-1');
		expect(agenticStore.getPendingSteeringMessages('conv-1').map((m) => m.content)).toEqual([
			'urgent redirect',
			'wait until done',
			'steer after step'
		]);
	});

	it('supports Live Steer during non-agentic streaming by prepending and aborting immediately', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'isRunning').mockReturnValue(false);
		vi.spyOn(chatStore, 'isChatLoadingInternal').mockReturnValue(true);
		const abortSpy = vi.spyOn(chatStore, 'abortCurrentFlow').mockResolvedValue();

		// Default Steer/Queue mode queues without aborting
		await chatStore.sendMessage('queued follow-up');
		expect(abortSpy).not.toHaveBeenCalled();

		// Live Steer prepends and aborts immediately
		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.LIVE_STEER);
		await chatStore.sendMessage('interrupt now');
		expect(abortSpy).toHaveBeenCalledWith('conv-1');
		expect(chatStore.getPendingMessages('conv-1').map((m) => m.content)).toEqual([
			'interrupt now',
			'queued follow-up'
		]);
	});

	it('preserves remaining queued messages across agentic runs in clearRunGates without interrupting the new run', () => {
		const gates = new AgenticGates();

		gates.injectSteeringMessage('conv-1', 'first', undefined, { interruptsLoop: true });
		gates.injectSteeringMessage('conv-1', 'second', undefined, { interruptsLoop: true });

		expect(gates.consumePendingSteeringMessage('conv-1')?.content).toBe('first');
		expect(gates.shouldInterruptLoop('conv-1')).toBe(true);

		// When the next flow starts for 'first', 'second' stays queued but waits for the new run to finish
		gates.clearRunGates('conv-1');
		expect(gates.hasPendingSteeringMessage('conv-1')).toBe(true);
		expect(gates.getPendingSteeringMessageContent('conv-1')).toBe('second');
		expect(gates.shouldInterruptLoop('conv-1')).toBe(false);
	});

	it('flushes Live Steer message after silent abort exit and waits for cancelServerStream first', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'runAgenticFlow').mockResolvedValue({ handled: false });

		const events: string[] = [];

		let resolveCancel!: () => void;

		vi.spyOn(ChatService, 'cancelServerStream').mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					events.push('cancel-start');
					resolveCancel = () => {
						events.push('cancel-done');
						resolve();
					};
				})
		);

		const sendSpy = vi.spyOn(chatStore, 'sendMessage').mockImplementation(async (content) => {
			events.push(`resend:${content}`);
		});

		// Simulate ChatService.sendMessage exiting silently when abortSignal fires (no onError / onComplete)
		vi.spyOn(ChatService, 'sendMessage').mockImplementation(
			async (_messages, _options, _convId, signal) => {
				await new Promise<void>((resolve) => {
					signal?.addEventListener('abort', () => resolve(), { once: true });
				});
			}
		);

		const assistantMessage = {
			children: [],
			content: '',
			convId: 'conv-1',
			id: 'assistant-1',
			parent: 'user-1',
			role: 'assistant',
			timestamp: Date.now(),
			type: 'text'
		} as unknown as DatabaseMessage;
		const streamPromise = chatStore.streamChatCompletion([], assistantMessage);

		// Yield so streamChatCompletion registers its AbortController and enters ChatService.sendMessage
		await Promise.resolve();

		chatStore.prependPendingMessage('conv-1', 'live steer now');
		const abortPromise = chatStore.abortCurrentFlow('conv-1');

		await abortPromise;
		// Resend must not happen until cancelServerStream completes
		await Promise.resolve();
		expect(events).toEqual(['cancel-start']);
		expect(sendSpy).not.toHaveBeenCalled();

		resolveCancel();
		await streamPromise;

		expect(events).toEqual(['cancel-start', 'cancel-done', 'resend:live steer now']);
		expect(sendSpy).toHaveBeenCalledWith('live steer now', undefined);
		expect(chatStore.hasPendingMessage('conv-1')).toBe(false);
	});

	it('respects WAIT mode while generating by refusing to queue or abort', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'isRunning').mockReturnValue(true);
		const abortSpy = vi.spyOn(chatStore, 'abortCurrentFlow').mockResolvedValue();

		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.WAIT);
		await chatStore.sendMessage('hold on');

		expect(abortSpy).not.toHaveBeenCalled();
		expect(agenticStore.hasPendingSteeringMessage('conv-1')).toBe(false);
		expect(chatStore.hasPendingMessage('conv-1')).toBe(false);
	});

	it('lets running tools finish on Live Steer when liveSteerWaitForTools is enabled (cutAfterTools)', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'isRunning').mockReturnValue(true);
		vi.spyOn(agenticStore, 'getExecutingToolCallId').mockReturnValue('call_123');
		const abortSpy = vi.spyOn(chatStore, 'abortCurrentFlow').mockResolvedValue();

		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.LIVE_STEER);
		settingsStore.updateConfig(SETTINGS_KEYS.LIVE_STEER_WAIT_FOR_TOOLS, true);

		await chatStore.sendMessage('after this tool');
		expect(abortSpy).not.toHaveBeenCalled();
		expect(agenticStore.shouldInterruptLoop('conv-1')).toBe(true);
		expect(agenticStore.getPendingSteeringMessageContent('conv-1')).toBe('after this tool');

		// Turning the guard off restores immediate abort even mid-tool
		settingsStore.updateConfig(SETTINGS_KEYS.LIVE_STEER_WAIT_FOR_TOOLS, false);
		await chatStore.sendMessage('abort tool now');
		expect(abortSpy).toHaveBeenCalledWith('conv-1');
		expect(agenticStore.getPendingSteeringMessageContent('conv-1')).toBe('abort tool now');
	});

	it('protects in-flight compaction on Live Steer when liveSteerProtectCompaction is enabled', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'isRunning').mockReturnValue(false);
		vi.spyOn(chatStore, 'isChatLoadingInternal').mockReturnValue(true);
		vi.spyOn(chatStore, 'isCompacting').mockReturnValue(true);
		const abortSpy = vi.spyOn(chatStore, 'abortCurrentFlow').mockResolvedValue();

		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, StreamingSendMode.LIVE_STEER);
		settingsStore.updateConfig(SETTINGS_KEYS.LIVE_STEER_PROTECT_COMPACTION, true);

		await chatStore.sendMessage('after compaction');
		expect(abortSpy).not.toHaveBeenCalled();
		expect(chatStore.getPendingMessageContent('conv-1')).toBe('after compaction');

		// Turning the guard off allows aborting compaction
		settingsStore.updateConfig(SETTINGS_KEYS.LIVE_STEER_PROTECT_COMPACTION, false);
		await chatStore.sendMessage('abort compaction now');
		expect(abortSpy).toHaveBeenCalledWith('conv-1');
		expect(chatStore.getPendingMessageContent('conv-1')).toBe('abort compaction now');
	});

	it('injects Live Steer into the same assistant turn without starting a new turn', async () => {
		await openConversation('conv-1');
		vi.spyOn(agenticStore, 'runAgenticFlow').mockResolvedValue({ handled: false });

		const sendMessageSpy = vi.spyOn(chatStore, 'sendMessage');
		const capturedRequests: unknown[][] = [];

		vi.spyOn(ChatService, 'sendMessage').mockImplementation(
			async (messages, options, _convId, signal) => {
				capturedRequests.push(messages as unknown[]);

				if (capturedRequests.length === 1) {
					options.onChunk?.('Partial reply ');
					await new Promise<void>((resolve) => {
						signal?.addEventListener('abort', () => resolve(), { once: true });
					});

					return;
				}

				options.onChunk?.('Redirected continuation.');
				await options.onComplete?.('Redirected continuation.');
			}
		);

		const assistantMessage = {
			children: [],
			content: '',
			convId: 'conv-1',
			id: 'assistant-in-turn',
			parent: 'user-1',
			role: 'assistant',
			timestamp: Date.now(),
			type: 'text'
		} as unknown as DatabaseMessage;

		conversationsStore.activeMessages = [assistantMessage];

		const streamPromise = chatStore.streamChatCompletion(
			[{ content: 'Initial prompt', role: 'user' } as unknown as DatabaseMessage],
			assistantMessage
		);

		await Promise.resolve();

		chatStore.prependPendingMessage('conv-1', 'Switch to bullet points', undefined, {
			interruptsLoop: true
		});
		await chatStore.abortCurrentFlow('conv-1');
		await streamPromise;

		// Did NOT start a second turn via chatStore.sendMessage
		expect(sendMessageSpy).not.toHaveBeenCalled();
		// Second API request received [initial user, partial assistant, steered user]
		expect(capturedRequests).toHaveLength(2);
		expect(capturedRequests[1]).toEqual([
			{ content: 'Initial prompt', role: 'user' },
			{ content: 'Partial reply ', role: 'assistant' },
			{ content: 'Switch to bullet points', role: 'user' }
		]);
		// Same assistant bubble holds the partial text, inline steer divider, and continuation
		expect(conversationsStore.activeMessages[0].content).toBe(
			'Partial reply \n\n> **Steered:** Switch to bullet points\n\nRedirected continuation.'
		);
	});

	it('injects agentic Steer / Live Steer into the same assistant bubble without starting a new turn', async () => {
		await openConversation('conv-1');

		let branchSeq = 0;

		vi.mocked(DatabaseService.createMessageBranch).mockImplementation(async (msg, parent) => ({
			...msg,
			children: [],
			id: `chained-${++branchSeq}`,
			parent: parent ?? '-1'
		}));

		const sendMessageSpy = vi.spyOn(chatStore, 'sendMessage');
		const runCalls: Array<{ flowRootMessageId?: string; messages: unknown[] }> = [];

		vi.spyOn(agenticStore, 'runAgenticFlow').mockImplementation(async (params) => {
			runCalls.push({ flowRootMessageId: params.flowRootMessageId, messages: params.messages });

			if (runCalls.length === 1) {
				params.callbacks.onChunk?.('Working on step 1...');
				agenticStore.prependSteeringMessage('conv-1', 'Focus on tests only', undefined, {
					interruptsLoop: true,
					inTurn: true
				});

				return { handled: true };
			}

			params.callbacks.onChunk?.('Switched to tests.');

			return { handled: true };
		});

		const assistantMessage = {
			children: [],
			content: '',
			convId: 'conv-1',
			id: 'assistant-agent-root',
			parent: 'user-1',
			role: 'assistant',
			timestamp: Date.now(),
			type: 'text'
		} as unknown as DatabaseMessage;

		conversationsStore.activeMessages = [assistantMessage];

		await chatStore.streamChatCompletion(
			[{ content: 'Audit the repo', role: 'user' } as unknown as DatabaseMessage],
			assistantMessage
		);

		expect(sendMessageSpy).not.toHaveBeenCalled();
		expect(runCalls).toHaveLength(2);
		expect(runCalls[0].flowRootMessageId).toBe('assistant-agent-root');
		expect(runCalls[1].flowRootMessageId).toBe('assistant-agent-root');
		expect(runCalls[1].messages).toEqual([
			{ content: 'Audit the repo', role: 'user' },
			{ content: 'Working on step 1...', role: 'assistant' },
			{ content: 'Focus on tests only', role: 'user' }
		]);
		// Text-only agentic turn stays on the exact same single assistantMessage node
		expect(conversationsStore.activeMessages).toHaveLength(1);
		expect(conversationsStore.activeMessages[0].content).toBe(
			'Working on step 1...\n\n> **Steered:** Focus on tests only\n\nSwitched to tests.'
		);
	});
});
