# @o-t-p-y/mcp

Official Model Context Protocol (MCP) server for [OTPy.ir](https://otpy.ir) — interact with your OTPy account, inspect usage, send test codes, and manage keys directly from AI assistants.

## Two credentials

This server can use up to two different OTPy credentials, each for a different purpose:

| Credential | Env var / flag | What it's for |
|---|---|---|
| **API key** (project-scoped) | `OTPY_API_KEY` / `--api-key` | Authenticates the OTP API and usage calls: `get_usage`, `send_test_otp`, `verify_test_otp`. This is the same `otpy_...` key you use to send real OTPs from your product. |
| **User key** (user-scoped) | `OTPY_USER_KEY` / `--user-key` | Authenticates project reads, referral tools, and live scope gating for billing/write tools. This is a separate `otpy_uk_...` secret, obtained from the **Integration** page (`/integrate`) on [dash.otpy.ir](https://dash.otpy.ir). |

The API-key-only tools are `get_usage` and `get_integration_snippet`. Project reads (`list_projects`, `list_otp_messages`) use the enabled user key, while `list_transactions` also requires its `billing` scope. Any tool that requires a user key is denied outright if none is configured.

## Installation / Setup

### Cursor

Add to your `.cursor/mcp.json` or Cursor Settings → MCP:

```json
{
  "mcpServers": {
    "otpy": {
      "command": "npx",
      "args": ["-y", "@o-t-p-y/mcp"],
      "env": {
        "OTPY_API_KEY": "otpy_your_api_key_here",
        "OTPY_USER_KEY": "otpy_uk_your_user_key_here"
      }
    }
  }
}
```

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "otpy": {
      "command": "npx",
      "args": ["-y", "@o-t-p-y/mcp"],
      "env": {
        "OTPY_API_KEY": "otpy_your_api_key_here",
        "OTPY_USER_KEY": "otpy_uk_your_user_key_here"
      }
    }
  }
}
```

You can also copy the pre-configured MCP snippet (Cursor, Claude Desktop, Windsurf, and Kilo) from your project's **Project Settings** page (`/project-settings`) on [dash.otpy.ir](https://dash.otpy.ir). Create the user key itself on the **Integration** page (`/integrate`).

The server speaks standard MCP over stdio and works with **any MCP-compatible agent** — Cursor, Claude Desktop, Windsurf, and Kilo are configuration examples, not requirements. Likewise, the `get_integration_snippet` tool covers any code stack (Node.js, Python, Go, PHP, cURL, C#) with framework-neutral code.

### Command-line flags

| Flag | Env var | Purpose |
|---|---|---|
| `--api-key <key>` | `OTPY_API_KEY` | Project API key (`otpy_...`) |
| `--user-key <key>` | `OTPY_USER_KEY` | User key (`otpy_uk_...`) |
| `--base-url <url>` | `OTPY_BASE_URL` | API base URL (default `https://api.otpy.ir`) |
| `-h`, `--help` | — | Print usage and exit |
| `-v`, `--version` | — | Print the version and exit |

Flags win over env vars. Startup notices go to **stderr** only, because stdout carries the JSON-RPC protocol: the server warns when neither key is set, and when you run it by hand in a terminal it notes that it is waiting for an MCP client.

## Scope model (`user_keys`)

Every user key has exactly two independently toggleable scopes, `write` and `billing`, plus a `root` flag that is always *derived* as `write AND billing` — it is never set directly. There is no third, separately-grantable permission.

| Scope | Grants |
|---|---|
| `write` | `send_test_otp`, `verify_test_otp`, `create_api_key`; `referral_set_code`, `referral_cashout`, `referral_transfer` (the referral writes also require `billing`) |
| `billing` | `get_balance`, `list_api_keys`, `list_transactions`, `referral_overview`, `referral_earnings` (the referral writes also require `write`) |
| `root` (derived: `write` and `billing` both true) | Everything above — not a separate scope, just shorthand for "has both". |

