<!-- SPDX-License-Identifier: Apache-2.0 -->

# Development

This document describes the recommended local development workflow for this fork of Cloudflare's `agentic-inbox`.

It complements `AGENTS.md`. The rules in `AGENTS.md` take priority when there is any conflict.

## Branch model

`main` is the canonical branch for this fork. Feature and maintenance work
starts from `main` and returns through a pull request targeting `main`. Do not
push feature work directly to `main`.

```text
                  upstream/main
                       |
             inspected sync PR
                       v
origin/main <--- feature/fix/docs branches
```

The migration completed through PR #60 on 2026-10-01 (JST; 2026-09-30 UTC). `main` is now the
active integration branch. `develop` is retained only as a legacy recovery
reference; its old branch-local instructions must not be used for new work.
See [the migration runbook](MAIN-FIRST-MIGRATION.md) for historical cutover
steps and the separately unverified external deployment settings.

For documentation-only work, use a `docs/*` branch.

## Git remotes

A typical local setup is:

```bash
git remote -v
```

with:

```text
origin    <your fork>
upstream  https://github.com/cloudflare/agentic-inbox.git
```

If `upstream` is missing:

```bash
git remote add upstream https://github.com/cloudflare/agentic-inbox.git
```

Do not rewrite upstream history.

## Synchronizing upstream changes

Keep the `upstream` remote as a read-only source for reviewing Cloudflare
changes. Do not fast-forward or reset this fork's `main` to `upstream/main`.
Bring selected upstream changes in through a focused sync branch and pull
request:

```bash
git fetch upstream
git fetch origin --prune
git log --oneline --left-right origin/main...upstream/main
git diff --stat origin/main...upstream/main
git switch main
git pull --ff-only origin main
git switch -c sync/upstream-YYYY-MM
```

Inspect the upstream commits and affected files, read relevant customization
notes, and decide which changes are appropriate for this fork. Integrate only
after that review, then push the sync branch and open a PR targeting `main`.
Resolve conflicts with an understanding of both versions; never blindly merge
all upstream changes. Do not rewrite upstream history or force-push shared
branches. Before resolving a conflict involving known local behavior, read
`docs/CUSTOMIZATIONS.md`.

## Creating a work branch

Start from an up-to-date `main`:

```bash
git switch main
git pull --ff-only origin main
git switch -c feat/example-feature
```

Use the prefix appropriate to the work:

```text
feat/
fix/
refactor/
docs/
chore/
```

Keep one branch focused on one logical change. Open its PR against `main`.

## Prerequisites

The repository is a Node/npm project using Vite, React Router, Wrangler, and the Cloudflare Vite plugin.

Install:

- Git
- Node.js
- npm

The repository currently does not declare an `engines` field that pins an exact Node.js version. Prefer a maintained Node.js version compatible with the current dependency set and Cloudflare tooling rather than silently changing runtime versions as part of unrelated work.

## Install dependencies

```bash
npm install
```

The project uses `package-lock.json`. Avoid regenerating the lockfile unless dependencies actually change.

## Line endings

`.gitattributes` checks out text files with LF line endings so pinned license
and provenance hashes remain stable when `core.autocrlf=true`. PNG, ICO, and
PDF files are kept binary. Existing worktrees that already contain CRLF files
should be replaced with a fresh clone or worktree after saving local changes;
`git add --renormalize` only changes the index and does not convert the working
tree files.

## Main npm commands

Current scripts include:

```bash
npm run dev
npm run build
npm run preview
npm test
npm run typecheck
npm run cf-typegen
npm run license:check
npm run deploy
```

### `npm run dev`

Starts the React Router development server through Vite with the Cloudflare Vite plugin.

The plugin is configured in `vite.config.ts` with a Cloudflare SSR environment, so Worker bindings and server-side code can run in the Cloudflare-compatible development environment.

Local development disables remote bindings and persists local Durable Object/R2-compatible state under `.wrangler/state`. It does not require `wrangler login`. The local `EMAIL` binding is not a real production delivery path; use focused tests or an explicitly authorized integration test for sending and Email Routing.

### `npm run build`

Builds the React Router application.

### `npm run preview`

