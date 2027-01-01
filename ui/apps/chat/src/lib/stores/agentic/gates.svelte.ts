/**
 * AgenticGates - User interaction gates for the agentic loop
 *
 * Owns the state the loop waits on between turns: tool permission requests,
 * turn-limit continue prompts and queued steering messages. The loop awaits
 * requestPermission/requestContinue; the UI resolves them through
 * resolvePermission/resolveContinue. Owned by agenticStore, no host coupling.
 */

import { ToolPermissionDecision } from '#lib/enums/index.ts';
// direct imports between stores, not via the barrel, to avoid circular deps
import { conversationsStore } from '#lib/stores/conversations/index.svelte.ts';
import { permissionsStore } from '#lib/stores/permissions.svelte.ts';
import { toolsStore } from '#lib/stores/tools.svelte.ts';
import type {
	DatabaseMessageExtra,
	PendingPermissionRequest,
	SteeringMessage
} from '#lib/types/index.ts';
import { SvelteMap } from 'svelte/reactivity';

let nextQueuedMessageSeq = 0;

function createQueuedMessageId(): string {
	nextQueuedMessageSeq += 1;

	return `queued-${Date.now()}-${nextQueuedMessageSeq}`;
}

export class AgenticGates {
	/** Resolve functions for pending continue Promises; nothing derives from this map */
	private continueResolvers = new SvelteMap<string, (shouldContinue: boolean) => void>();
	/** Dedicated reactive state for pending continue requests (turn limit reached) */
	private pendingContinueRequests = new SvelteMap<string, boolean>();

	/** Dedicated reactive state for pending permission requests (ensures immediate UI updates) */
	private pendingPermissions = new SvelteMap<string, PendingPermissionRequest | null>();
	/** Resolve functions for pending permission Promises; nothing derives from this map */
	private permissionResolvers = new SvelteMap<string, (decision: ToolPermissionDecision) => void>();

	/** Reactive: FIFO queue of steering/queued messages per conversation */
	private steeringMessages = new SvelteMap<string, SteeringMessage[]>();

	/**
	 * Drop all pending gate state for a conversation, including queued steering messages.
	 */
	clear(conversationId: string): void {
		this.pendingPermissions.set(conversationId, null);
		this.permissionResolvers.delete(conversationId);
		this.pendingContinueRequests.set(conversationId, false);
		this.continueResolvers.delete(conversationId);
		this.steeringMessages.delete(conversationId);
	}

	/**
	 * Clear per-run permission/continue gates when starting a new agentic flow,
	 * preserving any remaining queued messages and demoting them so they wait
	 * for the new run to finish unless explicitly promoted.
	 */
	clearRunGates(conversationId: string): void {
		this.pendingPermissions.set(conversationId, null);
		this.permissionResolvers.delete(conversationId);
		this.pendingContinueRequests.set(conversationId, false);
		this.continueResolvers.delete(conversationId);

		const queued = this.steeringMessages.get(conversationId);

		if (queued && queued.length > 0) {
			this.steeringMessages.set(
				conversationId,
				queued.map((msg) =>
					msg.interruptsLoop === false ? msg : { ...msg, interruptsLoop: false }
				)
			);
		}
	}

	/**
	 * Clear all pending steering messages without consuming them.
	 */
	clearSteeringMessage(conversationId: string): void {
		this.steeringMessages.delete(conversationId);
	}

	/**
	 * Consume and return all pending steering messages for a conversation.
	 */
	consumeAllPendingSteeringMessages(conversationId: string): SteeringMessage[] {
		const queue = this.steeringMessages.get(conversationId);

		if (!queue || queue.length === 0) return [];

		this.steeringMessages.delete(conversationId);

		return queue;
	}

