// SPDX-License-Identifier: Apache-2.0
// Modified in the sygtt/agentic-inbox fork; see Git history.
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Badge, Button, Input, Checkbox, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { RobotIcon, ArrowCounterClockwiseIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useParams } from "react-router";
import { useMailbox, useUpdateMailbox } from "~/queries/mailboxes";

// Placeholder shown in the textarea when no custom prompt is set.
// The authoritative default prompt lives in workers/agent/index.ts (DEFAULT_SYSTEM_PROMPT).
const PROMPT_PLACEHOLDER = `You are an email assistant that helps manage this inbox. You read emails, draft replies, and help organize conversations.\n\nWrite like a real person. Short, direct, flowing prose. Plain text only.\n\n(Leave empty to use the full built-in default prompt)`;

export default function SettingsRoute() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const toastManager = useKumoToastManager();
	const { data: mailbox, isError, refetch } = useMailbox(mailboxId);
	const updateMailboxMutation = useUpdateMailbox();

	const [displayName, setDisplayName] = useState("");
	const [agentPrompt, setAgentPrompt] = useState("");
	const [showSendingActions, setShowSendingActions] = useState(true);
	const [notificationsEnabled, setNotificationsEnabled] = useState(false);
	const [includeVerificationCodes, setIncludeVerificationCodes] = useState(false);
	const [summariesEnabled, setSummariesEnabled] = useState(false);
	const [isSaving, setIsSaving] = useState(false);

	useEffect(() => {
		if (mailbox) {
			setDisplayName(mailbox.settings?.fromName || mailbox.name || "");
			setAgentPrompt(mailbox.settings?.agentSystemPrompt || "");
			setShowSendingActions(mailbox.settings?.showSendingActions !== false);
			setNotificationsEnabled(mailbox.settings?.notificationsEnabled === true);
			setIncludeVerificationCodes(mailbox.settings?.includeVerificationCodes === true);
			setSummariesEnabled(mailbox.settings?.summariesEnabled === true);
		}
	}, [mailbox]);

	const handleSave = async () => {
		if (!mailbox || !mailboxId) return;
		setIsSaving(true);
		const settings = {
			...mailbox.settings,
			fromName: displayName,
			showSendingActions,
			notificationsEnabled,
			includeVerificationCodes,
			summariesEnabled,
			agentSystemPrompt: agentPrompt.trim(),
		};
		try {
			await updateMailboxMutation.mutateAsync({ mailboxId, settings });
			toastManager.add({ title: "Settings saved!" });
		} catch {
			toastManager.add({
				title: "Failed to save settings",
				variant: "error",
			});
		} finally {
			setIsSaving(false);
		}
	};

	const handleResetPrompt = () => {
		setAgentPrompt("");
	};

	if (isError && !mailbox) return <div role="alert" className="p-6">Could not load settings. <Button onClick={() => refetch()}>Retry</Button></div>;

	if (!mailbox) {
		return (
			<div className="flex justify-center py-20">
				<Loader size="lg" />
			</div>
		);
	}

	const isCustomPrompt = agentPrompt.trim().length > 0;

	return (
		<div className="max-w-2xl px-4 pb-24 pt-4 md:px-8 md:py-6 h-full overflow-y-auto">
			<h1 className="text-lg font-semibold text-kumo-default mb-6">Settings</h1>
 <p className="mb-6"><Link to="/appearance" className="text-kumo-link underline">アプリ共通の外観設定</Link></p>

			<div className="space-y-6">
				{/* Account */}
				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5">
					<div className="text-sm font-medium text-kumo-default mb-4">
						Account
					</div>
					<div className="space-y-3">
						<Input
							label="Display Name"
							value={displayName}
							onChange={(e) => setDisplayName(e.target.value)}
						/>
						<Input label="Email" type="email" value={mailbox.email} disabled />
					</div>
				</div>

				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5">
					<Checkbox label="Show sending actions" checked={showSendingActions} onCheckedChange={(checked) => setShowSendingActions(checked === true)} disabled={isSaving} />
					<p className="mt-2 text-xs text-kumo-subtle">Show compose, reply, forward and draft editing actions for this mailbox. Drafts remain readable. This does not disable sending APIs.</p>
				</div>

				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5 space-y-3">
					<Checkbox label="Enable notifications" checked={notificationsEnabled} onCheckedChange={(checked) => setNotificationsEnabled(checked === true)} disabled={isSaving} />
					<Checkbox label="Include verification codes" checked={includeVerificationCodes} onCheckedChange={(checked) => setIncludeVerificationCodes(checked === true)} disabled={isSaving || !notificationsEnabled} />
					<Checkbox label="Include Japanese AI summary" checked={summariesEnabled} onCheckedChange={(checked) => setSummariesEnabled(checked === true)} disabled={isSaving || !notificationsEnabled} />
					<p className="text-xs text-kumo-subtle">Summary is off by default and requires an evaluated model configured by the operator. Masked mail text is processed by Workers AI when enabled.</p>
					<p className="text-xs text-kumo-subtle">Notifications require a separately configured notification service. Verification codes are excluded by default.</p>
				</div>

				{/* Agent System Prompt */}
				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5">
					<div className="flex items-center justify-between mb-4">
						<div className="flex items-center gap-2">
							<RobotIcon size={16} weight="duotone" className="text-kumo-subtle" />
							<span className="text-sm font-medium text-kumo-default">
								AI Agent Prompt
							</span>
							{isCustomPrompt ? (
								<Badge variant="primary">Custom</Badge>
							) : (
								<Badge variant="secondary">Default</Badge>
							)}
						</div>
						{isCustomPrompt && (
							<Button
								variant="ghost"
								size="xs"
								icon={<ArrowCounterClockwiseIcon size={14} />}
								onClick={handleResetPrompt}
							>
								Reset to default
							</Button>
						)}
					</div>
					<p className="text-xs text-kumo-subtle mb-3">
						Customize how the AI agent behaves for this mailbox.
						Leave empty to use the built-in default prompt.
					</p>
					<textarea
						value={agentPrompt}
						onChange={(e) => setAgentPrompt(e.target.value)}
						placeholder={PROMPT_PLACEHOLDER}
						rows={12}
						className="w-full resize-y rounded-lg border border-kumo-line bg-kumo-recessed px-3 py-2 text-xs text-kumo-default placeholder:text-kumo-subtle focus:outline-none focus:ring-1 focus:ring-kumo-ring font-mono leading-relaxed"
					/>
					<p className="text-xs text-kumo-subtle mt-2">
						The prompt is sent as the system message to the AI model.
						It controls the agent's personality, writing style, and behavior rules.
					</p>
				</div>

				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5">
					<div className="text-sm font-medium text-kumo-default mb-2">Swipes</div>
					<p className="text-xs leading-relaxed text-kumo-subtle">
						On mobile inbox rows, swipe left to archive and swipe right to mark read or unread. Long press a row for quick actions.
					</p>
				</div>

				{/* Save */}
				<div className="flex justify-end">
					<Button variant="primary" onClick={handleSave} loading={isSaving}>
						Save Changes
					</Button>
				</div>
			</div>
		</div>
	);
}
