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
				// Alt+Enter toggles between live_steer and queue on the fly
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
	<div class="glass-panel rounded-2xl p-2.5 shadow-lg transition focus-within:border-amber-500/40">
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
				: 'Message Pulsar…'}
			data-testid="composer-input"
			class="max-h-44 w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-[var(--fg)] placeholder:text-[var(--fg-muted)] focus:outline-none"
		></textarea>

		<div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2">
			<!-- Live While-generating mode selector -->
			<div class="flex items-center gap-1" role="radiogroup" aria-label="While generating">
				<span class="mr-1 hidden text-[10px] font-medium uppercase tracking-wider text-[var(--fg-muted)] sm:inline">
					While generating
				</span>
				{#each modes as mode (mode.id)}
					{@const selected = activeMode === mode.id}
					<button
						type="button"
						onclick={() => settingsStore.update({ streamingSendMode: mode.id })}
						title={mode.hint}
						data-testid={`mode-${mode.id}`}
						class="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition {selected
							? 'bg-amber-500/18 text-amber-400 ring-1 ring-amber-500/35'
							: 'text-[var(--fg-muted)] hover:bg-white/5 hover:text-[var(--fg)]'}"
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
						class="inline-flex h-8 items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/15 px-2.5 text-xs font-medium text-rose-400 transition hover:bg-rose-500/25"
					>
						<Square class="h-3 w-3 fill-current" />
						<span>Stop</span>
					</button>
				{/if}

				<button
					type="button"
					onclick={() => handleSend()}
					disabled={!draft.trim()}
					data-testid="send-button"
					class="inline-flex h-8 items-center gap-1.5 rounded-xl bg-amber-500 px-3 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-35"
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
						<ArrowUp class="h-3.5 w-3.5" />
						<span>Send</span>
					{/if}
				</button>
			</div>
		</div>
	</div>
</div>