	/**
	 * Consume and return the next pending steering message (FIFO) for re-sending.
	 * Called by chatStore after the agentic flow exits.
	 */
	consumePendingSteeringMessage(conversationId: string): SteeringMessage | null {
		const queue = this.steeringMessages.get(conversationId);

		if (!queue || queue.length === 0) return null;

		const [first, ...rest] = queue;

		if (rest.length === 0) {
			this.steeringMessages.delete(conversationId);
		} else {
			this.steeringMessages.set(conversationId, rest);
		}

		return first;
	}

	getPendingContinueRequest(conversationId: string): boolean {
		return this.pendingContinueRequests.get(conversationId) ?? false;
	}

	getPendingPermissionRequest(conversationId: string): PendingPermissionRequest | null {
		return this.pendingPermissions.get(conversationId) ?? null;
	}

	getPendingSteeringMessageContent(conversationId: string): string | null {
		return this.steeringMessages.get(conversationId)?.[0]?.content ?? null;
	}

	getPendingSteeringMessageExtras(conversationId: string): DatabaseMessageExtra[] | undefined {
		return this.steeringMessages.get(conversationId)?.[0]?.extras;
	}

	getPendingSteeringMessages(conversationId: string): SteeringMessage[] {
		return this.steeringMessages.get(conversationId) ?? [];
	}

	hasPendingSteeringMessage(conversationId: string): boolean {
		return (this.steeringMessages.get(conversationId)?.length ?? 0) > 0;
	}

	/**
	 * Append a steering/queued message to the conversation's queue.
	 * When `interruptsLoop` is true (default), the active agentic loop exits at the
	 * next safe turn boundary so the message can be sent. When false, it waits until
	 * the full agentic run finishes.
	 */
	injectSteeringMessage(
		conversationId: string,
		content: string,
		extras?: DatabaseMessageExtra[],
		options?: { inTurn?: boolean; interruptsLoop?: boolean }
	): void {
		const existing = this.steeringMessages.get(conversationId) ?? [];

		this.steeringMessages.set(conversationId, [
			...existing,
			{
				content,
				extras,
				id: createQueuedMessageId(),
				interruptsLoop: options?.interruptsLoop ?? true,
				inTurn: options?.inTurn
			}
		]);
	}

	/**
	 * Prepend a steering message to the front of the queue (used for Live Steer).
	 */
	prependSteeringMessage(
		conversationId: string,
		content: string,
		extras?: DatabaseMessageExtra[],
		options?: { inTurn?: boolean; interruptsLoop?: boolean }
	): void {
		const existing = this.steeringMessages.get(conversationId) ?? [];

		this.steeringMessages.set(conversationId, [
			{
				content,
				extras,
				id: createQueuedMessageId(),
				interruptsLoop: options?.interruptsLoop ?? true,
				inTurn: options?.inTurn
			},
			...existing
		]);
	}

	/**
	 * Move the queued message at `index` to the front of the queue and mark it to interrupt.
	 */
	promoteSteeringMessage(conversationId: string, index: number): void {
		const existing = this.steeringMessages.get(conversationId);

		if (!existing || index < 0 || index >= existing.length) return;

		const target = { ...existing[index], interruptsLoop: true };
		const rest = existing.filter((_, i) => i !== index);

		this.steeringMessages.set(conversationId, [target, ...rest]);
	}

	/**
	 * Remove and return the queued message at `index`.
	 */
	removeSteeringMessage(conversationId: string, index: number): SteeringMessage | null {
		const existing = this.steeringMessages.get(conversationId);

		if (!existing || index < 0 || index >= existing.length) return null;

		const removed = existing[index];
		const rest = existing.filter((_, i) => i !== index);

		if (rest.length === 0) {
			this.steeringMessages.delete(conversationId);
		} else {
			this.steeringMessages.set(conversationId, rest);
		}

		return removed;
	}

