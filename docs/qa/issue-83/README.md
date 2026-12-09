<!-- SPDX-License-Identifier: Apache-2.0 -->
# Issue #83 verification

All credentials and chat values were generated synthetically inside tests. No
production keys, real account data, Telegram/AI calls or deployments were used.

Integration tests exercise ephemeral Node SQLite and AES-GCM, scoped ciphertext,
missing/wrong/version-mismatched keys, strict tokens, no credential replies,
private nonce/session pairing and rejected group/stale/replay paths, explicit
synthetic test + commit, preservation of old active settings, expiry/cancel,
webhook refusal, persisted rate caps/offset/poll leases, concurrent disconnect,
stale versions and SQLite abort rollback. Additive initialization preserves old
delivery tombstones and a prior-version delivery reader can still read them.
The existing actual Miniflare NotificationDO RPC test covers the new settings
capability with a missing key (fails before outbound API) plus concurrent claims.

Component checks cover loading, empty, errors, validating, waiting, expiry,
paired/tested, connected, reconfiguration and disconnect confirmation. Actual
local Vite browser checks at 1280px and 390px exercised begin/poll/test/commit and
explicit disconnect confirmation with a browser-only synthetic fetch replacement
for the management API. No request reached Telegram or a real credential provider.
The password field was empty after completion; mobile had no horizontal overflow.
Without the optional Service Binding, the real local API returned 503 with the
expected unavailable UI. A transient copied development-cache hook error vanished
on a fresh page load after Vite's dependency optimization; no runtime or dependency
change was required. Browser mocks establish interaction wiring, not encryption,
Telegram behavior or cross-Worker RPC; those are separate test boundaries.

Run npm test, npm run typecheck, npm run build, npm run license:check,
git diff --check, tsc -p tsconfig.notifications.jsonc and the documented Worker
bundle dry run. Real Telegram devices, BotFather/key provisioning, Access login
and deployed cross-Worker Queue/RPC remain unverified. No resource or Secret
operation, merge or deployment was performed.

Revocation regression: exhausting the general mutation limit still permits a version-checked disconnect without Telegram calls; stale versions remain rejected.
