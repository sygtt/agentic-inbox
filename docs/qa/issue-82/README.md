<!-- SPDX-License-Identifier: Apache-2.0 -->
# Issue #82 verification

The independent delivery Worker is tested with synthetic in-memory credentials
and email content only. No real Telegram sends, AI calls, production settings,
secrets, resource creation or deployment were used.

## Automated checks

`tests/notification-delivery.test.ts` covers successful/failure notifications,
OTP display and copy metadata with consent and five-minute boundaries, latest
OFF/deletion/generation checks, replay age/retention, concurrent claims, stale
owners, lease recovery, rate-limit deadlines, bounded errors/timeout, individual
Queue acknowledgement/retry, unknown contracts, current-folder URL generation and
the redirect component's loading/error/fresh-read/selection behavior. It uses
Node SQLite and an actual Miniflare SQLite-backed NotificationDO for RPC claims.

The route test now requires the resolved email ID to be selected before
navigation. The assertion fails against the initial implementation and passes
with the correction. Selection belongs to the new redirect route so existing
desktop row-click and mobile history behavior are unchanged. Inverting the
consumer consent condition also makes the focused tests fail.

URL-selected detail now uses the existing thread-aware read handler at either
viewport width, including messages outside the loaded list. Composing, stale
selection and repeated detail callbacks remain excluded. The desktop regression
assertion fails before this correction and passes afterward; row-click and
history selection behavior are unchanged.

Commands: `npm test`, `npm run typecheck`, `npm run build`,
`npm run license:check`, `git diff --check origin/main...HEAD`,
`npx tsc -p tsconfig.notifications.jsonc`, and
`npx wrangler deploy --dry-run --config wrangler.notifications.jsonc --outdir dist/notifications`.
The last command is a local bundle check, not deployment.

## Local browser checks (2026-12-09)

Using the actual Vite UI and isolated local R2/SQLite with example.com addresses:

1. Create a synthetic mailbox with sending actions hidden and notifications OFF.
   Seed 31 synthetic inbox messages, with the notification target older than the
   first 25 rows. No production mailbox data is involved.
2. Open `/mailbox/<encoded-mailbox>/email/<email-id>` with a fresh page load at
   1280px and 390px widths. The target detail and body appear despite the target
   being absent from the first list page. Mobile previous/next are disabled when
   that target is outside the loaded list, consistent with existing navigation.
3. Move the synthetic target to Archive using the local API. Open the same
   stable link at both widths. It resolves to `/emails/archive?email=<email-id>`
   and displays the correct detail.

Initial Vite dependency-path denial and duplicate development-module cache errors
were isolated to the local test setup. Dependencies were copied inside the
worktree and the development cache regenerated without widening the filesystem
allowlist or changing the committed config/lockfile. Fresh page loads then passed.

## Unverified

Real Telegram clients' copy actions, Cloudflare Access login round-trip, deployed
cross-Worker RPC, actual Cloudflare Queue/DLQ transitions and live sends remain
unverified. The production credential provider intentionally returns no
integration until Phase 3. Exactly-once is not promised, and Phase 1 enqueue loss
remains until the Phase 5 outbox. See ARCHITECTURE and DEVELOPMENT for retention,
replay, failure and rollback constraints. Human licensing review is still needed.
