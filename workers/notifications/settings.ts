// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

/** Preserve unrelated settings, while rejecting coercion of notification consent. */
export const MailboxSettingsSchema = z.object({
	notificationsEnabled: z.boolean().optional(),
	includeVerificationCodes: z.boolean().optional(),
	summariesEnabled: z.boolean().optional(),
}).passthrough();

export async function saveMailboxSettings(bucket: Pick<R2Bucket, "get" | "put">, mailboxId: string, input: unknown) {
	const patch = MailboxSettingsSchema.parse(input);
	const key = `mailboxes/${mailboxId}.json`;
	const old = await bucket.get(key);
	if (!old) return null;
	const settings = { ...MailboxSettingsSchema.parse(await old.json()), ...patch };
	await bucket.put(key, JSON.stringify(settings));
	return settings;
}