Builds first, then serves the built Vite application for preview.

### `npm run typecheck`

Runs Cloudflare type generation, React Router type generation, and TypeScript project checking.

This is part of the minimum validation required by `AGENTS.md`.

### `npm run license:check`

Checks the root license, the provenance inventory, and required file notices
without fetching upstream or installing a license scanner. Update the inventory
when adding tracked files or changing their provenance; see `LICENSING.md` for
the file classifications and notice conventions. The CI workflow runs this
check and its regression tests. A passing check complements human provenance
review and does not establish legal compliance.

### `npm run deploy`

Builds and deploys with Wrangler.

**Do not run this as part of normal implementation or verification unless production deployment was explicitly requested.**

## Local environment variables

The repository contains `.dev.vars.example` with placeholders for Cloudflare Access values:

```text
POLICY_AUD=your-access-policy-audience-tag
TEAM_DOMAIN=https://your-team.cloudflareaccess.com
```

If a local task needs the file, copy it rather than editing the example with real credentials:

```bash
cp .dev.vars.example .dev.vars
```

Do not commit `.dev.vars`.

### Cloudflare Access in local development

`workers/app.ts` intentionally skips Access JWT validation when `import.meta.env.DEV` is true.

Therefore local UI/API development normally does not require working production Access credentials.

Do not weaken the production Access middleware to make local development easier.

## Wrangler configuration

`wrangler.jsonc` is the central Cloudflare binding configuration.

It defines:

- Worker entrypoint
- Durable Object bindings
- Durable Object class migrations
- R2 binding
- Workers AI binding
- `send_email` binding
- application variables

Before changing it, determine whether the requested setting is:

1. reusable application configuration, or
2. deployment-specific/private configuration.

Prefer keeping production-specific values out of committed reusable logic.

### Existing deployment-specific divergence

This fork currently contains a deployment-specific `DOMAINS` value in `wrangler.jsonc` instead of the generic upstream example value.

Treat this as existing configuration debt, not as a pattern to follow for new personal values.

Future configuration work should prefer a maintainable way to keep public source generic while supplying production values through the deployment environment where practical.

Do not change that behavior incidentally while working on unrelated features.

## Cloudflare resources used by development

The application is built around several bindings:

```text
MAILBOX      -> MailboxDO
EMAIL_AGENT  -> EmailAgent
EMAIL_MCP    -> EmailMCP
BUCKET       -> R2
AI           -> Workers AI
EMAIL        -> send_email
```

When debugging a feature, first identify which binding participates in the failing path.

### Durable Objects

`MailboxDO` uses SQLite-backed Durable Object storage.

Do not assume a local fresh database accurately represents production upgrade behavior. Any schema change must also be reasoned about as a migration from an existing deployment.

### R2

R2 stores:

- mailbox settings/registry objects
- attachment bytes

Changes to R2 key layout should be treated as persistence migrations even if no SQL schema changes.

### Trash retention and scheduled cleanup

Normal email deletion moves the message to the `Trash` folder. The message and
its attachment objects remain available for 30 days; permanent deletion is
explicitly available from Trash (and for discarded drafts). The daily Cron
Trigger in `wrangler.jsonc` invokes the Worker scheduled handler, which lists
registered mailboxes from R2 and purges expired Trash rows and their attachment
objects. `npm run dev` does not automatically invoke scheduled events; use
focused tests or an explicitly authorized local integration invocation.

### Workers AI

Interactive EmailAgent chat uses the Workers AI binding. Inbound Jev triage is
separate and calls the TypeSafe System One API directly. Local triage therefore
requires `TYPESAFE_API_KEY` in `.dev.vars`; production must configure it as a
Cloudflare Worker secret:

```bash
npx wrangler secret put TYPESAFE_API_KEY
```

Do not put the production key in `wrangler.jsonc` or commit it to the repository.

Model availability and pricing can change independently of this repository. Do not change models casually as part of unrelated work.

### Email sending

The application uses a `send_email` binding named `EMAIL`.

The API currently records the Sent copy before deferred delivery completes, so a local or UI success state is not proof of final remote delivery.

When debugging send behavior, inspect Worker logs as well as the recipient mailbox.

## Local testing strategy

