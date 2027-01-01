<script lang="ts">
	import { buttonVariants } from '@ggml-org/llama-ui/ui/button';
	import * as DropdownMenu from '@ggml-org/llama-ui/ui/dropdown-menu';
	import { Check, Clock, CornerDownRight, ListEnd, Zap } from '@lucide/svelte';
	import {
		CHAT_FORM_CONTROL_TEXT_CLASS,
		ICON_CLASS_DEFAULT,
		SETTINGS_KEYS,
		STREAMING_SEND_MODE_TEXT as TEXT,
		STREAMING_SEND_MODE_UI,
		STREAMING_SEND_MODES
	} from '#lib/constants/index.ts';
	import { StreamingSendMode } from '#lib/enums/index.ts';
	import { settingsStore } from '#lib/stores/index.ts';

	interface Props {
		class?: string;
		disabled?: boolean;
	}

	let { class: className = '', disabled = false }: Props = $props();

	const mode = $derived(
		(settingsStore.config[SETTINGS_KEYS.STREAMING_SEND_MODE] as StreamingSendMode | undefined) ??
			StreamingSendMode.STEER
	);
	const modeUi = $derived(
		STREAMING_SEND_MODE_UI[mode] ?? STREAMING_SEND_MODE_UI[StreamingSendMode.STEER]
	);

	function select(option: StreamingSendMode) {
		settingsStore.updateConfig(SETTINGS_KEYS.STREAMING_SEND_MODE, option);
	}
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger
		aria-label={TEXT.TITLE}
		class={[
			buttonVariants({ class: CHAT_FORM_CONTROL_TEXT_CLASS, size: 'xs', variant: 'ghost' }),
			mode === StreamingSendMode.STEER && 'text-muted-foreground',
			className
		]}
		{disabled}
	>
		{#if mode === StreamingSendMode.LIVE_STEER}
			<Zap class="size-icon-sm shrink-0" />
		{:else if mode === StreamingSendMode.QUEUE}
			<ListEnd class="size-icon-sm shrink-0" />
		{:else if mode === StreamingSendMode.WAIT}
			<Clock class="size-icon-sm shrink-0" />
		{:else}
			<CornerDownRight class="size-icon-sm shrink-0" />
		{/if}

		<span>{modeUi.shortLabel}</span>
	</DropdownMenu.Trigger>

	<DropdownMenu.Content align="end" class="w-72">
		{#each STREAMING_SEND_MODES as option (option)}
			{@const ui = STREAMING_SEND_MODE_UI[option]}

			<DropdownMenu.Item class="items-start rounded-md" onSelect={() => select(option)}>
				<Check class={[ICON_CLASS_DEFAULT, 'mt-0.5 shrink-0', option !== mode && 'invisible']} />

				<span class="flex min-w-0 flex-1 flex-col">
					<span class="flex items-center gap-1.5">
						{#if option === StreamingSendMode.LIVE_STEER}
							<Zap class="size-icon-sm shrink-0 text-muted-foreground" />
						{:else if option === StreamingSendMode.QUEUE}
							<ListEnd class="size-icon-sm shrink-0 text-muted-foreground" />
						{:else if option === StreamingSendMode.WAIT}
							<Clock class="size-icon-sm shrink-0 text-muted-foreground" />
						{:else}
							<CornerDownRight class="size-icon-sm shrink-0 text-muted-foreground" />
						{/if}

						<span>{ui.label}</span>
					</span>

					<span class="text-caption text-muted-foreground">{ui.description}</span>
				</span>
			</DropdownMenu.Item>
		{/each}
	</DropdownMenu.Content>
</DropdownMenu.Root>