Create a user key with the scopes you need on the **Integration** page (`/integrate`) of [dash.otpy.ir](https://dash.otpy.ir) (create/list/revoke and toggling `write`/`billing` all live there). The raw `otpy_uk_...` secret is shown exactly once at creation time — copy it into `OTPY_USER_KEY` immediately.

### How scope verification actually works

Every call to a `write`- or `billing`-gated tool makes a **real, live network request** to `GET /v1/user-keys/self` on the OTPy API, presenting your configured `OTPY_USER_KEY` as a Bearer token. The API hashes it and looks up the *live* row in the `user_keys` table — the same credential's scopes can never be spoofed or bypassed locally. If the key has been revoked or its scopes downgraded on the dashboard, the very next tool call reflects that immediately; there is no local caching of scopes.

**There is no client-side override of any kind.** Earlier versions of this server had a local `OTPY_MCP_WRITE` / `--write` flag that only ever lived in this process's own config — it was never verified against the server, so anyone with shell/env access to their own MCP client could set it and bypass write-tool gating entirely. That flag has been removed outright (not deprecated, not silently downgraded to "restrict only" — deleted). If you still have `OTPY_MCP_WRITE`/`--write` set in an old config, it is now a complete no-op: `parseConfig` doesn't read it at all, and the only thing that can grant write/billing access is a real `user_key` with the matching scope, verified over the network on every call.

If no `OTPY_USER_KEY` is configured at all, every user-key tool is denied (fails closed) — only the unscoped read tools (`get_usage`, `get_integration_snippet`) keep working with the project API key.

### Project grants

A user key can optionally be restricted to specific projects (`user_project_grants`, set on the same Integration page). The rule:

- **Zero grant rows** → unrestricted: the key can act on any project its owner can reach.
- **One or more grant rows** → restricted to exactly those project ids.

 Whenever a tool call includes a `project_id` argument, the server checks this alongside the write/billing scope check (same live network call) and denies the call if the presented user key isn't granted access to that project.

 Referral tools (`referral_*`) take no `project_id`: the referral API refuses any user key that has project grant rows, regardless of its scopes.

## Tools

| Tool | Required scope | Description |
|---|---|---|
| `get_usage` | none | Today's usage, or usage for an inclusive date range up to 90 days |
| `list_projects` | user key | List projects visible to the user key |
| `list_otp_messages` | user key | List messages; status is internal and `verified_at` marks verification, not carrier delivery |
| `list_transactions` | `billing` | List wallet ledger transactions in tomans |
| `get_balance` | `billing` | Current wallet balance (`balance_toman`) |
| `list_api_keys` | `billing` | List project API keys and limits |
| `get_integration_snippet` | none | Generate copyable code snippets |
| `send_test_otp` | `write` | Send a test OTP code to a phone number |
 | `verify_test_otp` | `write` | Verify a test OTP code |
 | `create_api_key` | `write` | Create a new API key with custom limits |
 | `referral_overview` | `billing` | Referral code, percent, fee/minimum, balances, referee count, and cash-outs (exactly what the API returns) |
 | `referral_earnings` | `billing` | Signed referral earnings as JSON or CSV, with cursor paging |
 | `referral_set_code` | `write` + `billing` | Change the referral code once, permanently (requires `confirm: true`) |
 | `referral_cashout` | `write` + `billing` | Request a cash-out to the bank account saved on the dashboard (requires `confirm: true`) |
 | `referral_transfer` | `write` + `billing` | Transfer referral balance to the main wallet (requires `confirm: true`) |

 ### Referral tools

 All referral tools use the **user key** against `/v1/mcp-scope/referral*`; user keys limited to specific projects are refused. Reads (`referral_overview`, `referral_earnings`) need the `billing` scope. Writes need both `write` and `billing`.

 - `referral_set_code`, `referral_cashout`, and `referral_transfer` require `confirm: true`; without it they make no API call and return a warning. Changing the referral code is permanent after one change and invalidates old code/links.
 - Current fee, minimum cash-out, and percent are shown by `referral_overview` and the dashboard; no rate or minimum is hard-coded in the server. Cash-out pays to the شبا saved in the dashboard «کسب درآمد» page; bank-account setup is dashboard-only.
 - `referral_cashout` and `referral_transfer` accept an optional `idempotency_key` (a UUID is generated if omitted) and always return the key used, even on errors/timeouts. Retry advice matches the outcome: transport errors, timeouts, HTTP 5xx, or unreadable success bodies say the first request may have gone through and to retry with the same key; `conflict` says to use a new key for a different request and check `referral_overview`; other 4xx errors and failed local scope checks say no money was moved. They never retry automatically.
 - `referral_earnings` passes signed toman amounts through (clawbacks are negative; balances may be negative). CSV is passed through from the API unchanged; both JSON and CSV include a cursor paging notice when more pages exist — follow the cursor instead of truncating.

Integration snippets always read `OTPY_API_KEY` from the runtime environment; the MCP server never embeds the configured raw API key in generated code.

## License

MIT © [OTPy.ir](https://otpy.ir)
