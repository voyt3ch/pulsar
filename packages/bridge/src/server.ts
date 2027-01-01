import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
	createBuiltinTools,
	OpenAICompatibleClient,
	PulsarAgent,
	type HarnessEvent,
	type ModelClient,
	type SessionSnapshot,
	type SteerDelivery
} from '@pulsar/harness';
import { FileSessionStore, MemorySessionStore, type SessionStore } from './store.js';

export interface BridgeConfig {
	llamaServerUrl: string;
	apiKey?: string;
	model?: string;
	systemPrompt: string;
	temperature?: number;
	enableTools: boolean;
}

export interface BridgeServerOptions {
	port?: number;
	host?: string;
	dataDir?: string;
	store?: SessionStore;
	config?: Partial<BridgeConfig>;
	/** Optional custom ModelClient factory (primarily for tests). */
	modelClientFactory?: (config: BridgeConfig) => ModelClient;
}

export interface BridgeInstance {
	server: Server;
	port: number;
	url: string;
	close: () => Promise<void>;
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
	}
	const raw = Buffer.concat(chunks).toString('utf8').trim();
	if (!raw) return {} as T;
	return JSON.parse(raw) as T;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
		'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
		'Access-Control-Allow-Origin': '*',
		'Content-Type': 'application/json; charset=utf-8'
	});
	res.end(body);
}

