import type { Tool } from './types.js';

/**
 * Optional built-in demo tools so users can immediately test tool execution
 * and `cutAfterTools` (`waitForTools`) steering with stock `llama-server`.
 */
export function createBuiltinTools(): Tool[] {
	return [
		{
			definition: {
				function: {
					description: 'Get the current UTC date and time in ISO-8601 format.',
					name: 'get_time',
					parameters: {
						properties: {},
						type: 'object'
					}
				},
				type: 'function'
			},
			execute: async () => ({
				content: JSON.stringify({ utc: new Date().toISOString() })
			})
		},
		{
			definition: {
				function: {
					description: 'Evaluate a basic arithmetic expression containing digits, spaces, parentheses, and + - * / operators.',
					name: 'calculate',
					parameters: {
						properties: {
							expression: {
								description: 'Arithmetic expression such as "(12 + 8) * 3"',
								type: 'string'
							}
						},
						required: ['expression'],
						type: 'object'
					}
				},
				type: 'function'
			},
			execute: async (args) => {
				const expr = String(args.expression ?? '').trim();
				if (!/^[0-9+\-*/().\s]+$/.test(expr) || expr.length > 120) {
					return { content: 'Invalid arithmetic expression.', isError: true };
				}
				try {
					const value = Function(`"use strict"; return (${expr});`)() as number;
					if (typeof value !== 'number' || !Number.isFinite(value)) {
						return { content: 'Result is not a finite number.', isError: true };
					}
					return { content: String(value) };
				} catch (err) {
					return {
						content: `Calculation failed: ${err instanceof Error ? err.message : String(err)}`,
						isError: true
					};
				}
			}
		},
		{
			definition: {
				function: {
					description: 'Wait for a short delay (ms) and echo back a message. Useful for testing live steering during tool execution.',
					name: 'delayed_echo',
					parameters: {
						properties: {
							delayMs: {
								description: 'Delay in milliseconds (capped at 5000)',
								type: 'number'
							},
							message: {
								description: 'Message to echo back',
								type: 'string'
							}
						},
						required: ['message'],
						type: 'object'
					}
				},
				type: 'function'
			},
			execute: async (args, signal) => {
				const delayMs = Math.min(Math.max(Number(args.delayMs ?? 800), 0), 5000);
				const message = String(args.message ?? '');
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, delayMs);
					const onAbort = () => {
						clearTimeout(timer);
						reject(new Error('Aborted'));
					};
					if (signal.aborted) {
						onAbort();
						return;
					}
					signal.addEventListener('abort', onAbort, { once: true });
				});
				return { content: JSON.stringify({ delayedMs: delayMs, echoed: message }) };
			}
		}
	];
}
