// SPDX-License-Identifier: Apache-2.0

export interface NotificationSettings {
	notificationsEnabled: boolean;
	includeVerificationCodes: boolean;
	summariesEnabled?: boolean;
}

export interface InboundNotificationOutcome {
	type: "email.received.triaged" | "email.received.triage_failed";
	disposition: "action-required" | "review" | null;
	occurredAt: string;
}

/** Queue/DLQ contract: identifiers only. Consumers must recheck settings via RPC. */
export interface InboundNotificationEvent extends InboundNotificationOutcome {
	schemaVersion: 1;
	eventId: string;
	mailboxId: string;
	emailId: string;
}

export interface NotificationEmailContext {
	settings: NotificationSettings;
	mailboxId: string;
	emailId: string;
	receivedAt: string | null;
	folderId: string;
	// All content is untrusted and code-masked, including when code display is ON.
	subject: string;
	sender: string;
	plainText: string;
	verificationCode?: string; // Display only; never include in AI input or logs.
}

export function notificationSettings(settings: unknown): NotificationSettings {
	const value = settings as Record<string, unknown> | null;
	return {
		notificationsEnabled: value?.notificationsEnabled === true,
		includeVerificationCodes: value?.includeVerificationCodes === true,
		summariesEnabled: value?.summariesEnabled === true,
	};
}
