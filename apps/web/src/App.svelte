<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { PanelLeft } from 'lucide-svelte';
	import type { SessionSnapshot } from '@pulsar/harness';
	import ChatMessage from './components/ChatMessage.svelte';
	import Composer from './components/Composer.svelte';
	import PendingInbox from './components/PendingInbox.svelte';
	import SettingsModal from './components/SettingsModal.svelte';
	import Sidebar from './components/Sidebar.svelte';
	import {
		applyHarnessEvent,
		bridgeApi,
		subscribeSessionEvents,
		type BridgeHealth,
		type BridgeRuntimeConfig,
		type SessionSummary
	} from './lib/bridge-client.js';
	import { settingsStore, type StreamingSendMode } from './lib/settings.svelte.js';

	let sessions = $state<SessionSummary[]>([]);
	let activeSession = $state<SessionSnapshot | null>(null);
	let health = $state<BridgeHealth | null>(null);
	let bridgeConfig = $state<BridgeRuntimeConfig>({
		enableTools: false,
		llamaServerUrl: 'http://127.0.0.1:8080',
		model: '',
		systemPrompt: '',
		temperature: null
	});
	let sidebarOpen = $state(true);
	let sseConnected = $state(false);
	let settingsOpen = $state(false);
	let toast = $state<string | null>(null);
	let messagesContainer: HTMLDivElement | undefined = $state();

	let unsubscribeSse: (() => void) | null = null;
	let toastTimer: ReturnType<typeof setTimeout> | null = null;

	function showToast(message: string) {
		toast = message;
		if (toastTimer) clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			toast = null;
		}, 3000);
	}

	async function scrollToBottom() {
		await tick();
		if (messagesContainer) {
			messagesContainer.scrollTop = messagesContainer.scrollHeight;
		}
	}

	async function refreshSessions() {
		try {
			const res = await bridgeApi.listSessions();
			sessions = res.sessions;
		} catch {
			// ignore transient errors
		}
	}

	async function refreshHealth() {
		try {
			health = await bridgeApi.getHealth();
		} catch {
			health = null;
		}
	}

	function attachSession(sessionId: string) {
		unsubscribeSse?.();
		unsubscribeSse = subscribeSessionEvents(
			sessionId,
			(event) => {
				activeSession = applyHarnessEvent(activeSession, event);
				if (
					event.type === 'snapshot' ||
					event.type === 'user_message' ||
					event.type === 'turn_start' ||
					event.type === 'steer_applied' ||
					event.type === 'segment_delta'
				) {
					void scrollToBottom();
				}
				if (event.type === 'user_message' || event.type === 'turn_end' || event.type === 'inbox_updated') {
					void refreshSessions();
				}
			},
			(connected) => {
				sseConnected = connected;
			}
		);
		if (typeof sessionStorage !== 'undefined') {
			sessionStorage.setItem('pulsar.activeSessionId', sessionId);
		}
	}

	async function createNewSession() {
		const { snapshot } = await bridgeApi.createSession();
		activeSession = snapshot;
		attachSession(snapshot.id);
		await refreshSessions();
	}

	async function selectSession(id: string) {
		attachSession(id);
	}

	async function deleteSession(id: string) {
		await bridgeApi.deleteSession(id);
		await refreshSessions();
		if (activeSession?.id === id) {
			if (sessions.length > 0) {
				attachSession(sessions[0].id);
			} else {
				await createNewSession();
			}
		}
	}

	function handleSubmit(content: string, modeOverride?: StreamingSendMode): boolean {
		if (!activeSession) return false;
		const sessionId = activeSession.id;
		const isRunning = activeSession.status === 'running';

		if (!isRunning) {
			void bridgeApi.prompt(sessionId, content).catch((err) => showToast(String(err)));
			return true;
		}

		const mode = modeOverride ?? settingsStore.value.streamingSendMode;

		if (mode === 'wait') {
			showToast('Generation in progress — switch mode to Live steer, Steer, or Queue to send now.');
			return false;
		}

		if (mode === 'queue') {
			void bridgeApi.queue(sessionId, content).catch((err) => showToast(String(err)));
			return true;
		}

		const delivery = mode === 'live_steer' ? 'cut' : 'boundary';
		void bridgeApi
			.steer(sessionId, content, {
				delivery,
				protectCompaction: settingsStore.value.protectCompaction,
				waitForTools: settingsStore.value.waitForTools
			})
			.catch((err) => showToast(String(err)));
		return true;
	}

	function handleStop() {
		if (!activeSession) return;
		void bridgeApi.stop(activeSession.id).catch((err) => showToast(String(err)));
	}

	function handleEditInbox(itemId: string, content: string) {
		if (!activeSession) return;
		void bridgeApi.editInboxItem(activeSession.id, itemId, content).catch((err) => showToast(String(err)));
	}

	function handleRemoveInbox(itemId: string) {
		if (!activeSession) return;
		void bridgeApi.removeInboxItem(activeSession.id, itemId).catch((err) => showToast(String(err)));
	}

	function handlePromoteInbox(itemId: string) {
		if (!activeSession) return;
		void bridgeApi
			.promoteInboxItem(activeSession.id, itemId, {
				protectCompaction: settingsStore.value.protectCompaction,
				waitForTools: settingsStore.value.waitForTools
			})
			.catch((err) => showToast(String(err)));
	}

	async function handleSaveBridgeConfig(patch: Partial<BridgeRuntimeConfig>) {
		bridgeConfig = await bridgeApi.updateConfig(patch);
		await refreshHealth();
		showToast('Settings saved');
	}

	let isEmpty = $derived(!activeSession || activeSession.entries.length === 0);

	onMount(() => {
		let healthTimer: ReturnType<typeof setInterval> | null = null;

		(async () => {
			await Promise.all([
				refreshHealth(),
				bridgeApi
					.getConfig()
					.then((c) => {
						bridgeConfig = c;
					})
					.catch(() => {}),
				refreshSessions()
			]);

			const savedId = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('pulsar.activeSessionId') : null;
			const target = sessions.find((s) => s.id === savedId) ?? sessions[0];
			if (target) {
				attachSession(target.id);
			} else {
				await createNewSession();
			}

			healthTimer = setInterval(refreshHealth, 10000);
		})();

		return () => {
			unsubscribeSse?.();
			if (healthTimer) clearInterval(healthTimer);
		};
	});
