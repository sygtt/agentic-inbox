<!-- SPDX-License-Identifier: Apache-2.0 -->

# Issue #85 local verification

- The synthetic SQLite suite exercises additive state, transaction rollback,
  restart after a failed Queue send, a fault between Queue acceptance and the
  local marker, stable IDs and delivery deduplication, retry exhaustion,
  OFF/deletion/age filtering, 30-day cleanup, and one-event, same-generation
  operator replay.
- The local workerd suite exercises the actual mailbox DO and triage handler,
  failure trigger convergence, failure isolation after an intent SQL rollback,
  a real DO alarm with a synthetic Queue stub, private RPCs and old mail.
- The regular consumer tests exercise expired codes, stale ownership,
  generation changes, and terminal/leased duplicate claims.

The simulated Queue in these checks is not Cloudflare's production Queue or
DLQ. No real mail, bot credentials, model calls, provider sends, resource
creation, Secret changes, or production deployment were used. See DEVELOPMENT
for separate, authorized deployment smoke checks.
