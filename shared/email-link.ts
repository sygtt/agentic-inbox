// SPDX-License-Identifier: Apache-2.0
/** Resolve the current folder after opening a stable message-ID link. */
export function resolvedEmailPath(mailboxId: string, email: { id: string; folder_id: string }): string {
	return `/mailbox/${encodeURIComponent(mailboxId)}/emails/${encodeURIComponent(email.folder_id)}?email=${encodeURIComponent(email.id)}`;
}
