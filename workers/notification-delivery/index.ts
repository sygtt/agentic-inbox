// SPDX-License-Identifier: Apache-2.0
import { consumeBatch } from "./consumer.ts";
import type { InboxReader } from "./contracts.ts";
import type { NotificationDO } from "./durable-object.ts";
export { NotificationAdmin } from "../integrations/rpc.ts";
export { NotificationOps } from "./operations.ts";
export { NotificationDO } from "./durable-object.ts";

export interface NotificationEnv {
	NOTIFICATION_STATE: DurableObjectNamespace<NotificationDO>;
	INBOX_NOTIFICATIONS: InboxReader;
	APP_ORIGIN: string;
}
export default {
	// No public routes or management endpoints on the delivery Worker.
	fetch() { return new Response("Not found", { status: 404 }); },
	async queue(batch: MessageBatch<unknown>, env: NotificationEnv) {
		const store = env.NOTIFICATION_STATE.get(env.NOTIFICATION_STATE.idFromName("telegram"));
		await consumeBatch(batch.messages, store, env.INBOX_NOTIFICATIONS, env.APP_ORIGIN);
	},
	async scheduled(_event: ScheduledController, env: NotificationEnv) {
		await env.NOTIFICATION_STATE.get(env.NOTIFICATION_STATE.idFromName("telegram")).cleanup(Date.now());
	},
} satisfies ExportedHandler<NotificationEnv>;
