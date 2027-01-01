import { resolve } from 'node:path';
import { createBridgeServer } from './server.js';

export { createBridgeServer, type BridgeConfig, type BridgeInstance, type BridgeServerOptions } from './server.js';
export { FileSessionStore, MemorySessionStore, type SessionStore } from './store.js';

const isDirectRun = process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js');

if (isDirectRun) {
	const port = Number(process.env.PORT ?? 3090);
	const host = process.env.HOST ?? '127.0.0.1';
	const dataDir = resolve(process.env.PULSAR_DATA_DIR ?? '.pulsar');
	const llamaServerUrl = process.env.LLAMA_SERVER_URL ?? 'http://127.0.0.1:8080';
	const enableTools = process.env.PULSAR_ENABLE_TOOLS === '1' || process.env.PULSAR_ENABLE_TOOLS === 'true';

	createBridgeServer({
		config: { enableTools, llamaServerUrl },
		dataDir,
		host,
		port
	})
		.then((bridge) => {
			console.log(`[pulsar-bridge] listening on ${bridge.url}`);
			console.log(`[pulsar-bridge] llama-server target: ${llamaServerUrl}`);
			console.log(`[pulsar-bridge] demo tools: ${enableTools ? 'enabled' : 'disabled (set PULSAR_ENABLE_TOOLS=1 to enable)'}`);
			console.log(`[pulsar-bridge] session store: ${dataDir}`);
		})
		.catch((err) => {
			console.error('[pulsar-bridge] failed to start:', err);
			process.exit(1);
		});
}
