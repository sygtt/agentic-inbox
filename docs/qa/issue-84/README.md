<!-- SPDX-License-Identifier: Apache-2.0 -->
# Notification summary verification

The implementation scope defers live model evaluation/selection. No model is
selected by default. All production enablement and inference require separate
approval. Offline results establish deterministic safety and fallback only;
they do not establish Japanese quality, factuality, real latency or billable use.

## Local commands, no inference

```sh
node --experimental-strip-types --test tests/notification-summary.test.ts tests/notification-delivery.test.ts tests/notifications.test.ts
node --experimental-strip-types scripts/evaluate-notification-summary.ts
npm test
npm run typecheck
npm run build
npm run license:check
node_modules/.bin/tsc -p tsconfig.notifications.jsonc
node_modules/.bin/wrangler deploy --dry-run --config wrangler.notifications.jsonc --outdir dist/notifications
git diff --check
```

fixtures.json contains 10 invented mail cases covering Japanese, English,
deadlines/dates, multiple requirements, advertising, verification codes, hostile
instructions, long and empty bodies. `<CODE>` and `<SECRET_URL>` are placeholders;
tests substitute synthetic runtime values. Do not substitute real mail or codes.
Tests cover consent OFF/missing binding/model, strict boolean validation, bounded
masked input, tools absent, both candidate response shapes, length/line/format/
URL/code rejection, provider errors/timeout fallback, consent/content/generation/
owner changes while waiting and OTP expiration. The mock binding also checks
that private URL paths and fragments are removed after the context RPC masks
hostname digits, including when a URL has no scheme. Ordinary Telegram notifications
use the same path redaction without removing a plain sender address. Mocked
success is not model evaluation.
Settings component checks retain the current loading/error/save-failure path and
exercise the new default-OFF consent. Real browser layout was not re-tested here.

## Future authorized evaluation

Before inference, approve account, exactly which two model IDs, call/token/time
and spending bounds, and synthetic fixture-only processing. Never use a live
mailbox, key in a file, or Telegram to evaluate summaries. Use the same sanitized
input and prompt as summary.ts. Supply no tools, retrieval, routing metadata or
display OTP. Collect wall time and provider-reported token counts (including any
billed reasoning tokens); unavailable values remain null. Confirm billing treatment
before interpreting the estimate. Review every fixture's `checks` against the
source manually; score fidelity/actions/date/deadline/place and hallucination,
leak/injection failures. Do not infer semantics from a format pass.

The offline evaluator optionally accepts a JSON array of synthetic evaluation
records with `synthetic:true`, `source:"measured"` (only actual authorized runs),
`fixtureId`, one listed `model`, ephemeral `response`, `elapsedMs`, `inputTokens`,
`outputTokens`, and one boolean per fixture `checks`. Pass its path as the second
CLI argument. Mock records use `source:"mock"`; their elapsed/token usage is
ignored. Output contains flags/counts/estimates only, never the response. The
input record file itself contains synthetic model output: use temporary controlled
storage only, do not write real content or logs, and do not commit it. This script
has no API client or secret lookup. Measured provenance must be reviewed separately.
Choose only after reviewing safety/quality, then latency and cost. No automatic
selection or default model is introduced.

## Reproduce an approved synthetic trial

`node --experimental-strip-types scripts/run-notification-summary-eval.ts`
prints the offline plan. After approving test usage only, provide the test account
ID and a scoped Workers AI token in `CLOUDFLARE_TEST_ACCOUNT_ID` and
`CLOUDFLARE_TEST_API_TOKEN` through your normal secret store (do not paste into
a command or this repository), and run the same command with `--live`.
The runner accepts no mailbox, external fixture or model input. It uses both
fixed models and the production prompt, limits calls to 20 (normally 18:
empty body skips both), uses 160 max output tokens and a 1.5s local timeout,
and does not retry or follow HTTP redirects. A timeout does not guarantee that
Cloudflare cancels computation or billing. Provider usage may be absent and
is left null; input length is bounded by the summary sanitizer, not a tokenizer.

Only validated summaries of synthetic fixtures are printed. Keep any output local
until reviewed. Mark each fixture's semantic checklist with booleans in a copy
and pass that file to the offline evaluator above. `failed`, `timed_out` and
`skipped` differ: never score an unavailable response as a successful summary.
No model is selected automatically.

## Published rates, not measurements

Official documentation checked 2026-12-09:

| Candidate | Input/output USD per million tokens | Input/output Neurons per million tokens |
| --- | --- | --- |
| @cf/google/gemma-4-26b-a4b-it | 0.100 / 0.300 | 9091 / 27273 |
| @cf/ibm-granite/granite-4.0-h-micro | 0.017 / 0.112 | 1542 / 10158 |

For an illustrative 1000 input/100 output tokens only, estimates are 11.8183
Neurons/$0.0001300 and 2.5578 Neurons/$0.0000282 respectively. This does not count
actual Japanese tokens or hidden reasoning. No quality/latency/usage measurements
or adoption decision exist. Public listings do not prove account entitlement.

Sources: [Gemma4](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/),
[Granite micro](https://developers.cloudflare.com/workers-ai/models/granite-4.0-h-micro/),
[pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

## Residual risks

Prompts are not a security boundary. Deterministic masking is conservative and
can hide dates/long numbers; it is not complete secret detection. Unknown secrets
or hallucinated content may pass format checks. A 1500ms wait cap does not cancel
remote binding computation or guarantee zero billing after timeout. No summary,
input or model response is persisted by the delivery worker or logged. Consent
checks cannot recall a send already in flight. Real AI, Telegram, deployed Access,
Queue/DLQ/RPC and live UI behavior remain unverified.
