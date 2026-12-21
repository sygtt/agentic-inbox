// SPDX-License-Identifier: Apache-2.0
import type { SummaryAI, SummaryOutcome } from "./summary.ts";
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
	AI?: SummaryAI;
	NOTIFICATION_SUMMARY_MODEL?: string;
}
export default {
	// No public routes or management endpoints on the delivery Worker.
	fetch() { return new Response("Not found", { status: 404 }); },
	async queue(batch: MessageBatch<unknown>, env: NotificationEnv, ctx: ExecutionContext) {
		const store = env.NOTIFICATION_STATE.get(env.NOTIFICATION_STATE.idFromName("telegram"));
		const outcomes: Partial<Record<SummaryOutcome, number>> = {};
		await consumeBatch(batch.messages, store, env.INBOX_NOTIFICATIONS, env.APP_ORIGIN, {
			summary: { ai: env.AI, model: env.NOTIFICATION_SUMMARY_MODEL, onOutcome: outcome => {
				outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
			} },
		});
		if (Object.keys(outcomes).length) {
			ctx.waitUntil(Promise.resolve().then(() => store.recordSummaryOutcomes(outcomes)).catch(() => {
				console.warn("notification_summary_metrics", { reason: "write_unavailable" });
			}));
		}
	},
	async scheduled(_event: ScheduledController, env: NotificationEnv) {
		await env.NOTIFICATION_STATE.get(env.NOTIFICATION_STATE.idFromName("telegram")).cleanup(Date.now());
	},
} satisfies ExportedHandler<NotificationEnv>;
