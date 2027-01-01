import { StreamingSendMode } from '#lib/enums/index.ts';

/** How each streaming send mode reads in the composer picker and settings. */
export const STREAMING_SEND_MODE_UI: Record<
	StreamingSendMode,
	{ description: string; label: string; shortLabel: string; submitTooltip: string }
> = {
	[StreamingSendMode.LIVE_STEER]: {
		description: 'Saves partial reply, interrupts stream, and sends right away',
		label: 'Live steer (interrupt & send)',
		shortLabel: 'Live steer',
		submitTooltip: 'Interrupt & send immediately (Alt+Enter to queue)'
	},
	[StreamingSendMode.QUEUE]: {
		description: 'Waits for the full response or agentic run to finish',
		label: 'Queue after run',
		shortLabel: 'Queue',
		submitTooltip: 'Queue after response finishes (Alt+Enter to send immediately)'
	},
	[StreamingSendMode.STEER]: {
		description: 'Injects after the current step or tool call (default)',
		label: 'Steer after step',
		shortLabel: 'Steer',
		submitTooltip: 'Steer after current step (Alt+Enter to send immediately)'
	},
	[StreamingSendMode.WAIT]: {
		description: 'Keeps your message in the input box until the reply finishes',
		label: 'Wait until finished',
		shortLabel: 'Wait',
		submitTooltip: 'Waiting until reply finishes (Alt+Enter to live steer)'
	}
};

/** The order the modes are listed in the picker: default first, wait last. */
export const STREAMING_SEND_MODES = [
	StreamingSendMode.STEER,
	StreamingSendMode.QUEUE,
	StreamingSendMode.LIVE_STEER,
	StreamingSendMode.WAIT
] as const;

export const STREAMING_SEND_MODE_TEXT = {
	TITLE: 'While generating',
	WAIT_TOAST:
		'Assistant is still answering — wait for it to finish, or press Alt+Enter to live steer.'
} as const;
