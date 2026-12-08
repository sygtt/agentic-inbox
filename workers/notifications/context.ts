// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { notificationSettings, type NotificationEmailContext } from "../../shared/notifications.ts";
import { normalizeVerificationCodeText } from "../../shared/verification-code.ts";
import { stripHtmlToText } from "../lib/email-content.ts";
import { buildInboundTriageState } from "../lib/email-triage.ts";

const MailboxId = z.string().max(254).email().refine((id) => id === id.toLowerCase() && !/[\\/\x00-\x20]/.test(id));
const EmailId = z.string().uuid();
export const NOTIFICATION_TEXT_LIMIT = 4000;

export interface NotificationSource {
	id: string;
	folder_id: string;
	date: string | null;
	subject: string | null;
	sender: string | null;
	body: string | null;
	features_json: string | null;
}

interface ContextEnv {
	BUCKET: Pick<R2Bucket, "get">;
	MAILBOX: {
		idFromName(name: string): unknown;
		get(id: any): { getNotificationSource(emailId: string): Promise<NotificationSource | null> };
	};
}

function verifiedCode(email: NotificationSource): string | undefined {
	try {
		const features = JSON.parse(email.features_json ?? "null");
		const candidates = buildInboundTriageState(email).email.verificationCodeCandidates;
		const candidate = candidates.find(({ id }) => id === features?.verificationCodeCandidateId);
		return candidate && candidate.value === features?.verificationCodeCandidateValue ? candidate.value : undefined;
	} catch {
		return undefined;
	}
}

function maskedText(value: string | null, limit: number, code?: string): string {
	let text = normalizeVerificationCodeText(stripHtmlToText(value ?? ""));
	if (code) text = text.replaceAll(code, "[verification code]");
	// Mask every numeric candidate before truncating, including beyond the triage candidate limit.
	return text.replace(/\d{4,}/g, "[verification code]").slice(0, limit);
}

/** Null means invalid/missing mailbox or message. No public HTTP route calls this capability. */
export async function readNotificationContext(env: ContextEnv, rawMailboxId: unknown, rawEmailId: unknown): Promise<NotificationEmailContext | null> {
	const mailbox = MailboxId.safeParse(rawMailboxId);
	const emailId = EmailId.safeParse(rawEmailId);
	if (!mailbox.success || !emailId.success) return null;
	const mailboxId = mailbox.data;
	const object = await env.BUCKET.get(`mailboxes/${mailboxId}.json`);
	if (!object) return null;
	const settings = notificationSettings(await object.json());
	const email = await env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId)).getNotificationSource(emailId.data);
	if (!email || email.id !== emailId.data) return null;
	const code = verifiedCode(email);
	return {
		mailboxId, emailId: email.id, settings, receivedAt: email.date, folderId: email.folder_id,
		subject: maskedText(email.subject, 500, code),
		sender: maskedText(email.sender, 320, code),
		plainText: maskedText(email.body, NOTIFICATION_TEXT_LIMIT, code),
		...(settings.notificationsEnabled && settings.includeVerificationCodes && code ? { verificationCode: code } : {}),
	};
}