	async requestContinue(conversationId: string, signal?: AbortSignal): Promise<boolean> {
		this.pendingContinueRequests.set(conversationId, true);

		return new Promise<boolean>((resolve) => {
			if (signal?.aborted) {
				this.pendingContinueRequests.set(conversationId, false);
				resolve(false);

				return;
			}

			this.continueResolvers.set(conversationId, (shouldContinue) => {
				this.pendingContinueRequests.set(conversationId, false);
				resolve(shouldContinue);
			});

			signal?.addEventListener(
				'abort',
				() => {
					const resolver = this.continueResolvers.get(conversationId);

					if (resolver) {
						this.continueResolvers.delete(conversationId);
						this.pendingContinueRequests.set(conversationId, false);
						resolve(false);
					}
				},
				{ once: true }
			);
		});
	}

	async requestPermission(
		conversationId: string,
		toolName: string,
		serverLabel: string,
		toolCallId: string,
		signal?: AbortSignal
	): Promise<ToolPermissionDecision> {
		const permissionKey = toolsStore.getPermissionKey(toolName);
		// the run's own conversation decides, not the one on screen: a run goes on in the background
		const conversation =
			conversationsStore.conversations.find((c) => c.id === conversationId) ?? null;

		if (
			permissionsStore.runsWithoutAsking(
				permissionKey,
				conversationsStore.preferences.permissionMode(conversation)
			)
		) {
			return ToolPermissionDecision.ONCE;
		}

		this.pendingPermissions.set(conversationId, { serverLabel, toolCallId, toolName });

		return new Promise<ToolPermissionDecision>((resolve) => {
			if (signal?.aborted) {
				this.pendingPermissions.set(conversationId, null);
				resolve(ToolPermissionDecision.DENY);

				return;
			}

			this.permissionResolvers.set(conversationId, (decision) => {
				this.pendingPermissions.set(conversationId, null);

				if (decision === ToolPermissionDecision.ALWAYS && permissionKey) {
					permissionsStore.allowTool(permissionKey);
				} else if (decision === ToolPermissionDecision.ALWAYS_SERVER) {
					const serverToolKeys = toolsStore.allTools
						.filter((t) =>
							t.serverName
								? t.serverName === serverLabel
								: toolsStore.getToolServerLabel(t.definition.function.name) === serverLabel
						)
						.map((t) => toolsStore.getPermissionKey(t.definition.function.name)!)
						.filter((k): k is string => k !== null);

					permissionsStore.allowTools(serverToolKeys);
				}

				resolve(decision);
			});

			signal?.addEventListener(
				'abort',
				() => {
					const resolver = this.permissionResolvers.get(conversationId);

					if (resolver) {
						this.permissionResolvers.delete(conversationId);
						this.pendingPermissions.set(conversationId, null);
						resolve(ToolPermissionDecision.DENY);
					}
				},
				{ once: true }
			);
		});
	}

	resolveContinue(conversationId: string, shouldContinue: boolean): void {
		const resolver = this.continueResolvers.get(conversationId);

		if (resolver) {
			this.continueResolvers.delete(conversationId);
			resolver(shouldContinue);
		}
	}

	resolvePermission(conversationId: string, decision: ToolPermissionDecision): void {
		const resolver = this.permissionResolvers.get(conversationId);

		if (resolver) {
			this.permissionResolvers.delete(conversationId);
			resolver(decision);
		}
	}

	/**
	 * Whether any queued steering message should interrupt the active agentic loop
	 * at the next safe turn boundary.
	 */
	shouldInterruptLoop(conversationId: string): boolean {
		return (
			this.steeringMessages.get(conversationId)?.some((msg) => msg.interruptsLoop !== false) ??
			false
		);
	}

	/**
	 * Update the content/extras of the queued message at `index`.
	 */
	updateSteeringMessage(
		conversationId: string,
		index: number,
		content: string,
		extras?: DatabaseMessageExtra[]
	): void {
		const existing = this.steeringMessages.get(conversationId);

		if (!existing || index < 0 || index >= existing.length) return;

		this.steeringMessages.set(
			conversationId,
			existing.map((msg, i) => (i === index ? { ...msg, content, extras } : msg))
		);
	}
}
