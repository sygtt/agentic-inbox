// SPDX-License-Identifier: Apache-2.0
import { WorkerEntrypoint } from "cloudflare:workers";
import { replayOneNotification, type RecoveryInbox } from "./recovery.ts";
import type { NotificationEnv } from "./index.ts";

/**
 * Optional named service binding only, not a public fetch handler. Operators
 * with ability to attach this capability have deployment-level privileges.
 */
export class NotificationOps extends WorkerEntrypoint<NotificationEnv> {
	private store() {
		return this.env.NOTIFICATION_STATE.get(this.env.NOTIFICATION_STATE.idFromName("telegram"));
	}
	private inbox() {
		return this.env.INBOX_NOTIFICATIONS as unknown as RecoveryInbox;
	}

	async stats(mailboxId: string) {
		try {
			const store = this.store();
			const [outbox, delivery, summary] = await Promise.all([
				this.inbox().getOutboxStats(mailboxId), store.getDeliveryStats(Date.now()), store.getSummaryStats(),
			]);
			let credentialState: "available" | "unpaired" | "unavailable";
			try { credentialState = await store.getIntegration() ? "available" : "unpaired"; }
			catch { credentialState = "unavailable"; }
			return { outbox, delivery, summary, credentialState };
		} catch {
			return { status: "unavailable" } as const;
		}
	}

	async replayOne(mailboxId: string, emailId: string, confirm: unknown) {
		return replayOneNotification(this.inbox(), this.store(), mailboxId, emailId, confirm);
	}
}
