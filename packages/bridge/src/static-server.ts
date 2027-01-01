import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';

const MIME_TYPES: Record<string, string> = {
	'.css': 'text/css; charset=utf-8',
	'.html': 'text/html; charset=utf-8',
	'.ico': 'image/x-icon',
	'.js': 'application/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.mjs': 'application/javascript; charset=utf-8',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.txt': 'text/plain; charset=utf-8',
	'.wasm': 'application/wasm',
	'.webmanifest': 'application/manifest+json',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2'
};

const LLAMA_PREFIXES = ['/cors-proxy', '/models', '/props', '/slots', '/tokenize', '/tools', '/v1'];

function proxyRequest(req: IncomingMessage, res: ServerResponse, targetBase: string): void {
	const targetUrl = new URL(req.url ?? '/', targetBase);
	const headers = { ...req.headers };
	delete headers.origin;
	headers.host = targetUrl.host;

	const proxyReq = httpRequest(
		{
			headers,
			hostname: targetUrl.hostname,
			method: req.method,
			path: targetUrl.pathname + targetUrl.search,
			port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80)
		},
		(proxyRes) => {
			res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
			proxyRes.pipe(res);
		}
	);

	proxyReq.on('error', (err) => {
		if (!res.headersSent) {
			res.writeHead(502, { 'Content-Type': 'application/json' });
		}
		res.end(JSON.stringify({ error: `Proxy error (${targetBase}): ${err.message}` }));
	});

	req.pipe(proxyReq);
}

const port = Number(process.env.WEB_PORT ?? 5173);
const host = process.env.HOST ?? '127.0.0.1';
const distDir = resolve(process.env.PULSAR_WEB_DIST ?? 'ui/apps/chat/dist');
const bridgeUrl = process.env.PULSAR_BRIDGE_URL ?? 'http://127.0.0.1:3090';
const llamaUrl = process.env.LLAMA_SERVER_URL ?? 'http://127.0.0.1:8080';

if (!existsSync(join(distDir, 'index.html'))) {
	console.error(`[pulsar-static] Missing ${join(distDir, 'index.html')}. Run "npm run build" first.`);
	process.exit(1);
}

const server = createServer((req, res) => {
	const pathname = new URL(req.url ?? '/', `http://${host}:${port}`).pathname;

	if (pathname === '/api/pulsar' || pathname.startsWith('/api/pulsar/')) {
		proxyRequest(req, res, bridgeUrl);
		return;
	}

	if (LLAMA_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
		proxyRequest(req, res, llamaUrl);
		return;
	}

	// Serve static file from built ui/apps/chat/dist with SPA fallback
	const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
	let filePath = resolve(distDir, relPath);

	// Prevent directory traversal outside distDir
	if (!filePath.startsWith(distDir) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
		filePath = join(distDir, 'index.html');
	}

	const ext = extname(filePath).toLowerCase();
	const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
	const body = readFileSync(filePath);

	res.writeHead(200, {
		'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
		'Content-Type': contentType,
		'Cross-Origin-Embedder-Policy': 'credentialless',
		'Cross-Origin-Opener-Policy': 'same-origin'
	});
	res.end(body);
});

server.listen(port, host, () => {
	console.log(`[pulsar-static] serving built UI (${distDir}) on http://${host}:${port}`);
	console.log(`[pulsar-static] proxying /api/pulsar -> ${bridgeUrl}`);
	console.log(`[pulsar-static] proxying llama-server routes -> ${llamaUrl}`);
});
