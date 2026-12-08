// SPDX-License-Identifier: Apache-2.0
// Modified in the sygtt/agentic-inbox fork; see Git history.
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { InboundNotificationEvent } from "../shared/notifications";

import type { IntegrationManager } from "../shared/integrations";

export interface Env extends Cloudflare.Env {
	POLICY_AUD: string;
	TEAM_DOMAIN: string;
	TYPESAFE_API_KEY?: string;
	NOTIFICATION_ADMIN?: IntegrationManager;
	NOTIFICATION_QUEUE?: Queue<InboundNotificationEvent>;
}
