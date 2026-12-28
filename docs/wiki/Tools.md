# Tools Reference

All tools are called over MCP `tools/call`. Tools marked **billing** or **write** first verify the configured `OTPY_USER_KEY` scopes live against the OTPy API; failures return an `isError` result with a clear message.

## Read tools (project API key)

### `get_usage`

OTP usage statistics for today, or for an optional inclusive date range of up to 90 days.

- **Input:** `from?`, `to?` (`YYYY-MM-DD`; pass both for a range)
- **Output:** `{ free_used_today, free_quota_today, paid_today, daily_limit }`
- **Auth:** `OTPY_API_KEY`

### `list_projects`

List projects visible to the configured user key.

- **Input:** none
- **Output:** `{ projects: [{ id, name, created_at }] }`
- **Auth:** enabled `OTPY_USER_KEY`

### `list_otp_messages`

List recent OTP messages for a project. Message `status` is internal processing state and does not represent carrier delivery receipts; `verified_at` marks user verification.

- **Input:** `project_id` (required), `limit?` (1–100, default 50)
- **Output:** `{ messages: [{ phone, status, attempts, is_free, expires_at, created_at, resolved_at, verified_at, provider_ref }] }`
- **Auth:** enabled `OTPY_USER_KEY`; no write/billing scope required

### `list_transactions`

List recent wallet ledger transactions for a project. Amounts are in tomans.

- **Input:** `project_id` (required), `limit?` (1–100, default 50)
- **Output:** `{ transactions: [{ direction, amount_toman, is_free, source, balance_after_toman, created_at }] }`
- **Auth:** `OTPY_USER_KEY` with `billing`

### `get_integration_snippet`

Ready-to-use integration snippet for a language.

- **Input:** `language` (required) — one of `nodejs`, `python`, `go`, `php`, `curl`, `csharp`
- **Output:** code snippet text. `nodejs` uses the `@o-t-p-y/sdk` package; all other languages use raw HTTP. Every language reads `OTPY_API_KEY` from its runtime environment; the configured raw key is never embedded.
- **Auth:** `OTPY_API_KEY`

## Billing tools (user key, `billing` scope)

### `get_balance`

Current wallet balance for a project.

- **Input:** `project_id` (required)
- **Calls:** `GET /v1/mcp-scope/balance?project_id=...`
- **Output:** `{ balance_toman }` (Tomans; `null` when no wallet row)
- **Auth:** `OTPY_USER_KEY` with `billing`

### `list_api_keys`

List a project's API keys and their limits.

- **Input:** `project_id` (required)
- **Calls:** `GET /v1/mcp-scope/projects/:projectId/api-keys`
- **Output:** `{ api_keys: [{ id, name, key_prefix, is_enabled, version, limit_daily_otp, limit_weekly_otp, limit_monthly_otp, limit_daily_balance_toman, limit_weekly_balance_toman, limit_monthly_balance_toman, created_at, disabled_at }] }`
- **Auth:** `OTPY_USER_KEY` with `billing`

## Write tools (user key, `write` scope)

### `send_test_otp`

Send a test OTP to a phone number.

- **Input:** `phone` (required, `09xxxxxxxxx`)
- **Calls:** `POST /v1/otp/send`
- **Auth:** `OTPY_API_KEY` + `OTPY_USER_KEY` with `write`

### `verify_test_otp`

Verify a test OTP code.

- **Input:** `phone` (required), `code` (required)
- **Calls:** `POST /v1/otp/verify`
- **Output:** `{ verified: boolean }` (boolean-only verdict)
- **Auth:** `OTPY_API_KEY` + `OTPY_USER_KEY` with `write`

### `create_api_key`

Create a new project API key with optional limits.

- **Input:** `project_id` (required), `name` (required), `limit_daily_otp?`, `limit_weekly_otp?`, `limit_monthly_otp?`
- **Calls:** `POST /v1/mcp-scope/projects/:projectId/api-keys`
- **Output on create:** `{ api_key_id, api_key, key_prefix, version }` — the raw `api_key` secret is returned **exactly once**; only its SHA-256 hash and prefix are stored.
- **Output on replay:** `{ api_key_id, key_prefix, version, replayed: true }` — same idempotent request returns metadata only, never the secret again.
- **Auth:** `OTPY_USER_KEY` with `write` (and project role admin/dev, enforced in SQL)

## Referral tools (user key; reads need `billing`, writes need `write` + `billing`)

All referral tools call `/v1/mcp-scope/referral*` with the **user key** (never the project API key). User keys limited to specific projects are refused (`forbidden`). Amounts are in tomans; signed earnings and negative balances are passed through unchanged.

### `referral_overview`

Get the referral overview exactly as the API returns it.

