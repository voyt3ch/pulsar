import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionSnapshot } from '@pulsar/harness';

export interface SessionStore {
	loadAll(): SessionSnapshot[];
	save(snapshot: SessionSnapshot): void;
	delete(id: string): void;
}

export class FileSessionStore implements SessionStore {
	private readonly sessionsDir: string;

	constructor(dataDir: string) {
		this.sessionsDir = join(dataDir, 'sessions');
		mkdirSync(this.sessionsDir, { recursive: true });
	}

	loadAll(): SessionSnapshot[] {
		try {
			const files = readdirSync(this.sessionsDir).filter((f) => f.endsWith('.json'));
			const snapshots: SessionSnapshot[] = [];
			for (const file of files) {
				try {
					const raw = readFileSync(join(this.sessionsDir, file), 'utf8');
					const parsed = JSON.parse(raw) as SessionSnapshot;
					// Reset any stale 'running' state after a server restart
					parsed.status = 'idle';
					parsed.executingToolCallId = null;
					for (const entry of parsed.entries) {
						if (entry.role === 'assistant' && entry.status === 'running') {
							entry.status = 'stopped';
						}
					}
					snapshots.push(parsed);
				} catch {
					// Skip corrupted session files
				}
			}
			return snapshots.sort((a, b) => b.updatedAt - a.updatedAt);
		} catch {
			return [];
		}
	}

	save(snapshot: SessionSnapshot): void {
		const safeId = snapshot.id.replace(/[^a-zA-Z0-9_-]/g, '');
		if (!safeId) return;
		const targetPath = join(this.sessionsDir, `${safeId}.json`);
		const tmpPath = join(this.sessionsDir, `${safeId}.json.tmp`);
		writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
		renameSync(tmpPath, targetPath);
	}

	delete(id: string): void {
		const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '');
		if (!safeId) return;
		rmSync(join(this.sessionsDir, `${safeId}.json`), { force: true });
	}
}

export class MemorySessionStore implements SessionStore {
	private readonly map = new Map<string, SessionSnapshot>();

	loadAll(): SessionSnapshot[] {
		return [...this.map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
	}

	save(snapshot: SessionSnapshot): void {
		this.map.set(snapshot.id, structuredClone(snapshot));
	}

	delete(id: string): void {
		this.map.delete(id);
	}
}