The repository uses Node's built-in test runner for deterministic routing tests:

```bash
npm test
```

The test script uses Node's built-in TypeScript stripping support and does not add a test framework dependency.

For every change, at minimum run:

```bash
npm run typecheck
npm run build
```

Then add focused verification appropriate to the changed subsystem.

## UI changes

For frontend work:

1. run `npm run dev`,
2. exercise the relevant route manually,
3. check loading state,
4. check normal state,
5. check empty state,
6. check error behavior,
7. check browser console/network errors.

Avoid changing backend behavior merely to make a UI mock easier.

## API changes

For API work:

- inspect the request schema and middleware,
- verify successful requests,
- verify malformed requests,
- verify missing mailbox behavior,
- verify status codes,
- verify that persisted state matches the response.

Remember that mailbox-scoped routes use mailbox resolution middleware.

## Email routing changes

Inbound email routing is production-sensitive.

The current implementation does not provide a dedicated repository-level integration harness that fully reproduces Cloudflare Email Routing delivery.

For routing changes:

1. isolate routing/resolution logic into testable deterministic functions where practical,
2. test known mailbox behavior,
3. test unknown recipient behavior,
4. test Bcc/alias/envelope-recipient cases relevant to the change,
5. test malformed input,
6. test failure behavior,
7. only perform a live Email Routing test when explicitly authorized.

Do not use real personal message contents as committed fixtures.

Use synthetic examples such as:

```text
sender@example.net
alias@example.com
all@example.com
```

## Catch-all development notes

The planned catch-all feature is especially sensitive to the distinction between:

- SMTP envelope recipient, and
- visible `To` / `Cc` headers.

Before implementing catch-all routing, re-read the inbound flow in `docs/ARCHITECTURE.md` and the requirement in `docs/CUSTOMIZATIONS.md`.

The desired design should preserve the original envelope recipient even if the storage mailbox is different.

Do not simply replace `recipient` metadata with the catch-all mailbox address.

## Database/migration development

Before changing `workers/db/schema.ts`:

1. inspect `workers/durableObject/migrations.ts`,
2. decide whether a new migration is required,
3. preserve old data,
4. prefer additive changes,
5. test the migration path conceptually and, where possible, against an existing local database state.

Updating only the Drizzle schema is not sufficient for an already deployed Durable Object.

## AI-agent development

The agent implementation lives primarily in `workers/agent/index.ts` and tool helpers under `workers/lib/`.

When changing AI behavior:

- keep deterministic security/routing logic outside the model,
- preserve the explicit draft-before-send boundary,
- inspect the full tool set,
- define fallback behavior,
- consider prompt injection and untrusted email content,
- avoid sending unnecessary message contents to additional providers.

If changing the model, system prompt, or tool capabilities, document the behavioral reason in `docs/CUSTOMIZATIONS.md` when it is fork-specific.

## Debugging order

For a confusing bug, trace the system in this order instead of editing randomly:

```text
request/email event
        |
        v
workers/app.ts
        |
        +--> authentication / route selection
        |
        v
workers/index.ts or agent/MCP handler
        |
        v
MailboxDO / EmailAgent / R2 / Email Service
        |
        v
frontend query/state/rendering
```

Ask:

1. Did the request/event reach the Worker?
2. Did authentication pass?
3. Which route/handler received it?
4. Which mailbox ID was resolved?
5. Was R2 state present?
6. Was the expected Durable Object addressed?
7. Was data actually persisted?
8. Did an asynchronous `waitUntil()` task fail after the response?
9. Is the frontend rendering stale cached data?

This usually narrows failures faster than speculative edits.

## Validation before commit

At minimum:

```bash
npm run typecheck
npm run build
git status
git diff
```

Review the diff for:

- secrets
- personal identifiers
- real email contents
- production domains or infrastructure values introduced unnecessarily
- unrelated formatting
- accidental lockfile changes
- generated files

Also run `npm run license:check` before committing. Preserve upstream and
third-party notices, mark modified upstream files, and record external source
terms. Follow the licensing checklist in `AGENTS.md` and report unresolved
provenance in the PR for human review before merge.

## Commit style

Keep commits small and descriptive.

Examples:

