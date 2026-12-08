// SPDX-License-Identifier: Apache-2.0
import { notificationSettings, type InboundNotificationEvent, type InboundNotificationOutcome } from "../../shared/notifications.ts";

interface ProducerEnv {
	BUCKET: Pick<R2Bucket, "get">;
	NOTIFICATION_QUEUE?: Pick<Queue<InboundNotificationEvent>, "send">;
}

/** Best effort, deliberately outside triage error handling. Never log upstream error text. */
export async function enqueueInboundNotification(
	env: ProducerEnv, mailboxId: string, emailId: string, outcome: InboundNotificationOutcome | null | undefined,
	log: (...values: unknown[]) => void = console.error,
): Promise<void> {
	if (!outcome) return;
	let stage = "settings_read_failed";
	try {
		const object = await env.BUCKET.get(`mailboxes/${mailboxId}.json`);
		if (!object || !notificationSettings(await object.json()).notificationsEnabled) return;
		stage = "binding_missing";
		if (!env.NOTIFICATION_QUEUE) throw new Error();
		stage = "queue_send_failed";
		await env.NOTIFICATION_QUEUE.send({
			schemaVersion: 1,
			eventId: JSON.stringify(["inbound-v1", mailboxId, emailId]),
			mailboxId, emailId, ...outcome,
		});
	} catch {
		log("Inbound notification unavailable", { mailboxId, emailId, error: stage });
	}
}
