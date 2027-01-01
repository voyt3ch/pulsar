<script lang="ts">
	import { ArrowUp, Clock, CornerDownRight, Hand, Square, Zap } from 'lucide-svelte';
	import { settingsStore, type StreamingSendMode } from '../lib/settings.svelte.js';

	interface Props {
		isRunning: boolean;
		onSubmit: (content: string, modeOverride?: StreamingSendMode) => boolean;
		onStop: () => void;
	}

	let { isRunning, onSubmit, onStop }: Props = $props();
	let draft = $state('');
	let textareaEl: HTMLTextAreaElement | undefined = $state();

	const modes: Array<{ id: StreamingSendMode; label: string; hint: string }> = [
		{ hint: 'Interrupt stream & redirect inside same turn', id: 'live_steer', label: 'Live steer' },
		{ hint: 'Inject at next step boundary inside same turn', id: 'steer', label: 'Steer' },
		{ hint: 'Queue after current answer finishes', id: 'queue', label: 'Queue' },
		{ hint: 'Wait until generation completes', id: 'wait', label: 'Wait' }
	];

	function autoResize() {
		if (!textareaEl) return;
		textareaEl.style.height = 'auto';
		textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 180)}px`;
	}

	function handleSend(modeOverride?: StreamingSendMode) {
		const trimmed = draft.trim();
		if (!trimmed) return;
		const accepted = onSubmit(trimmed, modeOverride);
		if (accepted) {
			draft = '';
			if (textareaEl) textareaEl.style.height = 'auto';
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			if (isRunning && e.altKey) {
				const altMode: StreamingSendMode =
					settingsStore.value.streamingSendMode === 'queue' ? 'live_steer' : 'queue';
				handleSend(altMode);
				return;
			}
			handleSend();
		}
	}

	let activeMode = $derived(settingsStore.value.streamingSendMode);
</script>

<div class="mx-auto w-full max-w-3xl px-4 pb-4">
	<div class="surface-card rounded-3xl px-3.5 py-2.5 shadow-sm transition focus-within:border-[var(--fg-muted)]/50">
		<textarea
			bind:this={textareaEl}
			bind:value={draft}
			oninput={autoResize}
			onkeydown={handleKeydown}
			rows={1}
			placeholder={isRunning
				? activeMode === 'live_steer'
					? 'Steer live while generating… (Alt+Enter to queue)'
					: activeMode === 'steer'
						? 'Send at next step boundary… (Alt+Enter to queue)'
						: activeMode === 'queue'
							? 'Queue next message… (Alt+Enter to live steer)'
							: 'Waiting for response to finish…'
				: 'Ask anything…'}
			data-testid="composer-input"
			class="max-h-44 w-full resize-none bg-transparent px-1.5 py-1.5 text-sm leading-relaxed text-[var(--fg)] placeholder:text-[var(--fg-muted)] focus:outline-none"
		></textarea>

		<div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 pt-1">
			<!-- Live While-generating mode selector -->
			<div class="flex items-center gap-1" role="radiogroup" aria-label="While generating">
				{#each modes as mode (mode.id)}
					<button
						type="button"
						onclick={() => settingsStore.update({ streamingSendMode: mode.id })}
						title={mode.hint}
						data-testid={`mode-${mode.id}`}
						class="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition {activeMode ===
						mode.id
							? 'bg-[var(--bg-muted)] text-[var(--fg)] ring-1 ring-[var(--border)]'
							: 'text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]/50 hover:text-[var(--fg)]'}"
					>
						{#if mode.id === 'live_steer'}
							<Zap class="h-3 w-3" />
						{:else if mode.id === 'steer'}
							<CornerDownRight class="h-3 w-3" />
						{:else if mode.id === 'queue'}
							<Clock class="h-3 w-3" />
						{:else}
							<Hand class="h-3 w-3" />
						{/if}
						<span>{mode.label}</span>
					</button>
				{/each}
			</div>

			<!-- Action buttons -->
			<div class="flex items-center gap-1.5">
				{#if isRunning}
					<button
						type="button"
						onclick={onStop}
						title="Stop generation"
						data-testid="stop-button"
						class="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--bg-muted)] text-[var(--fg)] transition hover:opacity-80"
					>
						<Square class="h-3 w-3 fill-current" />
					</button>
				{/if}

				<button
					type="button"
					onclick={() => handleSend()}
					disabled={!draft.trim()}
					title={isRunning ? 'Send while generating' : 'Send message'}
					data-testid="send-button"
					class="inline-flex h-8 items-center justify-center gap-1 rounded-full bg-[var(--primary)] px-3 text-xs font-medium text-[var(--primary-fg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
				>
					{#if isRunning && activeMode === 'live_steer'}
						<Zap class="h-3.5 w-3.5" />
						<span>Steer</span>
					{:else if isRunning && activeMode === 'steer'}
						<CornerDownRight class="h-3.5 w-3.5" />
						<span>Steer</span>
					{:else if isRunning && activeMode === 'queue'}
						<Clock class="h-3.5 w-3.5" />
						<span>Queue</span>
					{:else}
						<ArrowUp class="h-4 w-4" />
					{/if}
				</button>
			</div>
		</div>
	</div>
</div>