```text
feat: add catch-all mailbox resolution
fix: preserve envelope recipient metadata
docs: document inbound email architecture
test: cover unknown recipient fallback
```

Do not mix broad refactoring with a behavior change unless the refactor is strictly necessary.

## Pull requests

Target normal fork development PRs at `main`, explicitly setting the PR base.
Verify the created PR's base in GitHub. The `PR branch policy` workflow fails
for other targets; this is a detection check, not a required merge protection
unless the owner configures it as such in GitHub. Existing pre-migration work
must first incorporate current `origin/main` and use its agent instructions.

A useful PR description should state:

- problem
- behavior before
- behavior after
- important design decisions
- files/areas changed
- migration/configuration impact
- validation performed
- upstream conflict risk

Do not deploy merely because a PR was merged.

### Issue linkage and automatic closure

For a PR that fully implements a GitHub issue, include an explicit closing reference in the PR body:

```text
Closes #123
```

Because implementation PRs target the default branch `main`, use GitHub's
built-in closing keywords in the PR body. GitHub closes the issue when the PR
merges. No custom workflow is needed for issue closure.

When creating implementation issues, include this requirement in the issue body so AI coding agents preserve the lifecycle without needing an extra reminder.

Use a non-closing reference such as `Refs #123` when the PR is partial. Roadmap, tracking, umbrella, and observation issues should not be closed by a child implementation PR unless that PR genuinely completes the entire tracking issue.

Before merging, verify that the PR description contains the intended closing
keyword and issue number.

## Production deployment checklist

Only use this section when deployment was explicitly requested.

Before deploying:

1. confirm the intended branch/commit,
2. run `npm run typecheck`,
3. run `npm run build`,
4. inspect `git diff` / working tree,
5. review schema and Durable Object migrations,
6. review `wrangler.jsonc` and bindings,
7. confirm required Worker secrets exist,
8. confirm Cloudflare Access still protects the Worker,
9. confirm Email Routing targets the intended Worker,
10. confirm any send-email plan/binding assumptions,
11. deploy,
12. check Worker logs,
13. perform a controlled smoke test.

Production deployment is a separate operation from code completion.

## Keeping these docs useful

Update this file when any of the following changes:

- npm commands
- required local tooling
- environment setup
- Cloudflare development setup
- testing strategy
- branch workflow
- deployment procedure

Do not let this document become a historical log. Historical rationale for fork-specific features belongs in `docs/CUSTOMIZATIONS.md`.

## Appearance verification (local only)

Run `npm test`, `npm run typecheck`, `npm run build`, and
`npm run license:check`. `tests/appearance.test.ts` exercises an in-memory R2
boundary, including missing/corrupt/read/write failures, rejected mutations and
concurrent clients, and checks explicit theme contrast pairs. No real email or
production resources are needed. Do not run AI/email delivery for theme QA.

In `npm run dev`, `/appearance` works even with no mailbox. Preview a different
theme, cancel/navigate away, save, reload, and check another browser tab's new
load. A CLI PUT also needs `Origin: http://localhost:5173` (matching its target)
and `Content-Type: application/json`. Test malformed local objects only with
Wrangler's explicit `--local --persist-to .wrangler/state`; never use production
R2 to induce a failure. Restore the local object afterward.

The source of color values is `shared/appearance.ts`; generic M3/Kumo bridges
are in `app/index.css`. Foregrounds for mail/neutral states reuse onSurface /
onSurfaceMuted; selected/navigation containers also use onPrimaryContainer.
Normal text pairs must pass 4.5:1 and meaningful borders/focus/state markers
3:1. Do not recolor the sandboxed email document. Capture all four themes at
mobile and desktop, plus 767/768px, tablets, Popover/Dialog, keyboard focus,
hover, unread/selected/tags, empty/error states. See the QA record for actual
coverage and limitations, including the local development iframe anomaly.

Root SSR disables document caching and emits theme-color for the active theme.
The static `public/manifest.webmanifest` theme/background colors and installed
PWA/iOS splash screens remain static: the manifest is fetched independently of
SSR, OS/browser installation caches differ, and there is no app-wide reliable
live splash recoloring. This patch does not promise platform launch-screen or
OS chrome updates; verify installed PWAs separately when a release is approved.