- **Input:** none
- **Calls:** `GET /v1/mcp-scope/referral`
- **Output:** `{ referral_code, can_change_code, referral_percent, referral_fee_percent, referral_cashout_min_toman, balance_toman, total_earned_toman, referee_count, cashouts: [{ id, gross_toman, fee_toman, net_toman, fee_percent, status, bank_reference, reject_reason, created_at, resolved_at }] }`
- **Auth:** `OTPY_USER_KEY` with `billing`; project-restricted keys refused

### `referral_earnings`

List signed referral earnings with cursor paging.

- **Input:** `from?`, `to?` (`YYYY-MM-DD`; pass both together), `referee_id?`, `cursor?`, `limit?` (1–1000, default 50), `format?` (`json` | `csv`, default `json`)
- **Calls:** `GET /v1/mcp-scope/referral/earnings` (sends `format=csv` for CSV)
- **Output:** signed toman amounts (clawbacks negative; balances may be negative). CSV is passed through from the API unchanged and includes a paging notice when more pages exist. If more pages exist, both formats say so and include the next cursor; follow it instead of truncating.
- **Auth:** `OTPY_USER_KEY` with `billing`; project-restricted keys refused

### `referral_set_code`

Change the referral code once and forever.

- **Input:** `code` (required), `confirm` (required; must be `true`)
- **Calls:** `PUT /v1/mcp-scope/referral/code` with `{ code }`
- **Warning:** without `confirm: true`, no API call is made and a warning explains that the code can be changed only **once**, forever, that the change cannot be undone, and that the old code and links stop working.
- **Output:** `{ ok: true }` (success); documented errors are mapped with their original code (e.g. `invalid`, `taken`, `already_changed`).
- **Auth:** `OTPY_USER_KEY` with `write` + `billing`; project-restricted keys refused

### `referral_cashout`

Request a cash-out from the referral balance to the bank account (شبا) saved in the dashboard «کسب درآمد» page.

- **Input:** `amount_toman` (required; positive safe integer), `confirm` (required; must be `true`), `idempotency_key?` (up to 100 characters; a UUID is generated if omitted)
- **Calls:** `POST /v1/mcp-scope/referral/cashouts` with `{ amount_toman, idempotency_key }`
- **Warning:** without `confirm: true`, no API call is made and a warning explains that money would move and a fee applies; read the current fee and minimum with `referral_overview` or the dashboard (no rate/minimum is hard-coded).
- **Output:** API result plus `idempotency_key` used. Bank-account setup is dashboard-only (no tool); when the API returns `iban_required`, add the شبا in the dashboard «کسب درآمد» page. The key is always returned, with outcome-matched advice: transport errors, timeouts, HTTP 5xx, or unreadable success bodies say the first request may have gone through and to retry with the same key; `conflict` says to use a new key for a different request and check `referral_overview`; other 4xx errors and failed local scope checks say no money was moved. The tool never retries automatically.
- **Auth:** `OTPY_USER_KEY` with `write` + `billing`; project-restricted keys refused

### `referral_transfer`

Transfer from the referral balance to the main wallet.

- **Input:** `amount_toman` (required; positive safe integer), `confirm` (required; must be `true`), `idempotency_key?` (up to 100 characters; a UUID is generated if omitted)
- **Calls:** `POST /v1/mcp-scope/referral/transfers` with `{ amount_toman, idempotency_key }`
- **Warning:** without `confirm: true`, no API call is made and a warning explains that money would move to the main wallet and a fee applies; read the current fee with `referral_overview` or the dashboard (no rate is hard-coded).
- **Output:** API result plus `idempotency_key` used; API errors and timeouts still return the key with outcome-matched retry advice (transport/timeout/5xx/unreadable → retry with the same key; `conflict` → new key and check `referral_overview`; other 4xx/scope failure → no money was moved). Never retried automatically.
- **Auth:** `OTPY_USER_KEY` with `write` + `billing`; project-restricted keys refused

## Error behavior

- Missing `project_id` on a tool that requires it → `isError: "project_id is required."`
- No `OTPY_USER_KEY` configured → write/billing tools fail closed with setup instructions.
- Scope missing (`write`/`billing` false) → `isError` naming the missing scope.
- Project not granted → `isError` naming the project and where to grant it.
- Referral tools with a project-restricted user key → `isError` explaining unrestricted user key is required and keeping the original `forbidden` code.
- Cash-out `iban_required` → `isError` telling the user to add their شبا in the dashboard «کسب درآمد» page, keeping `iban_required`.
- Other referral API errors → short clear message keeping the original error code (e.g. `bad_date_range`, `bad_cursor`, `taken`, `already_changed`, `kyc_required`, `below_minimum`, `insufficient`, `pending_exists`, `conflict`).
