// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../types";
import { readNotificationContext } from "./context";

const MailboxId = z.string().max(254).email().refine(id => id === id.toLowerCase() && !/[\\/\x00-\x20]/.test(id));
const EmailId = z.string().uuid();

/** Bind only the notification service to this named entrypoint, never the public fetch entrypoint. */
export class NotificationService extends WorkerEntrypoint<Env> {
	async getEmailContext(mailboxId: string, emailId: string) {
		return readNotificationContext(this.env, mailboxId, emailId);
	}
	private async mailbox(rawMailboxId: unknown) {
		const parsed = MailboxId.safeParse(rawMailboxId);
		if (!parsed.success || !await this.env.BUCKET.head(`mailboxes/${parsed.data}.json`)) return null;
		return this.env.MAILBOX.get(this.env.MAILBOX.idFromName(parsed.data));
	}
	async getOutboxStats(mailboxId: string) {
		return (await this.mailbox(mailboxId))?.getNotificationOutboxStats() ?? null;
	}
	async getRecoveryCandidate(mailboxId: string, emailId: string) {
		if (!EmailId.safeParse(emailId).success) return null;
		return (await this.mailbox(mailboxId))?.getNotificationRecoveryCandidate(mailboxId, emailId) ?? null;
	}
	async requeueOutbox(mailboxId: string, emailId: string) {
		if (!EmailId.safeParse(emailId).success) return false;
		return (await this.mailbox(mailboxId))?.requeueNotificationOutbox(mailboxId, emailId) ?? false;
	}
}
