import type { ApiMessage, ModelClient, ModelStreamEvent, Timings, ToolCall, ToolDefinition } from './types.js';

export interface OpenAICompatibleClientOptions {
	baseUrl: string;
	apiKey?: string;
	defaultModel?: string;
	cachePrompt?: boolean;
	fetchImpl?: typeof fetch;
}

interface RawToolCallDelta {
	index?: number;
	id?: string;
	type?: 'function';
	function?: {
		name?: string;
		arguments?: string;
	};
}

interface RawStreamChunk {
	choices?: Array<{
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			tool_calls?: RawToolCallDelta[];
		};
		finish_reason?: string | null;
	}>;
	timings?: Timings;
}

/**
 * OpenAI-compatible streaming client tuned for stock `llama-server`
 * (`/v1/chat/completions` with `cache_prompt: true` so KV prefix cache is reused across steers).
 */
export class OpenAICompatibleClient implements ModelClient {
	private readonly baseUrl: string;
	private readonly apiKey?: string;
	private readonly defaultModel?: string;
	private readonly cachePrompt: boolean;
	private readonly fetchImpl: typeof fetch;

	constructor(options: OpenAICompatibleClientOptions) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, '');
		this.apiKey = options.apiKey;
		this.defaultModel = options.defaultModel;
		this.cachePrompt = options.cachePrompt ?? true;
		this.fetchImpl = options.fetchImpl ?? fetch;
	}

	async *stream(request: {
		messages: ApiMessage[];
		tools?: ToolDefinition[];
		model?: string;
		temperature?: number;
		maxTokens?: number;
		signal: AbortSignal;
	}): AsyncIterable<ModelStreamEvent> {
		if (request.signal.aborted) return;

		const body: Record<string, unknown> = {
			cache_prompt: this.cachePrompt,
			messages: request.messages,
			stream: true
		};

		const model = request.model ?? this.defaultModel;
		if (model) body.model = model;
		if (request.temperature !== undefined) body.temperature = request.temperature;
		if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
		if (request.tools && request.tools.length > 0) body.tools = request.tools;

		const headers: Record<string, string> = {
			'Content-Type': 'application/json'
		};
		if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

		const url = this.baseUrl.endsWith('/v1')
			? `${this.baseUrl}/chat/completions`
			: `${this.baseUrl}/v1/chat/completions`;

		const response = await this.fetchImpl(url, {
			body: JSON.stringify(body),
			headers,
			method: 'POST',
			signal: request.signal
		});

		if (!response.ok) {
			const detail = await response.text().catch(() => '');
			throw new Error(`llama-server HTTP ${response.status}: ${detail || response.statusText}`);
		}

		if (!response.body) {
			throw new Error('llama-server returned an empty response body');
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		const toolCallAccumulator = new Map<number, ToolCall>();
		let finishReason: string | null = null;

		const onAbort = () => {
			void reader.cancel().catch(() => {});
		};
		request.signal.addEventListener('abort', onAbort, { once: true });

		try {
			while (!request.signal.aborted) {
				let chunkResult: ReadableStreamReadResult<Uint8Array>;
				try {
					chunkResult = await reader.read();
				} catch (err) {
					if (request.signal.aborted) return;
					throw err;
				}

				if (chunkResult.done) break;
				if (request.signal.aborted) return;

				buffer += decoder.decode(chunkResult.value, { stream: true });
				const lines = buffer.split(/\r?\n/);
				buffer = lines.pop() ?? '';

				for (const rawLine of lines) {
					if (request.signal.aborted) return;
					const line = rawLine.trim();
					if (!line || line.startsWith(':')) continue;
					if (!line.startsWith('data:')) continue;

					const payload = line.slice(5).trim();
					if (payload === '[DONE]') {
						break;
					}

					let parsed: RawStreamChunk;
					try {
						parsed = JSON.parse(payload) as RawStreamChunk;
					} catch {
						continue;
					}

					if (parsed.timings) {
						yield { timings: parsed.timings, type: 'timings' };
					}

					const choice = parsed.choices?.[0];
					if (!choice) continue;

					const delta = choice.delta;
					if (delta?.reasoning_content) {
						yield { delta: delta.reasoning_content, type: 'reasoning' };
					}
					if (delta?.content) {
						yield { delta: delta.content, type: 'text' };
					}
					if (delta?.tool_calls) {
						for (const tc of delta.tool_calls) {
							const idx = tc.index ?? 0;
							const existing = toolCallAccumulator.get(idx) ?? {
								function: { arguments: '', name: '' },
								id: tc.id ?? `call_${idx}`,
								type: 'function' as const
							};
							if (tc.id) existing.id = tc.id;
							if (tc.function?.name) existing.function.name += tc.function.name;
							if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
							toolCallAccumulator.set(idx, existing);
						}
					}

					if (choice.finish_reason) {
						finishReason = choice.finish_reason;
					}
				}
			}

			if (request.signal.aborted) return;

			if (toolCallAccumulator.size > 0) {
				const toolCalls = [...toolCallAccumulator.entries()]
					.sort((a, b) => a[0] - b[0])
					.map(([, tc]) => tc);
				yield { toolCalls, type: 'tool_calls' };
			}

			yield { reason: finishReason ?? 'stop', type: 'finish' };
		} finally {
			request.signal.removeEventListener('abort', onAbort);
			try {
				reader.releaseLock();
			} catch {
				// ignore if already locked/released
			}
		}
	}
}
