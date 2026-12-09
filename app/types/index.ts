// SPDX-License-Identifier: Apache-2.0
// Modified in the sygtt/agentic-inbox fork; see Git history.
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

export interface SignatureSettings {
	enabled: boolean;
	text: string;
	html?: string;
}

export interface MailboxSettings {
	notificationsEnabled?: boolean;
	includeVerificationCodes?: boolean;
	summariesEnabled?: boolean;
	showSendingActions?: boolean;
	fromName?: string;
	forwarding?: { enabled: boolean; email: string };
	signature?: SignatureSettings;
	autoReply?: { enabled: boolean; subject: string; message: string };
	agentSystemPrompt?: string;
}

export interface Mailbox {
	id: string;
	email: string;
	name: string;
	settings?: MailboxSettings;
}

export interface Email {
	id: string;
	thread_id?: string | null;
	folder_id?: string | null;
	is_draft?: number | boolean;
	subject: string;
	sender: string;
	recipient: string;
	envelope_recipient?: string | null;
	cc?: string;
	bcc?: string;
	date: string;
	read: boolean;
	starred: boolean;
	body?: string | null;
	in_reply_to?: string | null;
	email_references?: string | null;
	message_id?: string | null;
	raw_headers?: string | null;
	trashed_at?: string | null;
	attachments?: Attachment[];
	has_attachment?: boolean;
	tags?: EmailTag[];
	snippet?: string | null;
	// Thread aggregate fields (only present in threaded list view)
	thread_count?: number;
	thread_unread_count?: number;
	thread_has_triage_error?: boolean;
	participants?: string;
	needs_reply?: boolean;
	has_draft?: boolean;
}

export interface EmailTag {
	tag: string;
	provenance: "manual" | "rule" | "agent" | "system" | string;
}

export interface EmailTriageAnalysis {
	schemaVersion: number;
	policyVersion: number;
	model: string;
	features: import("../../workers/lib/email-triage").TriageFeatures;
	predictedDisposition: import("../../workers/lib/email-triage").TriageDisposition;
	analyzedAt: string;
}

export interface Attachment {
	id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id?: string;
	disposition?: string;
}

export interface Folder {
	id: string;
	name: string;
	unreadCount: number;
}
