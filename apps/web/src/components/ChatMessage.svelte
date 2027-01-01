<script lang="ts">
	import {
		Brain,
		Check,
		ChevronDown,
		ChevronRight,
		Copy,
		CornerDownRight,
		Loader2,
		Wrench,
		Zap
	} from 'lucide-svelte';
	import type { ChatEntry } from '@pulsar/harness';
	import { settingsStore } from '../lib/settings.svelte.js';

	interface Props {
		entry: ChatEntry;
	}

	let { entry }: Props = $props();
	let copied = $state(false);
	let openDetails = $state<Record<string, boolean>>({});

	function toggleDetail(id: string) {
		openDetails = { ...openDetails, [id]: !openDetails[id] };
	}

	async function copyText() {
		const text =
			entry.role === 'user'
				? entry.content
				: entry.segments
						.filter((s) => s.type === 'text')
						.map((s) => (s.type === 'text' ? s.content : ''))
						.join('\n\n');
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// ignore clipboard errors
		}
	}
</script>

{#if entry.role === 'user'}
	<div class="flex justify-end" data-testid="user-message">
		<div
			class="max-w-[82%] rounded-2xl rounded-br-sm bg-[var(--bg-bubble-user)] px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-[var(--fg)] shadow-sm"
		>
			{entry.content}
		</div>
	</div>
{:else}
	<div class="group flex flex-col gap-1.5" data-testid="assistant-turn" data-turn-status={entry.status}>
		<div class="space-y-3 text-sm leading-relaxed text-[var(--fg)]">
			{#if entry.segments.length === 0 && entry.status === 'running'}
				<div class="flex items-center gap-2 text-xs text-[var(--fg-muted)]">
					<Loader2 class="h-3.5 w-3.5 animate-spin text-amber-400" />
					<span>Thinking…</span>
				</div>
			{/if}

			{#each entry.segments as seg (seg.id)}
				{#if seg.type === 'reasoning'}
					{@const isOpen = openDetails[seg.id] ?? false}
					<div class="rounded-xl border border-[var(--border)] bg-black/10 px-3 py-2">
						<button
							type="button"
							onclick={() => toggleDetail(seg.id)}
							class="flex w-full items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
						>
							{#if isOpen}
								<ChevronDown class="h-3.5 w-3.5" />
							{:else}
								<ChevronRight class="h-3.5 w-3.5" />
							{/if}
							<Brain class="h-3.5 w-3.5 text-amber-400/80" />
							<span>Reasoning</span>
						</button>
						{#if isOpen}
							<div
								class="mt-2 border-t border-[var(--border)] pt-2 font-mono text-xs whitespace-pre-wrap text-[var(--fg-muted)]"
							>
								{seg.content}
							</div>
						{/if}
					</div>
				{:else if seg.type === 'tool_call'}
					{@const isOpen = openDetails[seg.id] ?? false}
					<div
						class="rounded-xl border border-[var(--border)] bg-black/10 px-3 py-2 text-xs"
						data-testid="tool-call"
						data-tool-status={seg.status}
					>
						<button
							type="button"
							onclick={() => toggleDetail(seg.id)}
							class="flex w-full items-center justify-between gap-2 text-left"
						>
							<div class="flex items-center gap-2">
								{#if seg.status === 'running'}
									<Loader2 class="h-3.5 w-3.5 animate-spin text-amber-400" />
								{:else}
									<Wrench class="h-3.5 w-3.5 text-[var(--fg-muted)]" />
								{/if}
								<span class="font-mono font-medium text-[var(--fg)]">{seg.name}</span>
								<span
									class="rounded-full px-1.5 py-0.5 text-[10px] font-medium {seg.status === 'done'
										? 'bg-emerald-500/15 text-emerald-400'
										: seg.status === 'running'
											? 'bg-amber-500/15 text-amber-400'
											: seg.status === 'skipped'
												? 'bg-slate-500/20 text-slate-400'
												: 'bg-rose-500/15 text-rose-400'}"
								>
									{seg.status}
								</span>
							</div>
							{#if isOpen}
								<ChevronDown class="h-3.5 w-3.5 text-[var(--fg-muted)]" />
							{:else}
								<ChevronRight class="h-3.5 w-3.5 text-[var(--fg-muted)]" />
							{/if}
						</button>
						{#if isOpen}
							<div class="mt-2 space-y-1.5 border-t border-[var(--border)] pt-2 font-mono text-[11px]">
								<div class="text-[var(--fg-muted)]">args: {seg.arguments || '{}'}</div>
								{#if seg.result !== undefined}
									<div class="whitespace-pre-wrap text-[var(--fg)]">result: {seg.result}</div>
								{/if}
							</div>
						{/if}
					</div>
				{:else if seg.type === 'steer'}
					<!-- Inline Steering Divider INSIDE the same assistant turn bubble -->
					<div
						class="my-2 flex items-start gap-2.5 rounded-xl border px-3 py-2 {settingsStore.value
							.steerPulseEffect
							? 'animate-steer-pulse'
							: ''}"
						style="background: var(--steer-bg); border-color: var(--steer-border);"
						data-testid="inline-steer"
						data-steer-delivery={seg.delivery}
					>
						<div class="mt-0.5 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide" style="color: var(--steer-fg);">
							{#if seg.delivery === 'cut'}
								<Zap class="h-3.5 w-3.5" />
								<span>Live steer</span>
							{:else}
								<CornerDownRight class="h-3.5 w-3.5" />
								<span>Steered</span>
							{/if}
						</div>
						<div class="min-w-0 flex-1 text-xs leading-relaxed whitespace-pre-wrap text-[var(--fg)]">
							{seg.content}
						</div>
					</div>
				{:else if seg.type === 'text'}
					<div
						class="whitespace-pre-wrap leading-relaxed {seg.interrupted ? 'opacity-80' : ''}"
						data-testid="assistant-text"
						data-interrupted={seg.interrupted ? 'true' : 'false'}
					>
						{seg.content}{#if seg.interrupted}<span
								class="ml-1.5 inline-block rounded bg-amber-500/15 px-1.5 py-0.5 align-middle font-mono text-[10px] text-amber-400"
								>cut</span
							>{/if}
					</div>
				{/if}
			{/each}

			{#if entry.error}
				<div class="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
					{entry.error}
				</div>
			{/if}
		</div>

		<!-- Assistant turn footer -->
		<div class="mt-1 flex items-center gap-3 text-[11px] text-[var(--fg-muted)]">
			{#if entry.status === 'running'}
				<span class="inline-flex items-center gap-1.5 text-amber-400">
					<span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400"></span>
					Generating
				</span>
			{:else if entry.status === 'stopped'}
				<span class="text-[var(--fg-muted)]">Stopped</span>
			{/if}

			{#if entry.timings?.predicted_per_second}
				<span class="font-mono">
					{entry.timings.predicted_per_second.toFixed(1)} tok/s
					{#if entry.timings.cache_n}
						· {entry.timings.cache_n} cached
					{/if}
				</span>
			{/if}

			{#if entry.status !== 'running'}
				<button
					type="button"
					onclick={copyText}
					class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 opacity-0 transition hover:bg-white/5 hover:text-[var(--fg)] group-hover:opacity-100"
				>
					{#if copied}
						<Check class="h-3 w-3 text-emerald-400" />
						<span>Copied</span>
					{:else}
						<Copy class="h-3 w-3" />
						<span>Copy</span>
					{/if}
				</button>
			{/if}
		</div>
	</div>
{/if}