## Notification foundation verification

`tests/notifications.test.ts` uses the existing Node runner, local Miniflare/workerd,
SQLite and in-memory R2 with synthetic messages and mocked provider/Queue edges.
It does not call an AI provider, send mail/Telegram, or use production resources.
It checks actual mailbox methods and Agent handling, failure-trigger convergence,
consent, Queue failure separation, private named RPC, masking, additive migration,
and Settings loading/error/save behavior. Run the focused test and normal gates:

```bash
node --experimental-strip-types --test tests/notifications.test.ts
npm test
npm run typecheck
npm run build
npm run license:check
git diff --check
```

For local UI checks, start `npm run dev` with remote bindings disabled (the default
Vite config), create a synthetic mailbox and open its Settings on narrow/wide
viewports. Both notification controls start OFF; the code switch is disabled
until notifications are enabled. Save, reload, and test the failure toast without
using real messages or enabling remote delivery. Automated component tests cover
failed saves without mutating the saved cache.

The producer is absent from committed runtime configuration. A future approved
deployment can add the independent binding below to the **mail** Worker's config;
this example does not create a queue or consumer:

```jsonc
"queues": {
  "producers": [{ "binding": "NOTIFICATION_QUEUE", "queue": "inbound-notifications" }]
}
```

The separately deployed consumer would bind only to the private named entrypoint:

```jsonc
"services": [{
  "binding": "INBOX_NOTIFICATIONS",
  "service": "agentic-inbox",
  "entrypoint": "NotificationService"
}]
```

Do not bind to the public/default fetch entrypoint for notification data. Do not
add a public route for the RPC. Consumer code must recheck live settings/existence
and never send the optional display-only code to an AI model. Production consent
must remain OFF until that consumer is reviewed and configured. Queue resources,
DLQ policy, secrets and deployment need separate approval; none are performed by
these tests. See ARCHITECTURE for registration-loss and duplicate-delivery limits.

## Independent notification Worker verification (Phase 2)

Use the same root lockfile/dependencies. No new npm dependency or credentials are
needed. The tests generate synthetic token/chat/code values in memory, mock
Telegram, and exercise the actual local SQLite DO with Miniflare/workerd:

```bash
node --experimental-strip-types --test tests/notification-delivery.test.ts
npx tsc -p tsconfig.notifications.jsonc
npx wrangler deploy --dry-run --config wrangler.notifications.jsonc --outdir dist/notifications
npm test
npm run typecheck
npm run build
npm run license:check
git diff --check
```

`deploy --dry-run` bundles locally; do not omit `--dry-run` without separate
production approval. Use Node 24 or another version with `node:sqlite` and the
existing test APIs. No Token/Chat ID environment variables or local secret files
are required. The credential provider returns no integration until the Phase 3 pairing flow
is explicitly completed. Resource creation, Secret changes and live Telegram
sends are separate approvals, not part of these commands.

Configuration review before any approved release:

- Use `wrangler.notifications.jsonc` separately from the inbox Worker; review its
  SQLite class migration, Queue/DLQ names, scheduled cleanup and private service
  entrypoint. Never bind the public/default inbox fetch handler instead.
- Replace only the trusted `APP_ORIGIN` example with the Access-protected app
  origin (HTTPS, no path, query, credentials or fragment). Keep Workers.dev and
  preview URLs disabled for the delivery Worker. Keep notification consent OFF
  until Phases 1–3 and the deployment have been reviewed.
- The inbox producer configuration example above and the consumer must name the
  same source queue. The dedicated DLQ has no consumer; it is not durable archive
  storage. Creating/deploying these resources is not authorized by this file.
- Queue `max_retries: 5` bounds even unknown schemas and processing/credential
  failures. An early terminal ledger result consumes remaining Queue retries
  without another send, then goes to the DLQ. Do not blindly redrive the DLQ.
