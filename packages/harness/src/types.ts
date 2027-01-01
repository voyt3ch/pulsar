export type InboxTarget = 'next-step' | 'next-turn';
export type SteerDelivery = 'boundary' | 'cut';

export interface InboxItem {
	id: string;
	target: InboxTarget;
	content: string;
	delivery: SteerDelivery;
	createdAt: number;
}

export interface ToolDefinition {
	type: 'function';
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface ToolCall {
	id: string;
	type: 'function';
	function: {
		name: string;
		arguments: string;
	};
}

export interface ToolResult {
	content: string;
	isError?: boolean;
}

export interface Tool {
	definition: ToolDefinition;
	execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;
}

export type ApiMessage =
	| { role: 'system' | 'user'; content: string }
	| {
			role: 'assistant';
			content?: string;
			reasoning_content?: string;
			tool_calls?: ToolCall[];
	  }
	| { role: 'tool'; tool_call_id: string; content: string };

export interface Timings {
	prompt_n?: number;
	predicted_n?: number;
	cache_n?: number;
	predicted_per_second?: number;
}

export type ModelStreamEvent =
	| { type: 'text'; delta: string }
	| { type: 'reasoning'; delta: string }
	| { type: 'tool_calls'; toolCalls: ToolCall[] }
	| { type: 'timings'; timings: Timings }
	| { type: 'finish'; reason: string };

export interface ModelClient {
	stream(request: {
		messages: ApiMessage[];
		tools?: ToolDefinition[];
		model?: string;
		temperature?: number;
		maxTokens?: number;
		signal: AbortSignal;
	}): AsyncIterable<ModelStreamEvent>;
}

export type TurnSegment =
	| { id: string; type: 'reasoning'; content: string }
	| { id: string; type: 'text'; content: string; interrupted?: boolean }
	| {
			id: string;
			type: 'tool_call';
			toolCallId: string;
			name: string;
			arguments: string;
			result?: string;
			isError?: boolean;
			status: 'running' | 'done' | 'skipped' | 'error';
	  }
	| {
			id: string;
			type: 'steer';
			content: string;
			delivery: SteerDelivery;
			timestamp: number;
	  };

export type ChatEntry =
	| {
			id: string;
			role: 'user';
			content: string;
			createdAt: number;
	  }
	| {
			id: string;
			role: 'assistant';
			segments: TurnSegment[];
			status: 'running' | 'done' | 'stopped' | 'error';
			error?: string;
			timings?: Timings;
			createdAt: number;
	  };

export interface SteerOptions {
	delivery?: SteerDelivery;
	waitForTools?: boolean;
	protectCompaction?: boolean;
	requestId?: string;
}

export interface SessionSnapshot {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	status: 'idle' | 'running';
	executingToolCallId: string | null;
	entries: ChatEntry[];
	inbox: InboxItem[];
}

export type HarnessEvent =
	| { type: 'snapshot'; snapshot: SessionSnapshot }
	| { type: 'user_message'; entry: Extract<ChatEntry, { role: 'user' }> }
	| { type: 'turn_start'; turnId: string; entry: Extract<ChatEntry, { role: 'assistant' }> }
	| { type: 'segment_delta'; turnId: string; segmentId: string; kind: 'text' | 'reasoning'; delta: string }
	| {
			type: 'segment_delta_batch';
			deltas: Array<{ turnId: string; segmentId: string; kind: 'text' | 'reasoning'; delta: string }>;
	  }
	| { type: 'segment_upsert'; turnId: string; segment: TurnSegment }
	| { type: 'steer_applied'; turnId: string; segment: Extract<TurnSegment, { type: 'steer' }> }
	| { type: 'inbox_updated'; inbox: InboxItem[] }
	| { type: 'compaction_start'; promptTokens: number; contextWindow: number }
	| { type: 'compaction_end'; summary: string; keptMessages: number }
	| { type: 'turn_end'; turnId: string; status: 'done' | 'stopped' | 'error'; timings?: Timings; error?: string };
