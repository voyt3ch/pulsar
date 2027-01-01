<script lang="ts">
	import { MessageSquare, Moon, Plus, Settings, Sun, Trash2 } from 'lucide-svelte';
	import type { BridgeHealth, SessionSummary } from '../lib/bridge-client.js';
	import { settingsStore } from '../lib/settings.svelte.js';

	interface Props {
		sessions: SessionSummary[];
		activeSessionId: string | null;
		health: BridgeHealth | null;
		onSelect: (id: string) => void;
		onCreate: () => void;
		onDelete: (id: string) => void;
		onOpenSettings: () => void;
	}

	let { sessions, activeSessionId, health, onSelect, onCreate, onDelete, onOpenSettings }: Props = $props();

	function toggleTheme() {
		settingsStore.update({ theme: settingsStore.value.theme === 'dark' ? 'light' : 'dark' });
	}
</script>

<aside
	class="flex h-full w-64 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-sidebar)] select-none"
>
	<!-- Header & New Chat -->
	<div class="flex items-center justify-between px-3 py-3">
		<span class="px-1.5 text-sm font-semibold tracking-tight text-[var(--fg)]">llama.cpp</span>
		<button
			type="button"
			onclick={onCreate}
			title="New chat"
			class="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2.5 text-xs font-medium text-[var(--fg)] transition hover:bg-[var(--bg-muted)]"
		>
			<Plus class="h-3.5 w-3.5" />
			<span>New</span>
		</button>
	</div>

	<!-- Session list -->
	<div class="flex-1 overflow-y-auto px-2 py-1">
		{#if sessions.length === 0}
			<div class="px-3 py-8 text-center text-xs text-[var(--fg-muted)]">No conversations yet</div>
		{:else}
			<div class="space-y-0.5">
				{#each sessions as session (session.id)}
					<div
						class="group flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition {session.id ===
						activeSessionId
							? 'bg-[var(--bg-muted)] text-[var(--fg)]'
							: 'text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]/60 hover:text-[var(--fg)]'}"
					>
						<button
							type="button"
							onclick={() => onSelect(session.id)}
							class="flex min-w-0 flex-1 items-center gap-2 text-left"
						>
							<MessageSquare class="h-3.5 w-3.5 shrink-0 opacity-60" />
							<span class="truncate font-medium">{session.title}</span>
							{#if session.status === 'running'}
								<span class="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--fg)]"></span>
							{/if}
							{#if session.inboxCount > 0}
								<span
									class="shrink-0 rounded-full bg-[var(--border)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--fg)]"
								>
									{session.inboxCount}
								</span>
							{/if}
						</button>
						<button
							type="button"
							onclick={() => onDelete(session.id)}
							title="Delete chat"
							class="rounded p-1 opacity-0 transition hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100"
						>
							<Trash2 class="h-3 w-3" />
						</button>
					</div>
				{/each}
			</div>
		{/if}
	</div>

	<!-- Footer -->
	<div class="border-t border-[var(--border)] p-2.5">
		<div class="mb-2 flex items-center gap-2 rounded-lg px-2 py-1 text-[11px] text-[var(--fg-muted)]">
			<span
				class="h-2 w-2 shrink-0 rounded-full {health?.llamaOk ? 'bg-emerald-500' : 'bg-zinc-500'}"
			></span>
			<span class="truncate">
				{health?.llamaOk ? health.models[0] || 'llama-server connected' : 'llama-server offline'}
			</span>
		</div>
		<div class="flex items-center gap-1.5">
			<button
				type="button"
				onclick={onOpenSettings}
				class="flex flex-1 items-center justify-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-1.5 text-xs font-medium text-[var(--fg)] transition hover:bg-[var(--bg-muted)]"
			>
				<Settings class="h-3.5 w-3.5" />
				<span>Settings</span>
			</button>
			<button
				type="button"
				onclick={toggleTheme}
				title="Toggle theme"
				class="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--bg-card)] text-[var(--fg-muted)] transition hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
			>
				{#if settingsStore.value.theme === 'dark'}
					<Sun class="h-3.5 w-3.5" />
				{:else}
					<Moon class="h-3.5 w-3.5" />
				{/if}
			</button>
		</div>
	</div>
</aside>