</script>

<div class="flex h-full w-full overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
	{#if sidebarOpen}
		<Sidebar
			{sessions}
			activeSessionId={activeSession?.id ?? null}
			{health}
			onSelect={selectSession}
			onCreate={createNewSession}
			onDelete={deleteSession}
			onOpenSettings={() => (settingsOpen = true)}
		/>
	{/if}

	<main class="relative flex min-w-0 flex-1 flex-col">
		<!-- Top header -->
		<header class="flex h-12 shrink-0 items-center justify-between px-4 text-xs">
			<div class="flex items-center gap-2 truncate">
				<button
					type="button"
					onclick={() => (sidebarOpen = !sidebarOpen)}
					title="Toggle sidebar"
					class="rounded-lg p-1.5 text-[var(--fg-muted)] transition hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
				>
					<PanelLeft class="h-4 w-4" />
				</button>
				{#if !isEmpty}
					<span class="truncate font-medium text-[var(--fg)]">{activeSession?.title ?? 'New chat'}</span>
				{/if}
			</div>

			<div class="flex items-center gap-2 text-[11px] text-[var(--fg-muted)]">
				<span class="h-1.5 w-1.5 rounded-full {sseConnected ? 'bg-emerald-500' : 'bg-zinc-500'}"></span>
				<span>{sseConnected ? 'Connected' : 'Reconnecting…'}</span>
			</div>
		</header>

		{#if isEmpty}
			<!-- Unmodified llama.cpp style centered welcome + composer -->
			<div class="flex flex-1 flex-col items-center justify-center px-4 pb-16">
				<h1 class="mb-2 text-2xl font-semibold tracking-tight text-[var(--fg)]">llama.cpp</h1>
				<p class="mb-6 text-xs text-[var(--fg-muted)]">
					{health?.llamaOk ? health.models[0] || 'Ready' : 'Connect llama-server in Settings'}
				</p>
				<div class="w-full max-w-3xl">
					<Composer
						isRunning={activeSession?.status === 'running'}
						onSubmit={handleSubmit}
						onStop={handleStop}
					/>
				</div>
			</div>
		{:else}
			<!-- Messages stream -->
			<div bind:this={messagesContainer} class="flex-1 overflow-y-auto px-4 py-6">
				<div class="mx-auto max-w-3xl space-y-6">
					{#each activeSession?.entries ?? [] as entry (entry.id)}
						<ChatMessage {entry} />
					{/each}
				</div>
			</div>

			<!-- Pending Inbox pills -->
			<PendingInbox
				items={activeSession?.inbox ?? []}
				onEdit={handleEditInbox}
				onRemove={handleRemoveInbox}
				onPromote={handlePromoteInbox}
			/>

			<!-- Bottom Composer -->
			<Composer
				isRunning={activeSession?.status === 'running'}
				onSubmit={handleSubmit}
				onStop={handleStop}
			/>
		{/if}

		<!-- Toast notification -->
		{#if toast}
			<div
				class="surface-card pointer-events-none fixed top-14 right-5 z-40 rounded-xl px-3.5 py-2 text-xs text-[var(--fg)] shadow-lg"
				data-testid="toast"
			>
				{toast}
			</div>
		{/if}
	</main>
</div>

<SettingsModal
	open={settingsOpen}
	{bridgeConfig}
	onClose={() => (settingsOpen = false)}
	onSaveBridgeConfig={handleSaveBridgeConfig}
/>
