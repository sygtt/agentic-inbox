// SPDX-License-Identifier: Apache-2.0
import { DurableObject } from "cloudflare:workers";
import { IntegrationState } from "../integrations/state.ts";
import type { KeyEnv } from "../integrations/crypto.ts";
import type { SummaryOutcome } from "./summary.ts";
import { DeliveryLedger } from "./ledger.ts";
import type { DeliveryStatus, FailureReason, VerifiedTelegramIntegration } from "./contracts.ts";

export class NotificationDO extends DurableObject<KeyEnv> {
	private ledger: DeliveryLedger;
	private integrations: IntegrationState;
	constructor(ctx: DurableObjectState, env: KeyEnv) {
		super(ctx, env);
		this.ledger = new DeliveryLedger(ctx.storage.sql);
		this.integrations = new IntegrationState(ctx.storage.sql, env, fn => ctx.storage.transactionSync(fn));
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
	async prepareDeliveryRecovery(eventId: string, generation: string, now: number) {
		return this.ctx.storage.transactionSync(() => this.ledger.prepareRecovery(eventId, generation, now));
	}
	async getDeliveryStats(now: number) { return this.ledger.stats(now); }
	async recordSummaryOutcomes(outcomes: Partial<Record<SummaryOutcome, number>>) {
		this.ctx.storage.transactionSync(() => this.ledger.recordSummaryOutcomes(outcomes, Date.now()));
	}
	async getSummaryStats() { return this.ledger.summaryStats(Date.now()); }
	async cleanup(now: number) { this.ledger.cleanup(now); this.integrations.cleanup(); }
	async manageIntegration(session:string, command:unknown) { return this.integrations.manage(session,command); }
	async getIntegration(): Promise<VerifiedTelegramIntegration | null> {
		return this.integrations.getIntegration();
	}
}
