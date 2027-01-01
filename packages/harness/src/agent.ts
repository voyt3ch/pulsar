import { randomUUID } from 'node:crypto';
import { DurableInbox } from './inbox.js';
import type {
	ApiMessage,
	ChatEntry,
	HarnessEvent,
	InboxItem,
	ModelClient,
	SessionSnapshot,
	SteerOptions,
	Timings,
	Tool,
	ToolCall,
	TurnSegment
} from './types.js';

export interface PulsarAgentOptions {
	id?: string;
	title?: string;
	modelClient: ModelClient;
	systemPrompt?: string;
	model?: string;
	temperature?: number;
	maxTokens?: number;
	tools?: Tool[];
	maxStepsPerTurn?: number;
	contextWindow?: number;
	initialEntries?: ChatEntry[];
	initialInbox?: InboxItem[];
	onPersist?: (snapshot: SessionSnapshot) => void;
}

type EventListener = (event: HarnessEvent) => void;

function isAbortError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const name = (err as { name?: string }).name;
	return name === 'AbortError' || name === 'CanceledError';
}

/**
 * Stateful DSH-style Agent Harness implementing:
 * - Two-target durable inbox (`next-step` for steering, `next-turn` for queued follow-ups).
 * - Two-level abort signals:
 *     - `turnController` (`turnSignal`): Stop aborts the entire turn + running tools.
 *     - `attemptController` (`attemptSignal`): Live Steer (`delivery: 'cut'`) aborts ONLY the current
 *       model stream attempt, preserves partial text, drops partial tool calls, keeps the turn open,
 *       injects the steering message into the SAME assistant turn bubble, and continues immediately.
 * - `cutAfterTools` (`waitForTools: true`): when a tool is running, Live Steer lets the tool finish,
 *   keeps its result, skips remaining tool calls, and delivers the steer immediately after.
 * - `protectCompaction`: never aborts an active compaction step.
 */
export class PulsarAgent {
	readonly id: string;
	private title: string;
	private readonly createdAt: number;
	private updatedAt: number;

	private modelClient: ModelClient;
	private systemPrompt?: string;
	private model?: string;
	private temperature?: number;
	private maxTokens?: number;
	private tools: Map<string, Tool> = new Map();
	private readonly maxStepsPerTurn: number;
	private contextWindow: number;
	private readonly onPersist?: (snapshot: SessionSnapshot) => void;

	private entries: ChatEntry[];
	private baseHistory: ApiMessage[] | null = null;
	private readonly inbox: DurableInbox;
	private readonly listeners = new Set<EventListener>();

	// Active turn state
	private running = false;
	private turnController: AbortController | null = null;
	private attemptController: AbortController | null = null;
	private executingToolCallId: string | null = null;
	private cutAfterTools = false;
	private isCompacting = false;
	private lastPromptTokens = 0;
	private activeTurnPromise: Promise<void> | null = null;
	private readonly seenRequestIds = new Map<string, { expiresAt: number; result: unknown }>();

	constructor(options: PulsarAgentOptions) {
		this.id = options.id ?? `sess-${randomUUID().slice(0, 8)}`;
		this.title = options.title ?? 'New chat';
		this.createdAt = Date.now();
		this.updatedAt = this.createdAt;
		this.modelClient = options.modelClient;
		this.systemPrompt = options.systemPrompt;
		this.model = options.model;
		this.temperature = options.temperature;
		this.maxTokens = options.maxTokens;
		this.maxStepsPerTurn = options.maxStepsPerTurn ?? 16;
		this.contextWindow =
			options.contextWindow ?? (Number(process.env.PULSAR_CONTEXT_WINDOW) || 524288);
		this.onPersist = options.onPersist;
		this.entries = options.initialEntries ? structuredClone(options.initialEntries) : [];
		this.inbox = new DurableInbox(options.initialInbox ?? []);

		for (const tool of options.tools ?? []) {
			this.tools.set(tool.definition.function.name, tool);
		}
	}

