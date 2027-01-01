<script lang="ts">
	import { MessageSquare, Plus, Settings, Trash2, Radio } from 'lucide-svelte';
	import type { BridgeHealth, SessionSummary } from '../lib/bridge-client.js';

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
</script>

<aside
	class="flex h-full w-64 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-sidebar)] select-none"
>
	<!-- Brand & New Chat -->
	<div class="flex items-center justify-between px-4 py-3.5">
		<div class="flex items-center gap-2">
			<div
				class="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500/15 text-amber-500 ring-1 ring-amber-500/30"
			>
				<Radio class="h-4 w-4" />
			</div>
			<div>
				<div class="text-sm font-semibold tracking-tight">Pulsar</div>
				<div class="text-[10px] leading-none text-[var(--fg-muted)]">DSH Harness · llama.cpp</div>
			</div>
		</div>
		<button
			type="button"
			onclick={onCreate}
			title="New chat"
			class="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] bg-transparent text-[var(--fg)] transition hover:bg-white/5"
		>
			<Plus class="h-4 w-4" />
		</button>
	</div>

	<!-- Session list -->
	<div class="flex-1 overflow-y-auto px-2 py-1">
		{#if sessions.length === 0}
			<div class="px-3 py-8 text-center text-xs text-[var(--fg-muted)]">No conversations yet</div>
		{:else}
			<div class="space-y-0.5">
				{#each sessions as session (session.id)}
					{@const active = session.id === activeSessionId}
					<div
						class="group flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition {active
							? 'bg-amber-500/12 text-[var(--fg)] ring-1 ring-amber-500/25'
							: 'text-[var(--fg-muted)] hover:bg-white/5 hover:text-[var(--fg)]'}"
					>
						<button
							type="button"
							onclick={() => onSelect(session.id)}
							class="flex min-w-0 flex-1 items-center gap-2 text-left"
						>
							<MessageSquare class="h-3.5 w-3.5 shrink-0 opacity-70" />
							<span class="truncate font-medium">{session.title}</span>
							{#if session.status === 'running'}
								<span class="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400"></span>
							{/if}
							{#if session.inboxCount > 0}
								<span
									class="shrink-0 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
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

	<!-- Footer: Engine status & Settings -->
	<div class="border-t border-[var(--border)] p-3">
		<div class="mb-2 flex items-center justify-between rounded-lg bg-black/15 px-2.5 py-1.5 text-[11px]">
			<div class="flex items-center gap-1.5 truncate">
				<span
					class="h-2 w-2 shrink-0 rounded-full {health?.llamaOk ? 'bg-emerald-400' : 'bg-rose-400'}"
				></span>
				<span class="truncate text-[var(--fg-muted)]">
					{health?.llamaOk ? (health.models[0] || 'llama-server connected') : 'llama-server offline'}
				</span>
			</div>
		</div>
		<button
			type="button"
			onclick={onOpenSettings}
			class="flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-xs font-medium text-[var(--fg)] transition hover:bg-white/5"
		>
			<Settings class="h-3.5 w-3.5" />
			<span>Settings</span>
		</button>
	</div>
</aside>
