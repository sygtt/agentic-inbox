// SPDX-License-Identifier: Apache-2.0
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../types";
import { readNotificationContext } from "./context";

/** Bind only the notification service to this named entrypoint, never the public fetch entrypoint. */
export class NotificationService extends WorkerEntrypoint<Env> {
	async getEmailContext(mailboxId: string, emailId: string) {
		return readNotificationContext(this.env, mailboxId, emailId);
	}
}
