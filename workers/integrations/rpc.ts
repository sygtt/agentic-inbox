// SPDX-License-Identifier: Apache-2.0
import { WorkerEntrypoint } from "cloudflare:workers";
import type { NotificationEnv } from "../notification-delivery/index.ts";
export class NotificationAdmin extends WorkerEntrypoint<NotificationEnv> {
 async manage(session:string,command:unknown) {
  return this.env.NOTIFICATION_STATE.get(this.env.NOTIFICATION_STATE.idFromName("telegram")).manageIntegration(session,command);
 }
}
