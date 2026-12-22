# OpenAI provider billing — backend contract

Base path: `/api/provider-billing/openai`. This is owner-only provider reporting, separate from AgentOS API-token counters and ChatGPT subscription usage. All routes require the direct signed-in owner’s session cookie. Delegated principals, agent cookies/bearers and API key authorization cannot use these routes. Responses from the handlers are `Cache-Control: no-store`. No polling, discovery, automatic calls, data cache or persistence of billing responses.

## Configuration

| Method and path | Request | Success (200) |
|---|---|---|
| `GET /settings` | No input | `{"provider":"openai","configured":false,"secretRefKind":null}` if unset; otherwise `configured:true` and one of `env`, `file`, `keychain`, `op` |
| `PUT /settings` | JSON `{"adminKeyRef":"env:OPENAI_ADMIN_KEY"}` to replace; `{"adminKeyRef":null}` to disconnect | Same masked view as GET |

PUT requires the exact configured `Origin` and the `X-Agent-OS-CSRF` token from `GET /api/owner/session`. Use the existing same-origin owner session client. Accept only the [SecretRef](secret-refs.md) syntax, never a literal key. The reference is saved in the private owner store, never returned (the UI cannot prefill it). `configured` confirms only that a reference is saved; saving, disconnecting and viewing settings do not resolve it or call OpenAI. The resolver’s existing in-memory cache applies; allow up to its normal TTL for rotation behind an unchanged reference. Use a dedicated OpenAI **organization Admin API key** (`sk-admin-…`); inference/project keys are not accepted. The organization is the one bound to that key. There is no organization selector or self-reported org ID/name.

## Manual reads

- `GET /usage`: [Organization Completions Usage](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions). `kind: "completions_usage"`; each bucket’s `results` holds `{ "inputTokens": 1200, "outputTokens": 300, "modelRequests": 5 }` rows. This is **not all OpenAI API usage**; embeddings, audio and other standalone usage endpoints are not queried. Input tokens include cached input; token counts are not costs.
- `GET /costs`: [Organization Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs). `kind: "costs"`; each bucket’s `results` holds `{ "amount": { "value": 0.054, "currency": "usd" } }` rows. Values may be signed; do not combine currencies or round individual rows before presentation. Label as **OpenAI reported costs**, never as credits, balances, subscription quota, invoice totals or per-key spend.

Both GETs require `startTime` (inclusive) and `endTime` (exclusive) in Unix seconds, with `0 < endTime − startTime ≤ 31 days`; use UTC day boundaries for daily reporting. Optional `projectId` takes one OpenAI `proj_…` ID (not an AgentOS project ID). Omitting it queries the whole organization, including costs not attributable to projects. Supplying it filters `project_ids` and groups by `project_id`; returned nonempty rows must match that exact ID. Do not treat a filtered project as the organization or as a per-key account. Unknown or empty projects may yield no rows; an empty result is not a project-existence or current-balance check. Project scope is a report filter, **not** a narrower privilege on the upstream key.

```json
{
  "provider": "openai",
  "kind": "costs",
  "scope": { "kind": "project", "projectId": "proj_example" },
  "range": { "startTime": 1730419200, "endTime": 1730505600 },
  "bucketWidth": "1d",
  "buckets": [
    { "startTime": 1730419200, "endTime": 1730505600, "results": [{ "amount": { "value": 0.054, "currency": "usd" } }] }
  ]
}
```

Unfiltered responses use `"scope":{"kind":"organization"}`. Buckets/results can be empty. The range echoes the request; bucket times and reporting freshness come from OpenAI. No estimation, amount summation, currency conversion or inference about missing values. Trigger reads explicitly from the owner UI and keep usage/cost loading and error states independent.

## Bounds and failures

Outbound requests are read-only HTTPS to `api.openai.com` with redirects refused. The backend follows OpenAI `next_page` as an opaque `page` parameter without changing filters. Per manual report: 10-second total upstream deadline, at most 8 pages, 256 KiB decoded body per page, 64 buckets and 256 result rows. Errors abort the scan; no partial success or client cursor. Shorten the date range when limits are exceeded.

Standard Control error envelope: `{ "error": { "code": "…", "message": "…", "retryable": false } }`. 401/403 indicate a missing owner session or a denied request (including bad CSRF for PUT). Other errors:

| Status | Code |
|---|---|
| 409 | `billing_not_configured` |
| 422 | `invalid_input`, `billing_secret_unavailable` |
| 500 | `billing_config_unavailable` |
| 502 | `billing_upstream_rejected`, `billing_upstream_failed`, `billing_invalid_response`, `billing_limit_exceeded` |
| 503 | `billing_upstream_busy` |
| 504 | `billing_timeout` |

No raw upstream bodies, error messages, cursors or key metadata are exposed. Upstream timeouts, rate limits and transport failures can be retried manually; there are no automatic retries.

## Local verification

Use `node --test tests/integration/openai-billing.node.test.mts` for the dependency-free mock-fetch suite and `pnpm exec vitest run tests/integration/openai-billing-routes.test.ts` for the Fastify route tests. Neither needs a real key or calls OpenAI.
