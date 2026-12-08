<!-- SPDX-License-Identifier: Apache-2.0 -->
# Notification foundation verification

Verified locally on 2026-12-08 UTC, using Node 24.11.1 and the committed npm
lockfile (`npm ci --ignore-scripts`). No production resource, provider call,
real email, external message or Telegram delivery was used.

- `npm test`: 188 passed, 0 failed, including 15 notification checks/subchecks.
- `npm run typecheck`, `npm run build`, `npm run license:check`, and
  `git diff --check`: exit 0.
- Local Miniflare/workerd exercises actual MailboxDO SQL and named RPC, with the
  actual Agent handler and mocked provider/Queue edges. It verifies the four
  terminal outcomes, missing mail, duplicate triggers, manual/reanalysis
  exclusion, consent defaults and missing binding, archive preservation,
  enqueue-failure separation and private RPC mailbox boundaries.
- The SQLite upgrade test preserves existing email without backfilling receipts.
- OTP tests generate synthetic digits at runtime and verify masking before text
  limits, decimal/hex entity-encoded subject/sender/plain-text body content,
  double-encoded HTML and split-inline candidates, hidden-element/attribute filtering, both consent
  settings, and rejection of an inconsistent ID/value pair.
- Component tests cover loading/error states, OTP disabled while notifications
  are OFF, successful settings merge, reset-to-default through JSON serialization and R2 merge, and failed save without saved-state changes.
- A consent-guard mutation (invert the producer's notifications-enabled check)
  makes the focused tests fail. The original guard was restored afterward.

## Browser checks

The actual local Settings page was checked in Chromium at 1280px and 390px CSS
viewport widths. Both controls initially rendered OFF with the OTP control
disabled. On desktop, enabling both, saving, and reloading retained both values.
On mobile, turning notifications OFF disabled the OTP control while retaining its
preference; saving and reloading preserved that state. Existing display name,
agent prompt and sending-action setting were retained. Neither viewport had
horizontal overflow. The local synthetic mailbox was left with notifications OFF.

The first linked-dependency dev setup was rejected by Vite's serving allow-list;
installing the locked dependencies inside the worktree resolved that boundary
without expanding the allow-list. An initial dependency optimization/HMR reload
reported a React hook error; a full reload resolved it and the checks above then
passed. No application or Access setting was changed to bypass those errors.

## Limits

Save failures are covered by deterministic component/R2 tests, not by forcing
real browser R2 failures. Real Email Routing, deployed Queue/DLQ, cross-Worker
production bindings, external delivery and exactly-once notification delivery are
unverified. Phase 1 intentionally provides no outbox, consumer or delivery retry;
a crash or failed enqueue can lose a notification. Any consumer must deduplicate
Queue deliveries and recheck current consent/existence through the private RPC.
Human review of AI-assisted changes and licensing remains required before merge.
