import { randomUUID } from 'node:crypto';
import type { InboxItem, InboxTarget, SteerDelivery } from './types.js';

/**
 * Durable per-session inbox modeled on DSH's two-target queue:
 * - `next-step`: steering messages claimed inside the active turn before the next LLM step.
 * - `next-turn`: follow-up messages claimed only after the active turn finishes cleanly.
 */
export class DurableInbox {
	private items: InboxItem[] = [];

	constructor(initial: InboxItem[] = []) {
		this.items = [...initial];
	}

	push(target: InboxTarget, content: string, delivery: SteerDelivery = 'boundary'): InboxItem {
		const item: InboxItem = {
			content,
			createdAt: Date.now(),
			delivery,
			id: `inbox-${randomUUID().slice(0, 8)}`,
			target
		};

		this.items.push(item);

		return item;
	}

	prepend(target: InboxTarget, content: string, delivery: SteerDelivery = 'cut'): InboxItem {
		const item: InboxItem = {
			content,
			createdAt: Date.now(),
			delivery,
			id: `inbox-${randomUUID().slice(0, 8)}`,
			target
		};

		this.items.unshift(item);

		return item;
	}

	hasNextStep(): boolean {
		return this.items.some((item) => item.target === 'next-step');
	}

	hasNextTurn(): boolean {
		return this.items.some((item) => item.target === 'next-turn');
	}

	/** Claim all pending `next-step` steering items in FIFO order. */
	claimNextStep(): InboxItem[] {
		const claimed: InboxItem[] = [];
		const remaining: InboxItem[] = [];

		for (const item of this.items) {
			if (item.target === 'next-step') claimed.push(item);
			else remaining.push(item);
		}

		this.items = remaining;

		return claimed;
	}

	/** Claim the oldest `next-turn` queued item (FIFO). */
	claimNextTurn(): InboxItem | null {
		const idx = this.items.findIndex((item) => item.target === 'next-turn');

		if (idx === -1) return null;

		const [item] = this.items.splice(idx, 1);

		return item;
	}

	update(id: string, content: string): InboxItem | null {
		const item = this.items.find((i) => i.id === id);

		if (!item) return null;

		item.content = content;

		return item;
	}

	remove(id: string): InboxItem | null {
		const idx = this.items.findIndex((i) => i.id === id);

		if (idx === -1) return null;

		const [removed] = this.items.splice(idx, 1);

		return removed;
	}

	/** Promote any queued item to the front of `next-step` with `cut` delivery. */
	promoteToLiveSteer(id: string): InboxItem | null {
		const idx = this.items.findIndex((i) => i.id === id);

		if (idx === -1) return null;

		const [item] = this.items.splice(idx, 1);

		item.target = 'next-step';
		item.delivery = 'cut';
		this.items.unshift(item);

		return item;
	}

	clear(): InboxItem[] {
		const all = [...this.items];

		this.items = [];

		return all;
	}

	snapshot(): InboxItem[] {
		return this.items.map((item) => ({ ...item }));
	}
}
