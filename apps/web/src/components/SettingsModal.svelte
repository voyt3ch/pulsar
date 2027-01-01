<script lang="ts">
	import { Moon, Sun, X } from 'lucide-svelte';
	import type { BridgeRuntimeConfig } from '../lib/bridge-client.js';
	import { settingsStore } from '../lib/settings.svelte.js';

	interface Props {
		open: boolean;
		bridgeConfig: BridgeRuntimeConfig;
		onClose: () => void;
		onSaveBridgeConfig: (patch: Partial<BridgeRuntimeConfig>) => Promise<void>;
	}

	let { open, bridgeConfig, onClose, onSaveBridgeConfig }: Props = $props();

	let llamaServerUrl = $state('');
	let model = $state('');
	let systemPrompt = $state('');
	let enableTools = $state(false);
	let saving = $state(false);

	$effect(() => {
		if (open) {
			llamaServerUrl = bridgeConfig.llamaServerUrl;
			model = bridgeConfig.model;
			systemPrompt = bridgeConfig.systemPrompt;
			enableTools = bridgeConfig.enableTools;
		}
	});

	async function saveEngine() {
		saving = true;
		try {
			await onSaveBridgeConfig({
				enableTools,
				llamaServerUrl,
				model,
				systemPrompt
			});
			onClose();
		} finally {
			saving = false;
		}
	}
</script>

{#if open}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
		<div class="surface-card w-full max-w-lg rounded-2xl p-5 shadow-xl">
			<div class="mb-4 flex items-center justify-between">
				<h2 class="text-base font-semibold">Settings</h2>
				<button
					type="button"
					onclick={onClose}
					class="rounded-lg p-1 text-[var(--fg-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
				>
					<X class="h-4 w-4" />
				</button>
			</div>

			<div class="max-h-[70vh] space-y-5 overflow-y-auto pr-1 text-xs">
				<!-- While generating -->
				<section class="space-y-2.5">
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
						While generating (DSH Harness)
					</h3>

					<label class="flex items-start justify-between gap-3 rounded-xl border border-[var(--border)] p-3">
						<div>
							<div class="font-medium text-[var(--fg)]">Wait for running tool before cutting</div>
							<div class="mt-0.5 text-[var(--fg-muted)]">
								When a tool is executing, Live Steer lets it finish, keeps its result, skips remaining tools, and delivers your steer right after.
							</div>
						</div>
						<input
							type="checkbox"
							checked={settingsStore.value.waitForTools}
							onchange={(e) => settingsStore.update({ waitForTools: e.currentTarget.checked })}
							class="mt-1 h-4 w-4 accent-[var(--fg)]"
						/>
					</label>

					<label class="flex items-start justify-between gap-3 rounded-xl border border-[var(--border)] p-3">
						<div>
							<div class="font-medium text-[var(--fg)]">Protect compaction</div>
							<div class="mt-0.5 text-[var(--fg-muted)]">
								Never abort an active context compaction step when a live steer arrives.
							</div>
						</div>
						<input
							type="checkbox"
							checked={settingsStore.value.protectCompaction}
							onchange={(e) => settingsStore.update({ protectCompaction: e.currentTarget.checked })}
							class="mt-1 h-4 w-4 accent-[var(--fg)]"
						/>
					</label>
				</section>

				<!-- Engine (llama-server) -->
				<section class="space-y-2.5">
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
						Engine (stock llama-server)
					</h3>

					<div class="space-y-1">
						<label class="block text-[var(--fg-muted)]" for="llama-url">llama-server URL</label>
						<input
							id="llama-url"
							type="text"
							bind:value={llamaServerUrl}
							placeholder="http://127.0.0.1:8080"
							class="w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--fg)] focus:outline-none"
						/>
					</div>

					<div class="space-y-1">
						<label class="block text-[var(--fg-muted)]" for="llama-model">Model override (optional)</label>
						<input
							id="llama-model"
							type="text"
							bind:value={model}
							placeholder="Leave blank for llama-server default"
							class="w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--fg)] focus:outline-none"
						/>
					</div>

					<div class="space-y-1">
						<label class="block text-[var(--fg-muted)]" for="system-prompt">System prompt</label>
						<textarea
							id="system-prompt"
							rows={3}
							bind:value={systemPrompt}
							placeholder="Optional system instructions…"
							class="w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--fg)] focus:outline-none"
						></textarea>
					</div>

					<label class="flex items-start justify-between gap-3 rounded-xl border border-[var(--border)] p-3">
						<div>
							<div class="font-medium text-[var(--fg)]">Enable built-in demo tools</div>
							<div class="mt-0.5 text-[var(--fg-muted)]">
								Exposes <code>get_time</code>, <code>calculate</code>, and <code>delayed_echo</code> to test tool-aware steering.
							</div>
						</div>
						<input type="checkbox" bind:checked={enableTools} class="mt-1 h-4 w-4 accent-[var(--fg)]" />
					</label>
				</section>

				<!-- Appearance & Effects -->
				<section class="space-y-2.5">
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
						Appearance &amp; Effects
					</h3>

					<div class="flex items-center justify-between rounded-xl border border-[var(--border)] p-3">
						<div class="font-medium text-[var(--fg)]">Theme</div>
						<div class="flex gap-1.5">
							<button
								type="button"
								onclick={() => settingsStore.update({ theme: 'dark' })}
								class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 {settingsStore.value.theme === 'dark'
									? 'bg-[var(--bg-muted)] text-[var(--fg)]'
									: 'text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]/50'}"
							>
								<Moon class="h-3.5 w-3.5" /> Dark
							</button>
							<button
								type="button"
								onclick={() => settingsStore.update({ theme: 'light' })}
								class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 {settingsStore.value.theme === 'light'
									? 'bg-[var(--bg-muted)] text-[var(--fg)]'
									: 'text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]/50'}"
							>
								<Sun class="h-3.5 w-3.5" /> Light
							</button>
						</div>
					</div>

					<label class="flex items-start justify-between gap-3 rounded-xl border border-[var(--border)] p-3">
						<div>
							<div class="font-medium text-[var(--fg)]">Live steer pulse animation</div>
							<div class="mt-0.5 text-[var(--fg-muted)]">
								Custom JS hooks are exposed on <code>window.PulsarEffects.register(...)</code>.
							</div>
						</div>
						<input
							type="checkbox"
							checked={settingsStore.value.steerPulseEffect}
							onchange={(e) => settingsStore.update({ steerPulseEffect: e.currentTarget.checked })}
							class="mt-1 h-4 w-4 accent-[var(--fg)]"
						/>
					</label>
				</section>
			</div>

			<div class="mt-5 flex justify-end gap-2 border-t border-[var(--border)] pt-3">
				<button
					type="button"
					onclick={onClose}
					class="rounded-xl border border-[var(--border)] px-3.5 py-1.5 text-xs font-medium text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]"
				>
					Cancel
				</button>
				<button
					type="button"
					disabled={saving}
					onclick={saveEngine}
					class="rounded-xl bg-[var(--primary)] px-4 py-1.5 text-xs font-semibold text-[var(--primary-fg)] hover:opacity-90 disabled:opacity-50"
				>
					{saving ? 'Saving…' : 'Save'}
				</button>
			</div>
		</div>
	</div>
{/if}