	updateConfig(patch: {
		modelClient?: ModelClient;
		systemPrompt?: string;
		model?: string;
		temperature?: number;
		maxTokens?: number;
		tools?: Tool[];
		title?: string;
	}): void {
		if (patch.modelClient) this.modelClient = patch.modelClient;
		if (patch.systemPrompt !== undefined) this.systemPrompt = patch.systemPrompt;
		if (patch.model !== undefined) this.model = patch.model;
		if (patch.temperature !== undefined) this.temperature = patch.temperature;
		if (patch.maxTokens !== undefined) this.maxTokens = patch.maxTokens;
		if (patch.title !== undefined) this.title = patch.title;
		if (patch.tools) {
			this.tools.clear();
			for (const t of patch.tools) {
				this.tools.set(t.definition.function.name, t);
			}
		}
		this.touch();
	}

	subscribe(listener: EventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	isRunning(): boolean {
		return this.running;
	}

	snapshot(): SessionSnapshot {
		return {
			createdAt: this.createdAt,
			entries: structuredClone(this.entries),
			executingToolCallId: this.executingToolCallId,
			id: this.id,
			inbox: this.inbox.snapshot(),
			status: this.running ? 'running' : 'idle',
			title: this.title,
			updatedAt: this.updatedAt
		};
	}

	/** Wait for the current turn (and any auto-drained queued turns) to settle. Useful in tests. */
	async waitUntilIdle(): Promise<void> {
		while (this.activeTurnPromise) {
			await this.activeTurnPromise;
		}
	}

	private checkIdempotency<T>(requestId?: string): { hit: true; value: T } | { hit: false } {
		if (!requestId) return { hit: false };
		const now = Date.now();
		for (const [key, entry] of this.seenRequestIds) {
			if (entry.expiresAt <= now) this.seenRequestIds.delete(key);
		}
		const existing = this.seenRequestIds.get(requestId);
		if (existing && existing.expiresAt > now) {
			return { hit: true, value: existing.result as T };
		}
		return { hit: false };
	}

	private recordIdempotency(requestId: string | undefined, result: unknown): void {
		if (!requestId) return;
		this.seenRequestIds.set(requestId, {
			expiresAt: Date.now() + 10 * 60 * 1000,
			result
		});
	}

	/**
	 * Send a normal user prompt when idle.
	 * If a turn is already running, falls back to queueing as `next-turn`.
	 */
	prompt(
		content: string,
		requestId?: string
	): { accepted: true; mode: 'started' | 'queued'; inboxItem?: InboxItem } {
		const cached = this.checkIdempotency<{ accepted: true; mode: 'started' | 'queued'; inboxItem?: InboxItem }>(
			requestId
		);
		if (cached.hit) return cached.value;

		const trimmed = content.trim();
		if (!trimmed) {
			throw new Error('Prompt content cannot be empty');
		}

		let result: { accepted: true; mode: 'started' | 'queued'; inboxItem?: InboxItem };
		if (this.running) {
			const item = this.queue(trimmed);
			result = { accepted: true, inboxItem: item, mode: 'queued' };
		} else {
			this.startTurn(trimmed);
			result = { accepted: true, mode: 'started' };
		}

		this.recordIdempotency(requestId, result);
		return result;
	}

	/**
	 * Steer an active turn via the `next-step` inbox.
	 * - `delivery: 'boundary'` (Strata "Send a live message"): waits for the current model/tool step
	 *   to finish, then injects into the SAME assistant turn and continues.
	 * - `delivery: 'cut'` (Strata #4004 Live Steer): aborts ONLY `attemptSignal` immediately if
	 *   streaming text (preserving partial text, dropping partial tool calls), or sets `cutAfterTools`
	 *   if a tool is currently running and `waitForTools !== false`.
	 * If idle, starts a normal turn immediately.
	 */
	steer(content: string, options: SteerOptions = {}): { mode: 'started' | 'steered'; inboxItem?: InboxItem } {
		const cached = this.checkIdempotency<{ mode: 'started' | 'steered'; inboxItem?: InboxItem }>(
			options.requestId
		);
		if (cached.hit) return cached.value;

		const trimmed = content.trim();
		if (!trimmed) {
			throw new Error('Steer content cannot be empty');
		}

		if (!this.running) {
			this.startTurn(trimmed);
			const result = { mode: 'started' as const };
			this.recordIdempotency(options.requestId, result);
			return result;
		}

		const delivery = options.delivery ?? 'boundary';
		const waitForTools = options.waitForTools ?? true;
		const protectCompaction = options.protectCompaction ?? true;

		const item = this.inbox.push('next-step', trimmed, delivery);
		this.emitInbox();

		if (delivery === 'cut') {
			this.triggerCut(waitForTools, protectCompaction);
		}

		const result = { inboxItem: item, mode: 'steered' as const };
		this.recordIdempotency(options.requestId, result);
		return result;
	}

	/**
	 * Queue a follow-up message in `next-turn` (Strata "Send after the answer").
	 * Fires automatically in FIFO order once the active turn completes cleanly.
	 * If idle, starts a normal turn immediately.
	 */
	queue(content: string, requestId?: string): InboxItem | undefined {
		const cached = this.checkIdempotency<InboxItem | undefined>(requestId);
		if (cached.hit) return cached.value;

		const trimmed = content.trim();
		if (!trimmed) {
			throw new Error('Queued content cannot be empty');
		}

		if (!this.running) {
			this.startTurn(trimmed);
			this.recordIdempotency(requestId, undefined);
			return undefined;
		}

		const item = this.inbox.push('next-turn', trimmed, 'boundary');
		this.emitInbox();
		this.recordIdempotency(requestId, item);
		return item;
	}

	editInboxItem(id: string, content: string): InboxItem | null {
		const trimmed = content.trim();
		if (!trimmed) return null;
		const updated = this.inbox.update(id, trimmed);
		if (updated) this.emitInbox();
		return updated;
	}

	removeInboxItem(id: string): InboxItem | null {
		const removed = this.inbox.remove(id);
		if (removed) this.emitInbox();
		return removed;
	}

	/**
	 * Promote any pending inbox item (`next-turn` or boundary `next-step`) to immediate Live Steer (`cut`).
	 */
	promoteInboxItem(id: string, options: { waitForTools?: boolean; protectCompaction?: boolean } = {}): InboxItem | null {
		const promoted = this.inbox.promoteToLiveSteer(id);
		if (!promoted) return null;
		this.emitInbox();

		if (this.running) {
			this.triggerCut(options.waitForTools ?? true, options.protectCompaction ?? true);
		} else {
			const next = this.inbox.claimNextStep();
			this.emitInbox();
			if (next.length > 0) {
				this.startTurn(next.map((i) => i.content).join('\n\n'));
			}
		}

		return promoted;
	}

	/** Hard stop: aborts `turnSignal` (which also aborts `attemptSignal` and running tools). */
	stop(): void {
		if (!this.running) return;
		this.cutAfterTools = false;
		this.turnController?.abort(new Error('TURN_STOPPED'));
		this.attemptController?.abort(new Error('TURN_STOPPED'));
	}

	/**
	 * Start a single DSH-steerable assistant turn from an explicit OpenAI `ApiMessage[]` history
	 * (used by external UIs like llama-chat that manage their own conversation DB/branching).
	 */
	runFromMessages(
		messages: ApiMessage[],
		options: { model?: string; temperature?: number; maxTokens?: number } = {}
	): string {
		if (this.running) {
			this.stop();
		}
		this.inbox.clear();
		this.baseHistory = structuredClone(messages);
		this.entries = [];
		if (options.model !== undefined) this.model = options.model;
		if (options.temperature !== undefined) this.temperature = options.temperature;
		if (options.maxTokens !== undefined) this.maxTokens = options.maxTokens;

		const assistantEntry: Extract<ChatEntry, { role: 'assistant' }> = {
			createdAt: Date.now(),
			id: `turn-${randomUUID().slice(0, 8)}`,
			role: 'assistant',
			segments: [],
			status: 'running'
		};
		this.entries.push(assistantEntry);

		this.running = true;
		this.cutAfterTools = false;
		this.executingToolCallId = null;
		this.turnController = new AbortController();

		this.emit({
			entry: structuredClone(assistantEntry),
			turnId: assistantEntry.id,
			type: 'turn_start'
		});

		const runPromise = this.runTurnLoop(assistantEntry).finally(() => {
			if (this.activeTurnPromise === runPromise) {
				this.activeTurnPromise = null;
			}
		});
		this.activeTurnPromise = runPromise;

		return assistantEntry.id;
	}

	/**
	 * Internal test/extension hook to mark a compaction phase so `protectCompaction` can guard it.
	 */
	setCompacting(value: boolean): void {
		this.isCompacting = value;
	}

	private triggerCut(waitForTools: boolean, protectCompaction: boolean): void {
		if (protectCompaction && this.isCompacting) {
			// Leave item in `next-step`; it will be claimed right after compaction completes.
			return;
		}

		if (this.executingToolCallId !== null) {
			if (waitForTools) {
				// Let the currently running tool finish, keep its result, skip remaining tools, then deliver steer.
				this.cutAfterTools = true;
				return;
			}
			// Aggressive cut: abort the current attempt (note: tool uses turnSignal unless waitForTools is false).
			this.cutAfterTools = true;
			this.attemptController?.abort(new Error('STEER_CUT'));
			return;
		}

		// Currently streaming from the model: abort ONLY `attemptSignal` so the turn stays open.
		this.attemptController?.abort(new Error('STEER_CUT'));
	}

	private startTurn(userContent: string): void {
		if (this.entries.length === 0 && this.title === 'New chat') {
			this.title = userContent.slice(0, 60) + (userContent.length > 60 ? '…' : '');
		}

		const userEntry: Extract<ChatEntry, { role: 'user' }> = {
			content: userContent,
			createdAt: Date.now(),
			id: `msg-${randomUUID().slice(0, 8)}`,
			role: 'user'
		};
		this.entries.push(userEntry);
		this.emit({ entry: structuredClone(userEntry), type: 'user_message' });

		const assistantEntry: Extract<ChatEntry, { role: 'assistant' }> = {
			createdAt: Date.now(),
			id: `turn-${randomUUID().slice(0, 8)}`,
			role: 'assistant',
			segments: [],
			status: 'running'
		};
		this.entries.push(assistantEntry);

		this.running = true;
		this.cutAfterTools = false;
		this.executingToolCallId = null;
		this.turnController = new AbortController();

		this.emit({
			entry: structuredClone(assistantEntry),
			turnId: assistantEntry.id,
			type: 'turn_start'
		});

		const runPromise = this.runTurnLoop(assistantEntry).finally(() => {
			if (this.activeTurnPromise === runPromise) {
				this.activeTurnPromise = null;
			}
		});
		this.activeTurnPromise = runPromise;
	}

	private async runTurnLoop(turn: Extract<ChatEntry, { role: 'assistant' }>): Promise<void> {
		const turnSignal = this.turnController!.signal;
		let finalStatus: 'done' | 'stopped' | 'error' = 'done';
		let errorMessage: string | undefined;
		let lastTimings: Timings | undefined;

		try {
			for (let step = 0; step < this.maxStepsPerTurn; step++) {
				if (turnSignal.aborted) {
					finalStatus = 'stopped';
					break;
				}

				// Run automatic context compaction if prompt_n exceeded 80% of contextWindow.
				// Compaction uses `turnSignal` (never aborted by Live Steer `cut`); any steers arriving
				// during compaction remain in `next-step` and are claimed immediately after.
				if (this.lastPromptTokens > 0.8 * this.contextWindow) {
					await this.maybeCompact(turn, turnSignal);
					if (turnSignal.aborted) {
						finalStatus = 'stopped';
						break;
					}
					this.claimAndInjectSteers(turn);
				}

				// Create an attempt-level AbortController linked to turnSignal.
				const attemptController = new AbortController();
				this.attemptController = attemptController;
				const onTurnAbort = () => attemptController.abort(turnSignal.reason);
				turnSignal.addEventListener('abort', onTurnAbort, { once: true });

				let textSegment: Extract<TurnSegment, { type: 'text' }> | null = null;
				let reasoningSegment: Extract<TurnSegment, { type: 'reasoning' }> | null = null;
				let completedToolCalls: ToolCall[] = [];
				let wasCut = false;

				try {
					const messages = this.buildApiMessages();
					const toolDefs = [...this.tools.values()].map((t) => t.definition);

					for await (const event of this.modelClient.stream({
						maxTokens: this.maxTokens,
						messages,
						model: this.model,
						signal: attemptController.signal,
						temperature: this.temperature,
						tools: toolDefs.length > 0 ? toolDefs : undefined
					})) {
						if (turnSignal.aborted) {
							finalStatus = 'stopped';
							break;
						}
						if (attemptController.signal.aborted) {
							wasCut = true;
							break;
						}

						if (event.type === 'reasoning') {
							if (!reasoningSegment) {
								reasoningSegment = {
									content: '',
									id: `seg-${randomUUID().slice(0, 8)}`,
									type: 'reasoning'
								};
								turn.segments.push(reasoningSegment);
								this.emit({ segment: { ...reasoningSegment }, turnId: turn.id, type: 'segment_upsert' });
							}
							reasoningSegment.content += event.delta;
							this.emit({
								delta: event.delta,
								kind: 'reasoning',
								segmentId: reasoningSegment.id,
								turnId: turn.id,
								type: 'segment_delta'
							});
						} else if (event.type === 'text') {
							if (!textSegment) {
								textSegment = {
									content: '',
									id: `seg-${randomUUID().slice(0, 8)}`,
									type: 'text'
								};
								turn.segments.push(textSegment);
								this.emit({ segment: { ...textSegment }, turnId: turn.id, type: 'segment_upsert' });
							}
							textSegment.content += event.delta;
							this.emit({
								delta: event.delta,
								kind: 'text',
								segmentId: textSegment.id,
								turnId: turn.id,
								type: 'segment_delta'
							});
						} else if (event.type === 'tool_calls') {
							completedToolCalls = event.toolCalls;
						} else if (event.type === 'timings') {
							lastTimings = event.timings;
							if (typeof event.timings.prompt_n === 'number') {
								this.lastPromptTokens = event.timings.prompt_n;
							}
						}
					}

					// Handle silent abort exit from stream()
					if (!turnSignal.aborted && attemptController.signal.aborted) {
						wasCut = true;
					}
				} catch (err) {
					if (turnSignal.aborted) {
						finalStatus = 'stopped';
					} else if (attemptController.signal.aborted || isAbortError(err)) {
						wasCut = true;
					} else {
						throw err;
					}
				} finally {
					turnSignal.removeEventListener('abort', onTurnAbort);
					if (this.attemptController === attemptController) {
						this.attemptController = null;
					}
				}

				if (turnSignal.aborted) {
					finalStatus = 'stopped';
					break;
				}

				// If Live Steer (`delivery: 'cut'`) aborted this attempt:
				// - Preserve partial text (marked interrupted: true)
				// - Drop any partial/unexecuted tool calls
				// - Claim `next-step` inbox items and inject them directly into THIS assistant turn bubble!
				if (wasCut) {
					if (textSegment && textSegment.content.length > 0) {
						textSegment.interrupted = true;
						this.emit({ segment: { ...textSegment }, turnId: turn.id, type: 'segment_upsert' });
					}
					const claimed = this.claimAndInjectSteers(turn);
					if (claimed > 0) {
						continue;
					}
					// No steer found (e.g. removed mid-cut); finish cleanly.
					break;
				}

				// Execute tool calls if the model requested them.
				if (completedToolCalls.length > 0) {
					this.cutAfterTools = false;
					await this.executeToolCalls(turn, completedToolCalls, turnSignal);

					if (turnSignal.aborted) {
						finalStatus = 'stopped';
						break;
					}

					// Claim any `next-step` steers that arrived before or during tool execution.
					this.claimAndInjectSteers(turn);
					// Continue the loop so the model sees tool results (and any steers).
					continue;
				}

				// Step finished with no tool calls. Check if a `next-step` steer arrived (e.g. `delivery: 'boundary'`).
				const boundaryClaimed = this.claimAndInjectSteers(turn);
				if (boundaryClaimed > 0) {
					continue;
				}

				// Clean completion of this turn.
				finalStatus = 'done';
				break;
			}
		} catch (err) {
			finalStatus = 'error';
			errorMessage = err instanceof Error ? err.message : String(err);
		} finally {
			this.executingToolCallId = null;
			this.cutAfterTools = false;
			this.attemptController = null;
			this.turnController = null;
			this.running = false;

			turn.status = finalStatus;
			turn.timings = lastTimings;
			if (errorMessage) turn.error = errorMessage;
			this.touch();

			this.emit({
				error: errorMessage,
				status: finalStatus,
				timings: lastTimings,
				turnId: turn.id,
				type: 'turn_end'
			});
		}

		// Auto-drain `next-turn` inbox (FIFO) if this turn finished cleanly.
		if (finalStatus === 'done' && this.inbox.hasNextTurn()) {
			const nextItem = this.inbox.claimNextTurn();
			this.emitInbox();
			if (nextItem) {
				this.startTurn(nextItem.content);
			}
		}
	}

	private async executeToolCalls(
		turn: Extract<ChatEntry, { role: 'assistant' }>,
		toolCalls: ToolCall[],
		turnSignal: AbortSignal
	): Promise<void> {
		for (let i = 0; i < toolCalls.length; i++) {
			const tc = toolCalls[i];
			const seg: Extract<TurnSegment, { type: 'tool_call' }> = {
				arguments: tc.function.arguments,
				id: `seg-${randomUUID().slice(0, 8)}`,
				name: tc.function.name,
				status: 'running',
				toolCallId: tc.id,
				type: 'tool_call'
			};

			// If a steer cut arrived during an earlier tool, skip remaining tool calls cleanly.
			if (this.cutAfterTools || this.inbox.hasNextStep()) {
				seg.status = 'skipped';
				seg.result = 'Skipped because a live steering message was received.';
				turn.segments.push(seg);
				this.emit({ segment: { ...seg }, turnId: turn.id, type: 'segment_upsert' });
				continue;
			}

			turn.segments.push(seg);
			this.emit({ segment: { ...seg }, turnId: turn.id, type: 'segment_upsert' });

			const tool = this.tools.get(tc.function.name);
			if (!tool) {
				seg.status = 'error';
				seg.isError = true;
				seg.result = `Unknown tool: ${tc.function.name}`;
				this.emit({ segment: { ...seg }, turnId: turn.id, type: 'segment_upsert' });
				continue;
			}

			let parsedArgs: Record<string, unknown> = {};
			try {
				parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
			} catch (err) {
				seg.status = 'error';
				seg.isError = true;
				seg.result = `Invalid tool arguments JSON: ${err instanceof Error ? err.message : String(err)}`;
				this.emit({ segment: { ...seg }, turnId: turn.id, type: 'segment_upsert' });
				continue;
			}

			this.executingToolCallId = tc.id;
			try {
				const result = await tool.execute(parsedArgs, turnSignal);
				seg.status = result.isError ? 'error' : 'done';
				seg.isError = result.isError;
				seg.result = result.content;
			} catch (err) {
				seg.status = 'error';
				seg.isError = true;
				seg.result = turnSignal.aborted
					? 'Aborted by user.'
					: err instanceof Error
						? err.message
						: String(err);
			} finally {
				this.executingToolCallId = null;
				this.emit({ segment: { ...seg }, turnId: turn.id, type: 'segment_upsert' });
			}

			if (turnSignal.aborted) break;
		}
	}

	private claimAndInjectSteers(turn: Extract<ChatEntry, { role: 'assistant' }>): number {
		const claimed = this.inbox.claimNextStep();
		if (claimed.length === 0) return 0;

		this.emitInbox();

		for (const item of claimed) {
			const steerSeg: Extract<TurnSegment, { type: 'steer' }> = {
				content: item.content,
				delivery: item.delivery,
				id: `seg-${randomUUID().slice(0, 8)}`,
				timestamp: Date.now(),
				type: 'steer'
			};
			turn.segments.push(steerSeg);
			this.emit({ segment: { ...steerSeg }, turnId: turn.id, type: 'steer_applied' });
		}

		this.touch();
		return claimed.length;
	}

	/**
	 * Automatic context compaction when `lastPromptTokens > 0.8 * contextWindow`.
	 * Summarizes all non-system messages except the last 6 using the same model,
	 * replaces history with `[system?, summary, ...last6]`, and never aborts on Live Steer `cut`.
	 */
	private async maybeCompact(
		activeTurn: Extract<ChatEntry, { role: 'assistant' }>,
		turnSignal: AbortSignal
	): Promise<void> {
		const allMessages = this.buildApiMessages();
		const systemMsg = allMessages[0]?.role === 'system' ? allMessages[0] : null;
		const bodyMessages = systemMsg ? allMessages.slice(1) : allMessages;

		// Only compact if there are more than 6 non-system messages
		if (bodyMessages.length <= 6) {
			this.lastPromptTokens = 0;
			return;
		}

		const toSummarize = bodyMessages.slice(0, -6);
		const keptTail = bodyMessages.slice(-6);

		this.isCompacting = true;
		this.emit({
			contextWindow: this.contextWindow,
			promptTokens: this.lastPromptTokens,
			type: 'compaction_start'
		});

		let summary = '';
		try {
			const compactionRequest: ApiMessage[] = [
				...toSummarize,
				{
					content:
						'Summarize the conversation above concisely, preserving key facts, decisions, tool results, and user preferences.',
					role: 'user'
				}
			];

			for await (const event of this.modelClient.stream({
				maxTokens: 512,
				messages: compactionRequest,
				model: this.model,
				signal: turnSignal,
				temperature: 0.2
			})) {
				if (turnSignal.aborted) return;
				if (event.type === 'text') {
					summary += event.delta;
				}
			}

			if (turnSignal.aborted) return;

			const compactedHistory: ApiMessage[] = [];
			if (systemMsg) compactedHistory.push(systemMsg);
			compactedHistory.push({
				content: `[Conversation summary]\n${summary.trim() || 'Earlier conversation compacted.'}`,
				role: 'assistant'
			});
			compactedHistory.push(...keptTail);

			this.baseHistory = compactedHistory;
			// Keep only the active turn in entries so future buildApiMessages() uses compacted baseHistory + activeTurn
			this.entries = [activeTurn];
			this.lastPromptTokens = 0;
			this.touch();

			this.emit({
				keptMessages: keptTail.length,
				summary: summary.trim(),
				type: 'compaction_end'
			});
		} finally {
			this.isCompacting = false;
		}
	}

	/**
	 * Serialize the session's `ChatEntry[]` into an OpenAI-compatible `ApiMessage[]` transcript.
	 * Preserves append-only prefix structure so llama-server's KV cache (`cache_prompt: true`) hits
	 * across live steers without re-evaluating earlier turns.
	 */
	buildApiMessages(): ApiMessage[] {
		const messages: ApiMessage[] = [];

		if (this.baseHistory) {
			messages.push(...structuredClone(this.baseHistory));
		} else if (this.systemPrompt?.trim()) {
			messages.push({ content: this.systemPrompt.trim(), role: 'system' });
		}

		for (const entry of this.entries) {
			if (entry.role === 'user') {
				messages.push({ content: entry.content, role: 'user' });
				continue;
			}

			// Flatten segments of an assistant turn into valid assistant / tool / user(steer) messages.
			let pendingText = '';
			let pendingReasoning = '';
			let pendingToolCalls: ToolCall[] = [];
			let pendingToolResults: Array<{ toolCallId: string; content: string }> = [];

			const flushAssistantBlock = () => {
				if (pendingText || pendingReasoning || pendingToolCalls.length > 0) {
					const msg: Extract<ApiMessage, { role: 'assistant' }> = { role: 'assistant' };
					if (pendingText || pendingToolCalls.length === 0) msg.content = pendingText;
					if (pendingReasoning) msg.reasoning_content = pendingReasoning;
					if (pendingToolCalls.length > 0) msg.tool_calls = pendingToolCalls;
					messages.push(msg);

					for (const tr of pendingToolResults) {
						messages.push({
							content: tr.content,
							role: 'tool',
							tool_call_id: tr.toolCallId
						});
					}
				}
				pendingText = '';
				pendingReasoning = '';
				pendingToolCalls = [];
				pendingToolResults = [];
			};

			for (const seg of entry.segments) {
				if (seg.type === 'reasoning') {
					pendingReasoning += seg.content;
				} else if (seg.type === 'text') {
					if (pendingToolCalls.length > 0) {
						flushAssistantBlock();
					}
					pendingText += seg.content;
				} else if (seg.type === 'tool_call') {
					pendingToolCalls.push({
						function: { arguments: seg.arguments, name: seg.name },
						id: seg.toolCallId,
						type: 'function'
					});
					pendingToolResults.push({
						content: seg.result ?? '',
						toolCallId: seg.toolCallId
					});
				} else if (seg.type === 'steer') {
					flushAssistantBlock();
					messages.push({
						content: seg.content,
						role: 'user'
					});
				}
			}

			flushAssistantBlock();
		}

		return messages;
	}

	private emitInbox(): void {
		this.touch();
		this.emit({ inbox: this.inbox.snapshot(), type: 'inbox_updated' });
	}

	private touch(): void {
		this.updatedAt = Date.now();
		this.onPersist?.(this.snapshot());
	}

	private emit(event: HarnessEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Isolate listener errors from harness loop
			}
		}
	}
}
