<script lang="ts">
	import { Check, Clock, CornerDownRight, Pencil, X, Zap } from 'lucide-svelte';
	import type { InboxItem } from '@pulsar/harness';

	interface Props {
		items: InboxItem[];
		onEdit: (id: string, content: string) => void;
		onRemove: (id: string) => void;
		onPromote: (id: string) => void;
	}

	let { items, onEdit, onRemove, onPromote }: Props = $props();
	let editingId = $state<string | null>(null);
	let editDraft = $state('');

	function startEdit(item: InboxItem) {
		editingId = item.id;
		editDraft = item.content;
	}

	function commitEdit(id: string) {
		const trimmed = editDraft.trim();
		if (trimmed) {
			onEdit(id, trimmed);
		}
		editingId = null;
	}
</script>

{#if items.length > 0}
	<div class="mx-auto mb-2 w-full max-w-3xl space-y-1.5 px-4" data-testid="pending-inbox">
		{#each items as item (item.id)}
			<div
				class="surface-card flex items-center gap-2 rounded-2xl px-3 py-2 text-xs shadow-sm"
				data-testid="inbox-item"
				data-inbox-target={item.target}
			>
				{#if item.target === 'next-step'}
					<span
						class="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--bg-muted)] px-2 py-0.5 text-[10px] font-medium text-[var(--fg)]"
					>
						<CornerDownRight class="h-3 w-3" />
						Next step
					</span>
				{:else}
					<span
						class="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--bg-muted)] px-2 py-0.5 text-[10px] font-medium text-[var(--fg-muted)]"
					>
						<Clock class="h-3 w-3" />
						Queued
					</span>
				{/if}

				{#if editingId === item.id}
					<input
						type="text"
						bind:value={editDraft}
						onkeydown={(e) => {
							if (e.key === 'Enter') commitEdit(item.id);
							if (e.key === 'Escape') editingId = null;
						}}
						class="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs text-[var(--fg)] focus:outline-none"
					/>
					<button
						type="button"
						onclick={() => commitEdit(item.id)}
						title="Save"
						class="rounded p-1 text-[var(--fg)] hover:bg-[var(--bg-muted)]"
					>
						<Check class="h-3.5 w-3.5" />
					</button>
				{:else}
					<span class="min-w-0 flex-1 truncate text-[var(--fg)]">{item.content}</span>
					<div class="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onclick={() => onPromote(item.id)}
							title="Send immediately (Live steer)"
							class="inline-flex items-center gap-1 rounded-lg bg-[var(--primary)] px-2 py-1 text-[11px] font-medium text-[var(--primary-fg)] transition hover:opacity-90"
							data-testid="inbox-promote"
						>
							<Zap class="h-3 w-3" />
							<span>Send now</span>
						</button>
						<button
							type="button"
							onclick={() => startEdit(item)}
							title="Edit"
							class="rounded-lg p-1 text-[var(--fg-muted)] transition hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
						>
							<Pencil class="h-3.5 w-3.5" />
						</button>
						<button
							type="button"
							onclick={() => onRemove(item.id)}
							title="Remove"
							class="rounded-lg p-1 text-[var(--fg-muted)] transition hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
						>
							<X class="h-3.5 w-3.5" />
						</button>
					</div>
				{/if}
			</div>
		{/each}
	</div>
{/if}
