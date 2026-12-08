// SPDX-License-Identifier: Apache-2.0
import { useEffect } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useUIStore } from "~/hooks/useUIStore";
import api from "~/services/api";
import type { Email } from "~/types";
import { resolvedEmailPath } from "../../shared/email-link";

export default function EmailRedirect() {
	const { mailboxId, emailId } = useParams();
	const navigate = useNavigate();
	const selectEmail = useUIStore((state) => state.selectEmail);
	const { data: email, isError, isFetching } = useQuery<Email>({
		queryKey: ["email-location", mailboxId, emailId],
		queryFn: () => api.getEmail(mailboxId!, emailId!) as Promise<Email>,
		enabled: !!mailboxId && !!emailId,
		staleTime: 0, refetchOnMount: "always",
	});
	useEffect(() => {
		if (!isFetching && !isError && mailboxId && email?.folder_id) {
			selectEmail(email.id);
			navigate(resolvedEmailPath(mailboxId, { id: email.id, folder_id: email.folder_id }), { replace: true });
		}
	}, [mailboxId, email, isFetching, isError, navigate, selectEmail]);
	return <div role="status" className="p-4">{isError || (email && !email.folder_id) ? <>Could not open this email. It may have been deleted. <Link to={`/mailbox/${encodeURIComponent(mailboxId ?? "")}/emails/inbox`}>Open inbox</Link></> : "Opening email…"}</div>;
}