- Current official docs: [batch/retry/delay rules](https://developers.cloudflare.com/queues/configuration/batching-retries/),
  [DLQ behavior](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/),
  [Queue limits](https://developers.cloudflare.com/queues/platform/limits/),
  [SQLite DO storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
  [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage),
  [copy buttons](https://core.telegram.org/bots/api#copytextbutton).
  Reviewed 2026-12-21: retry delay is at most 24 hours. On the Free plan each
  Queue, including a DLQ, retains messages for a fixed 24 hours and the plan
  includes 10,000 operations/day. The generic four-day default and longer
  configurable limits do not apply on Free. See
  [Queue pricing](https://developers.cloudflare.com/queues/platform/pricing/).
  The consumer never sends an event over seven days old. The DLQ is not an archive.

Rollback: keep consent OFF or stop the consumer in an approved configuration
change. Preserve outbox rows and delivery tombstones (30 days). Older app source
ignores the additive schemas and restores the best-effort path for new mail; it
does not reconstruct missed intents. No reverse migration or resource deletion
is required. Check Queue/DLQ metrics with authorized tools. Never unconditionally
redrive a DLQ or paste notification data or credentials into logs.

Local tests verify links and current-folder resolution, payload copy metadata,
concurrency, retries, lease recovery and expired-code behavior. Real desktop/mobile
Telegram copy actions, Cloudflare Access sign-in redirects, deployed cross-Worker
bindings, actual Queue/DLQ transitions and live sends still require separately
approved verification. Mock/local checks do not establish those behaviors.

## Notification operations (Phase 5)

The optional `NotificationOps` named entrypoint on the delivery Worker has no
HTTP route. In an authorized maintenance Worker with a **private trigger** and
no workers.dev or preview endpoint, attach this service binding:

```jsonc
"services": [{
  "binding": "NOTIFICATION_OPS",
  "service": "agentic-inbox-notifications",
  "entrypoint": "NotificationOps"
}]
```

- Call `await env.NOTIFICATION_OPS.stats(mailboxId)` for one registered mailbox.
  `outbox.counts` groups states and pending age for that mailbox;
  `delivery.counts` covers the installation-wide delivery ledger. Each has
  up to 20 recent failure records containing identifiers and fixed codes,
  not subject, body, sender, OTP, credentials or raw exceptions.
  `credentialState` distinguishes unpaired and credential errors. Check
  Cloudflare's Queue/DLQ depth, age and quota separately. This does not
  correlate each Queue acceptance to its final delivery. `summary` contains 30 UTC days
  of installation-wide summary attempt counts (not delivered-message counts) by
  fixed outcome. Disabled summaries are not counted. No mail, identifiers, model
  responses or exception details enter this table. Metrics writes are best effort
  and do not change delivery results or retries.
- Diagnose before replay: fix configuration or quota failures. For ambiguous
  timeouts or crashes, verify the intended private chat to avoid a duplicate.
  Select the precise mailbox and email UUID from the failure record (or known
  retained mail). Call
  `await env.NOTIFICATION_OPS.replayOne(mailboxId, emailId, "replay-one-notification")`
  once. `submitted` means requeued, not delivered. `ineligible` means
  source/consent/age/activation checks failed; `suppressed` means ledger rules
  disallow replay. An `unavailable` result warrants checking the bindings and
  credentials. Do not bulk replay or use raw DLQ payloads.
- Marked delivered/skipped events and ambiguous in-flight ledger claims remain
  blocked. An eligible failed event or pending retry whose backoff elapsed is
  tied to the same active generation; if
  the original exhausted outbox entry never queued, a recovery can use its
  retained intent while it is at most seven days old and the email did not predate the
  current binding. Re-pairing does not permit historical delivery. OTPs are
  recomputed by the consumer and still expire after five minutes.
- `initial_consent_unavailable`, `intent_write_failed`,
  `alarm_schedule_failed` and `cron_repair_failed` are fixed log codes. Only
  committed notification intents are recoverable; no mail is backfilled.

### One-shot operator CLI

An authorized Cloudflare operator can use Wrangler's
[remote service binding](https://developers.cloudflare.com/workers/local-development/#accessing-remote-durable-objectsworkflows-via-service-bindings)
without an HTTP listener or deploying a maintenance Worker. Make a private,
untracked Wrangler config containing the binding above with `"remote": true`
on that binding, disable workers.dev/preview URLs, and point
`NOTIFICATION_OPS_CONFIG` at it. Never commit this operator configuration or
authenticate it in an untrusted environment. Use an approved test target first;
the remote binding will make real calls to the named Worker. From the repository:

```bash
# Replace synthetic example values; use only the mailbox argument for stats.
node --input-type=module - test@example.com <<'NODE'
import { getPlatformProxy } from "wrangler";
const [, , mailbox, email, confirm] = process.argv;
const configPath = process.env.NOTIFICATION_OPS_CONFIG;
if (!configPath || !mailbox || (email && confirm !== "replay-one-notification")) {
  throw new Error("Use operator config and mailbox; replay needs UUID plus explicit confirmation.");
}
const proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: true });
try {
  const ops = proxy.env.NOTIFICATION_OPS;
  const result = email ? await ops.replayOne(mailbox, email, confirm) : await ops.stats(mailbox);
  console.log(JSON.stringify(result, null, 2));
} finally {
  await proxy.dispose();
}
NODE
```

For one explicit replay, append the selected email UUID and the literal
`replay-one-notification` after the mailbox on the first command line. Do not
consume or drain the DLQ to get identifiers; inspect retained records and metrics
through the approved operator path. Only the local synthetic RPC tests were run;
the remote binding and remote operator procedure require a separate canary.

Review [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/).
Test locally with `node --experimental-strip-types --test tests/notification-outbox.test.ts tests/notifications.test.ts tests/notification-delivery.test.ts`.
No remote Queue/DLQ, credentials, test messages or deployment are needed to
run these tests.


## Telegram pairing setup and verification (Phase 3)

Implementation/testing does not authorize the following production operations.
After separate approval, create a dedicated bot with BotFather, configure a fresh
32-byte random base64 NOTIFICATION_MASTER_KEY **Secret on the notification Worker
only**, and nonsecret NOTIFICATION_KEY_VERSION (for example `v1`). Never put the
key or Bot Token into committed vars, commands/history, screenshots or log output.
Use the provider's secure input workflow. No permanent Bot Token/Chat ID env vars
are supported. Missing key fails closed before validation reaches Telegram.

The existing app Worker needs this optional Service Binding when enabling UI:

```json
{
  "services": [{
    "binding": "NOTIFICATION_ADMIN",
    "service": "agentic-inbox-notifications",
    "entrypoint": "NotificationAdmin"
  }]
}
```

Grant it only to the Access-protected app Worker. Keep delivery workers.dev and
preview URLs disabled. Resource creation, binding deployment and Secret changes
are separate operations. The reverse INBOX_NOTIFICATIONS binding remains as in
Phase 2. Review the shared Access policy before any real pairing.

Open Home → 連携設定. Enter a Bot Token once in the password field; validation
never returns it. Open the one-time Telegram link, send Start, then click the
manual confirmation button (at least three seconds between polls). Only a fresh
exact nonce in a private chat is accepted. Click the synthetic test notification,
verify it arrives in the intended private chat, then explicitly confirm activation.
The candidate expires after five minutes; cancel/restart if the browser session
or link is lost. Do not share the deep link. A dedicated bot is mandatory:
initial offset=-1 and subsequent acknowledgements consume updates, and any other
poller can conflict. Existing webhook is reported, never removed automatically.

Reconfiguration keeps the old active integration until commit. Disconnect requires
confirmation. Existing in-flight API calls cannot be recalled. Test sends are
explicit user actions, never automatic on page load or receipt of a pairing update.
Failed tests/validation discard candidates and preserve the old configuration.
The UI shows a generic operation error; reload to see whether a concurrent request
already changed state. Shared mutation limits reset after 15 minutes. Status can
show unreadable-key state while still allowing explicit disconnect.

Safe tests require no saved credentials, Secret files or external service calls:

```bash
node --experimental-strip-types --test tests/integrations.test.ts tests/notification-delivery.test.ts
npm test
npm run typecheck
npm run build
npm run license:check
npx tsc -p tsconfig.notifications.jsonc
npx wrangler deploy --dry-run --config wrangler.notifications.jsonc --outdir dist/notifications
```

Synthetic runtime credentials and an ephemeral AES key are generated inside tests;
Telegram is mocked. SQLite tests cover authentication of ciphertext, nonce/session/
TTL/replay/group rejection, offset and concurrency, explicit test/commit, active
preservation, atomic storage failures, disconnect and key loss. Real workerd RPC
checks additive table creation without disturbing delivery claims. UI component
checks cover empty/loading/error/waiting/expired/paired/tested/connected/reconfigure/
disconnect confirmation. These do not establish real Telegram device behavior,
production Access login, Secret provisioning or deployed cross-Worker communication.

Rotation/recovery: after authorization pause delivery, replace the master key and
key version, disconnect the now-unreadable integration, and re-pair. A lost key
cannot be recovered from the DB. Restore only an approved encrypted backup plus
its matching external key, considering old events and generation cutoffs. Do not
restore an obsolete active destination accidentally. Rollback to Phase 2 leaves
additional tables unused and restores the null credential provider; preserve the
delivery ledger/tombstones. No destructive reverse migration is needed.

Sources reviewed 2026-12-09: [Telegram deep linking](https://core.telegram.org/bots/features#deep-linking),
[getUpdates](https://core.telegram.org/bots/api/methods/getupdates.md),
[Bot API](https://core.telegram.org/bots/api.md), and
[named private RPC](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/).
Telegram retains updates at most 24 hours; pairing's five-minute TTL is shorter.

### Jev model rollout check

Run `node --experimental-strip-types scripts/compare-jev-models.ts` to preview
the six synthetic Japanese email cases without contacting the provider. To
compare live results, supply `TYPESAFE_API_KEY` from a test workspace and add
`--live` (12 billable requests). No mailbox, Cloudflare service, or actual
mail data is involved. The command prints the model versions and final
dispositions under the default policy and exits nonzero on a provider or
schema error, a model mismatch, or a must-see message filed by the new model.

Review disposition differences, and check any custom mailbox policies
separately against synthetic cases before releasing. This is a smoke test,
not a benchmark. To roll back a release, redeploy the previous known-good
Worker version; this changes new evaluations only, not any moves already made.

## Offline summary setup and evaluation (Phase 4)

The isolated notification summary pipeline leaves Jev classification, disposition, OTP extraction, routing and mailbox data unchanged. Optional strict boolean `summariesEnabled` defaults OFF, is disabled in Settings while notifications are OFF, and preserves unrelated settings and failed-save behavior. Legacy settings and older code ignore the additive JSON key; there is no database migration.

The notification Worker accepts an optional Workers AI `AI` binding and `NOTIFICATION_SUMMARY_MODEL` set to one of the two documented candidates. Neither binding nor model is enabled in committed configuration; there is no default model. Both current mailbox consents and explicit operator model selection are required before any inference. The model is not selected or evaluated in this implementation. No resource, Secret, production configuration or deployment is performed.

`summary.ts` sends only bounded, code/URL-masked subject, sender and plain text as untrusted data; no identifiers, display OTP, tools or destination capability. Link redaction also recognizes the context RPC's code placeholder inside hostnames. Output must be Japanese plain text, one sentence <=100 Unicode characters, without control/format characters, links or numeric code candidates. Errors, timeout or invalid output produce the existing notification without a summary and do not trigger delivery retries. A 1500ms wait bounds latency but cannot promise cancellation of remote computation. No summary/prompt/response is logged or persisted.

Summary generation precedes the existing final reread of settings, folder, content and integration generation plus claim-owner renewal. Changed content or summary consent discards the summary; disabled notifications or changed generation skip delivery. Deterministic warning, trusted link, current destination and fresh validated OTP are outside AI control. Existing five-minute OTP rules still apply after waiting.

See [Issue84 QA](qa/issue-84/README.md) for synthetic fixtures, offline evaluation CLI, official rate sources, future authorized measurement procedure and unmeasured quality/latency/usage. Masking is not complete secret detection and prompts cannot guarantee factual accuracy. Upstream conflict risk is limited to mailbox settings/types; summary/delivery modules are isolated, with no new dependencies. Rollback through a reviewed revert removes the optional pipeline; leave the extra JSON preference unused. Removing model configuration disables inference without changing delivery. Production operations still require approval.