function writeSseEvent(res: ServerResponse, event: HarnessEvent): void {
	res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export async function createBridgeServer(options: BridgeServerOptions = {}): Promise<BridgeInstance> {
	const envTools = process.env.PULSAR_ENABLE_TOOLS === '1' || process.env.PULSAR_ENABLE_TOOLS === 'true';
	const config: BridgeConfig = {
		apiKey: options.config?.apiKey ?? process.env.LLAMA_API_KEY,
		enableTools: options.config?.enableTools ?? envTools,
		llamaServerUrl: options.config?.llamaServerUrl ?? process.env.LLAMA_SERVER_URL ?? 'http://127.0.0.1:8080',
		model: options.config?.model ?? process.env.LLAMA_MODEL,
		systemPrompt: options.config?.systemPrompt ?? '',
		temperature: options.config?.temperature
	};

	const idempotencyCache = new Map<string, { expiresAt: number; payload: unknown }>();
	const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

	const getCachedIdempotent = (key: string | undefined): { hit: true; payload: unknown } | { hit: false } => {
		if (!key) return { hit: false };
		const now = Date.now();
		for (const [k, v] of idempotencyCache) {
			if (v.expiresAt <= now) idempotencyCache.delete(k);
		}
		const found = idempotencyCache.get(key);
		if (found && found.expiresAt > now) {
			return { hit: true, payload: found.payload };
		}
		return { hit: false };
	};

	const setCachedIdempotent = (key: string | undefined, payload: unknown): void => {
		if (!key) return;
		idempotencyCache.set(key, { expiresAt: Date.now() + IDEMPOTENCY_TTL_MS, payload });
	};

	const store: SessionStore =
		options.store ?? (options.dataDir ? new FileSessionStore(options.dataDir) : new MemorySessionStore());

	const makeClient = (): ModelClient => {
		if (options.modelClientFactory) {
			return options.modelClientFactory(config);
		}
		return new OpenAICompatibleClient({
			apiKey: config.apiKey,
			baseUrl: config.llamaServerUrl,
			cachePrompt: true,
			defaultModel: config.model
		});
	};

	const builtinTools = createBuiltinTools();
	const agents = new Map<string, PulsarAgent>();

	const createAgent = (initial?: SessionSnapshot): PulsarAgent => {
		const agent = new PulsarAgent({
			id: initial?.id,
			initialEntries: initial?.entries,
			initialInbox: initial?.inbox,
			model: config.model,
			modelClient: makeClient(),
			onPersist: (snap) => store.save(snap),
			systemPrompt: config.systemPrompt,
			temperature: config.temperature,
			title: initial?.title,
			tools: config.enableTools ? builtinTools : []
		});
		agents.set(agent.id, agent);
		if (!initial) {
			store.save(agent.snapshot());
		}
		return agent;
	};

	// Hydrate persisted sessions
	for (const snap of store.loadAll()) {
		createAgent(snap);
	}

	const syncAgentsConfig = () => {
		const client = makeClient();
		const tools = config.enableTools ? builtinTools : [];
		for (const agent of agents.values()) {
			agent.updateConfig({
				model: config.model,
				modelClient: client,
				systemPrompt: config.systemPrompt,
				temperature: config.temperature,
				tools
			});
		}
	};

	const sseConnections = new Set<ServerResponse>();

	const server = createServer(async (req, res) => {
		if (req.method === 'OPTIONS') {
			res.writeHead(204, {
				'Access-Control-Allow-Headers': 'Content-Type, Authorization',
				'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
				'Access-Control-Allow-Origin': '*'
			});
			res.end();
			return;
		}

		const urlObj = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
		const pathname = urlObj.pathname.replace(/^\/api\/pulsar(?=\/|$)/, '/api');
		const method = req.method ?? 'GET';

		try {
			// GET /api/health
			if (method === 'GET' && pathname === '/api/health') {
				let llamaOk = false;
				let models: string[] = [];
				try {
					const base = config.llamaServerUrl.replace(/\/+$/, '');
					const modelsUrl = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
					const ctrl = new AbortController();
					const timer = setTimeout(() => ctrl.abort(), 1500);
					const r = await fetch(modelsUrl, { signal: ctrl.signal });
					clearTimeout(timer);
					if (r.ok) {
						llamaOk = true;
						const data = (await r.json()) as { data?: Array<{ id?: string }> };
						models = (data.data ?? []).map((m) => m.id ?? '').filter(Boolean);
					}
				} catch {
					llamaOk = false;
				}
				sendJson(res, 200, {
					llamaOk,
					llamaServerUrl: config.llamaServerUrl,
					models,
					ok: true,
					sessions: agents.size
				});
				return;
			}

			// GET /api/config
			if (method === 'GET' && pathname === '/api/config') {
				sendJson(res, 200, {
					enableTools: config.enableTools,
					llamaServerUrl: config.llamaServerUrl,
					model: config.model ?? '',
					systemPrompt: config.systemPrompt,
					temperature: config.temperature ?? null
				});
				return;
			}

			// PATCH /api/config
			if (method === 'PATCH' && pathname === '/api/config') {
				const body = await readJsonBody<Partial<BridgeConfig>>(req);
				if (typeof body.llamaServerUrl === 'string' && body.llamaServerUrl.trim()) {
					config.llamaServerUrl = body.llamaServerUrl.trim();
				}
				if (typeof body.systemPrompt === 'string') {
					config.systemPrompt = body.systemPrompt;
				}
				if (typeof body.enableTools === 'boolean') {
					config.enableTools = body.enableTools;
				}
				if (typeof body.model === 'string') {
					config.model = body.model.trim() || undefined;
				}
				if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
					config.temperature = body.temperature;
				}
				syncAgentsConfig();
				sendJson(res, 200, {
					enableTools: config.enableTools,
					llamaServerUrl: config.llamaServerUrl,
					model: config.model ?? '',
					systemPrompt: config.systemPrompt,
					temperature: config.temperature ?? null
				});
				return;
			}

			// GET /api/sessions
			if (method === 'GET' && pathname === '/api/sessions') {
				const list = [...agents.values()]
					.map((a) => {
						const s = a.snapshot();
						return {
							createdAt: s.createdAt,
							id: s.id,
							inboxCount: s.inbox.length,
							messageCount: s.entries.length,
							status: s.status,
							title: s.title,
							updatedAt: s.updatedAt
						};
					})
					.sort((a, b) => b.updatedAt - a.updatedAt);
				sendJson(res, 200, { sessions: list });
				return;
			}

			// POST /api/sessions
			if (method === 'POST' && pathname === '/api/sessions') {
				const body = await readJsonBody<{ title?: string }>(req);
				const agent = createAgent();
				if (body.title?.trim()) {
					agent.updateConfig({ title: body.title.trim() });
				}
				sendJson(res, 201, { snapshot: agent.snapshot() });
				return;
			}

			// POST /api/turns — start a DSH-steerable turn from an explicit ApiMessage[] history (e.g. llama-chat)
			if (method === 'POST' && pathname === '/api/turns') {
				const body = await readJsonBody<{
					sessionId?: string;
					messages?: import('@pulsar/harness').ApiMessage[];
					model?: string;
					temperature?: number;
					maxTokens?: number;
				}>(req);
				if (!Array.isArray(body.messages) || body.messages.length === 0) {
					sendJson(res, 400, { error: 'messages array is required' });
					return;
				}
				let agent = body.sessionId ? agents.get(body.sessionId) : undefined;
				if (!agent) {
					agent = createAgent(
						body.sessionId
							? {
									createdAt: Date.now(),
									entries: [],
									executingToolCallId: null,
									id: body.sessionId,
									inbox: [],
									status: 'idle',
									title: 'Llama Chat',
									updatedAt: Date.now()
								}
							: undefined
					);
				}
				const turnId = agent.runFromMessages(body.messages, {
					maxTokens: body.maxTokens,
					model: body.model,
					temperature: body.temperature
				});
				sendJson(res, 200, { sessionId: agent.id, turnId });
				return;
			}

			// Session-scoped routes: /api/sessions/:id/...
			const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
			if (sessionMatch) {
				const sessionId = decodeURIComponent(sessionMatch[1]);
				const subPath = sessionMatch[2] ?? '';
				const agent = agents.get(sessionId);

				if (!agent) {
					sendJson(res, 404, { error: `Session not found: ${sessionId}` });
					return;
				}

				// GET /api/sessions/:id
				if (method === 'GET' && subPath === '') {
					sendJson(res, 200, { snapshot: agent.snapshot() });
					return;
				}

				// DELETE /api/sessions/:id
				if (method === 'DELETE' && subPath === '') {
					agent.stop();
					agents.delete(sessionId);
					store.delete(sessionId);
					sendJson(res, 200, { deleted: true, id: sessionId });
					return;
				}

				// GET /api/sessions/:id/events (SSE with 16ms / 4-token delta coalescing)
				if (method === 'GET' && subPath === 'events') {
					res.writeHead(200, {
						'Access-Control-Allow-Origin': '*',
						'Cache-Control': 'no-cache, no-transform',
						Connection: 'keep-alive',
						'Content-Type': 'text/event-stream; charset=utf-8'
					});
					res.flushHeaders?.();
					sseConnections.add(res);

					type DeltaItem = { turnId: string; segmentId: string; kind: 'text' | 'reasoning'; delta: string };
					let deltaBuffer: DeltaItem[] = [];
					let deltaCount = 0;
					let flushTimer: ReturnType<typeof setTimeout> | null = null;

					const flushDeltas = () => {
						if (flushTimer) {
							clearTimeout(flushTimer);
							flushTimer = null;
						}
						if (deltaBuffer.length === 0 || res.writableEnded) {
							deltaBuffer = [];
							deltaCount = 0;
							return;
						}
						const batch = deltaBuffer;
						deltaBuffer = [];
						deltaCount = 0;

						if (batch.length === 1) {
							writeSseEvent(res, { ...batch[0], type: 'segment_delta' });
						} else {
							writeSseEvent(res, { deltas: batch, type: 'segment_delta_batch' });
						}
					};

					// Immediately push full session snapshot so reloads reattach cleanly
					writeSseEvent(res, { snapshot: agent.snapshot(), type: 'snapshot' });

					const unsubscribe = agent.subscribe((event) => {
						if (res.writableEnded) return;

						if (event.type === 'segment_delta') {
							const last = deltaBuffer[deltaBuffer.length - 1];
							if (
								last &&
								last.turnId === event.turnId &&
								last.segmentId === event.segmentId &&
								last.kind === event.kind
							) {
								last.delta += event.delta;
							} else {
								deltaBuffer.push({
									delta: event.delta,
									kind: event.kind,
									segmentId: event.segmentId,
									turnId: event.turnId
								});
							}
							deltaCount++;

							if (deltaCount >= 4) {
								flushDeltas();
							} else if (!flushTimer) {
								flushTimer = setTimeout(flushDeltas, 16);
							}
							return;
						}

						// Control events always drain buffered deltas first, then emit immediately
						flushDeltas();
						writeSseEvent(res, event);
					});

					const heartbeat = setInterval(() => {
						if (!res.writableEnded) {
							res.write(': heartbeat\n\n');
						}
					}, 15000);

					res.on('close', () => {
						if (flushTimer) clearTimeout(flushTimer);
						clearInterval(heartbeat);
						unsubscribe();
						sseConnections.delete(res);
					});
					return;
				}

				// POST /api/sessions/:id/prompt
				if (method === 'POST' && subPath === 'prompt') {
					const body = await readJsonBody<{ content?: string; requestId?: string }>(req);
					const idemKey = body.requestId ? `${sessionId}:prompt:${body.requestId}` : undefined;
					const cached = getCachedIdempotent(idemKey);
					if (cached.hit) {
						sendJson(res, 200, cached.payload);
						return;
					}
					if (!body.content?.trim()) {
						sendJson(res, 400, { error: 'content is required' });
						return;
					}
					const result = agent.prompt(body.content, body.requestId);
					setCachedIdempotent(idemKey, result);
					sendJson(res, 200, result);
					return;
				}

				// POST /api/sessions/:id/steer
				if (method === 'POST' && subPath === 'steer') {
					const body = await readJsonBody<{
						content?: string;
						delivery?: SteerDelivery;
						waitForTools?: boolean;
						protectCompaction?: boolean;
						requestId?: string;
					}>(req);
					const idemKey = body.requestId ? `${sessionId}:steer:${body.requestId}` : undefined;
					const cached = getCachedIdempotent(idemKey);
					if (cached.hit) {
						sendJson(res, 200, cached.payload);
						return;
					}
					if (!body.content?.trim()) {
						sendJson(res, 400, { error: 'content is required' });
						return;
					}
					const result = agent.steer(body.content, {
						delivery: body.delivery === 'cut' ? 'cut' : 'boundary',
						protectCompaction: body.protectCompaction,
						requestId: body.requestId,
						waitForTools: body.waitForTools
					});
					setCachedIdempotent(idemKey, result);
					sendJson(res, 200, result);
					return;
				}

				// POST /api/sessions/:id/queue
				if (method === 'POST' && subPath === 'queue') {
					const body = await readJsonBody<{ content?: string; requestId?: string }>(req);
					const idemKey = body.requestId ? `${sessionId}:queue:${body.requestId}` : undefined;
					const cached = getCachedIdempotent(idemKey);
					if (cached.hit) {
						sendJson(res, 200, cached.payload);
						return;
					}
					if (!body.content?.trim()) {
						sendJson(res, 400, { error: 'content is required' });
						return;
					}
					const item = agent.queue(body.content, body.requestId);
					const payload = { inboxItem: item ?? null, mode: item ? 'queued' : 'started' };
					setCachedIdempotent(idemKey, payload);
					sendJson(res, 200, payload);
					return;
				}

				// POST /api/sessions/:id/stop
				if (method === 'POST' && subPath === 'stop') {
					agent.stop();
					sendJson(res, 200, { stopped: true });
					return;
				}

				// Inbox item routes: /api/sessions/:id/inbox/:itemId(/promote)
				const inboxMatch = subPath.match(/^inbox\/([^/]+)(\/promote)?$/);
				if (inboxMatch) {
					const itemId = decodeURIComponent(inboxMatch[1]);
					const isPromote = Boolean(inboxMatch[2]);

					if (method === 'PATCH' && !isPromote) {
						const body = await readJsonBody<{ content?: string }>(req);
						if (!body.content?.trim()) {
							sendJson(res, 400, { error: 'content is required' });
							return;
						}
						const updated = agent.editInboxItem(itemId, body.content);
						if (!updated) {
							sendJson(res, 404, { error: `Inbox item not found: ${itemId}` });
							return;
						}
						sendJson(res, 200, { inboxItem: updated });
						return;
					}

					if (method === 'DELETE' && !isPromote) {
						const removed = agent.removeInboxItem(itemId);
						if (!removed) {
							sendJson(res, 404, { error: `Inbox item not found: ${itemId}` });
							return;
						}
						sendJson(res, 200, { removed });
						return;
					}

					if (method === 'POST' && isPromote) {
						const body = await readJsonBody<{ waitForTools?: boolean; protectCompaction?: boolean }>(req);
						const promoted = agent.promoteInboxItem(itemId, {
							protectCompaction: body.protectCompaction,
							waitForTools: body.waitForTools
						});
						if (!promoted) {
							sendJson(res, 404, { error: `Inbox item not found: ${itemId}` });
							return;
						}
						sendJson(res, 200, { inboxItem: promoted });
						return;
					}
				}
			}

			sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
		} catch (err) {
			sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
	});

	const host = options.host ?? '127.0.0.1';
	const requestedPort = options.port ?? 3090;

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(requestedPort, host, () => {
			server.off('error', reject);
			resolve();
		});
	});

	const addr = server.address();
	const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

	return {
		close: async () => {
			for (const agent of agents.values()) {
				agent.stop();
			}
			for (const conn of sseConnections) {
				conn.end();
			}
			sseConnections.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
		port: actualPort,
		server,
		url: `http://${host}:${actualPort}`
	};
}
