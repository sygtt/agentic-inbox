// SPDX-License-Identifier: Apache-2.0
import { DurableObject } from "cloudflare:workers";
import { DeliveryLedger } from "./ledger.ts";
import type { DeliveryStatus, FailureReason, VerifiedTelegramIntegration } from "./contracts.ts";

export class NotificationDO extends DurableObject<Record<string, unknown>> {
	private ledger: DeliveryLedger;
	constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
		super(ctx, env);
		this.ledger = new DeliveryLedger(ctx.storage.sql);
	}
	async claim(eventId: string, now: number) {
		return this.ctx.storage.transactionSync(() => this.ledger.claim(eventId, now));
	}
	async bindGeneration(eventId: string, owner: string, generation: string, now: number) {
		return this.ledger.bindGeneration(eventId, owner, generation, now);
	}
	async finish(eventId: string, owner: string, status: DeliveryStatus, reason: FailureReason | null, now: number, retryAt?: number) {
		return this.ledger.finish(eventId, owner, status, reason, now, retryAt);
	}
	async cleanup(now: number) { this.ledger.cleanup(now); }
	async getIntegration(): Promise<VerifiedTelegramIntegration | null> {
		// Phase 3 supplies encrypted, verified credentials. No environment-token fallback.
		return null;
	}
}
