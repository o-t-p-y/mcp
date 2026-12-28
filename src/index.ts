#!/usr/bin/env node
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Single source of truth for the server version: package.json. Read at runtime
// (rootDir is src/, so a static JSON import of ../package.json would break tsc).
export const SERVER_VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

// Task 30 (#13): the MCP server holds up to TWO credentials:
//  - `apiKey`: the existing project-scoped `api_keys` credential (Task 2/#? --
//    product_authenticate_api_key), used for the read/write OTP-related tools
//    that hit /v1/usage, /v1/otp/send, /v1/otp/verify, etc.
//  - `userKey`: the NEW user-scoped `user_keys` credential (Task 7/13/30 --
//    otpy_uk_... raw secret), used ONLY to verify write/billing scopes via a
//    real network call to GET /v1/user-keys/self (packages/db/migrations/
//    0018_user_key_authenticate.sql + apps/api/src/routes/v1/user-keys.ts).
//
// There is deliberately no more local-only `writeEnabled` flag (the old
// `--write` / `OTPY_MCP_WRITE` mechanism). That flag was never verified
// server-side -- anyone could set the env var locally and bypass it. Real
// scope gating now always requires a live, server-verified answer from
// `verifyUserKeyScopes` below; there is no client-side override, restrictive
// or otherwise, left in this file.
export interface McpServerConfig {
  apiKey: string;
  userKey: string;
  baseUrl: string;
}

export function parseConfig(
  args: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): McpServerConfig {
  const apiKeyArgIdx = args.indexOf("--api-key");
  const apiKey =
    (apiKeyArgIdx !== -1 && args[apiKeyArgIdx + 1]) ||
    env.OTPY_API_KEY ||
    "";

  const userKeyArgIdx = args.indexOf("--user-key");
  const userKey =
    (userKeyArgIdx !== -1 && args[userKeyArgIdx + 1]) ||
    env.OTPY_USER_KEY ||
    "";

  const baseUrlArgIdx = args.indexOf("--base-url");
  const baseUrl =
    (baseUrlArgIdx !== -1 && args[baseUrlArgIdx + 1]) ||
    env.OTPY_BASE_URL ||
    "https://api.otpy.ir";

  return { apiKey, userKey, baseUrl };
}

// Flags that take a value: their next arg is never read as --help/--version.
const VALUE_FLAGS = new Set(["--api-key", "--user-key", "--base-url"]);

export function parseCliAction(args: string[] = process.argv.slice(2)): "help" | "version" | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg !== undefined && VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--version" || arg === "-v") return "version";
  }
  return null;
}

export const HELP_TEXT = `otpy-mcp ${SERVER_VERSION} - OTPy MCP server (stdio)

Usage:
  npx -y @o-t-p-y/mcp [options]

Run by an MCP client (Cursor, Claude Desktop, ...); it speaks JSON-RPC on stdin/stdout.

Options:
  --api-key <key>    Project API key (otpy_...). Env: OTPY_API_KEY
  --user-key <key>   User key (otpy_uk_...) for project reads and write/billing tools. Env: OTPY_USER_KEY
  --base-url <url>   API base URL. Env: OTPY_BASE_URL (default: https://api.otpy.ir)
  -h, --help         Show this help and exit
  -v, --version      Print the version and exit

Docs: https://github.com/o-t-p-y/mcp#readme
`;

/**
 * Human-facing notices for stderr at startup. Pure, so it is unit-testable;
 * stdout is reserved for JSON-RPC and must never carry these.
 */
export function startupNotices(config: McpServerConfig, stdinIsTTY: boolean): string[] {
  const notices: string[] = [];
  if (!config.apiKey && !config.userKey) {
    notices.push(
      "otpy-mcp: warning: neither OTPY_API_KEY nor OTPY_USER_KEY is set; every tool except get_integration_snippet will fail. Pass --api-key / --user-key or set the env vars.",
    );
  }
  if (stdinIsTTY) {
    notices.push(
      "otpy-mcp: waiting for an MCP client on stdin (JSON-RPC). This server is meant to be launched by an MCP client; run with --help for setup.",
    );
  }
  return notices;
}

export const TOOLS = [
  {
    name: "get_usage",
    description:
      "Get OTP usage statistics. Without dates, values cover today. With both from and to (required together), free_used_today and paid_today are totals for the inclusive range up to 90 days, while free_quota_today and daily_limit remain the current plan limits.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", format: "date", description: "Inclusive start date (YYYY-MM-DD); required together with to." },
        to: { type: "string", format: "date", description: "Inclusive end date (YYYY-MM-DD); required together with from." },
      },
      required: [],
    },
  },
  {
    name: "list_projects",
    description: "List the projects visible to the configured OTPY_USER_KEY. This is a read-only user-key operation.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "list_otp_messages",
    description:
      "List recent OTP messages for a project. Requires an enabled OTPY_USER_KEY, but no write or billing scope. Status is internal processing state and does not provide carrier delivery receipts; verified_at marks user verification.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project ID." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Number of messages to return (default 50, maximum 100)." },
      },
      required: ["project_id"],
    },
  },
  {
    name: "list_transactions",
    description:
      "List recent wallet ledger transactions for a project. Requires an enabled OTPY_USER_KEY with the billing scope. Amounts are in tomans.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project ID." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Number of transactions to return (default 50, maximum 100)." },
      },
      required: ["project_id"],
    },
  },
  {
    name: "get_balance",
    description:
      "Get the current wallet balance for a project. Requires a user_key with the 'billing' scope (see README).",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project ID." },
      },
      required: ["project_id"],
    },
  },
  {
    name: "list_api_keys",
    description:
      "List active API keys and their configured quota limits for the project. Requires a user_key with the 'billing' scope (see README).",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project ID." },
      },
      required: ["project_id"],
    },
  },
  {
    name: "get_integration_snippet",
    description: "Get ready-to-use code integration snippet for a specific language (nodejs, python, go, php, curl, csharp).",
    inputSchema: {
      type: "object",
      properties: {
        language: {
          type: "string",
          enum: ["nodejs", "python", "go", "php", "curl", "csharp"],
          description: "Target programming language.",
        },
      },
      required: ["language"],
    },
  },
  {
    name: "send_test_otp",
    description:
      "Send a test login OTP to a phone number. Requires a user_key with the 'write' scope, verified live against the OTPy API (see README).",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "Iranian phone number in format 09xxxxxxxxx." },
      },
      required: ["phone"],
    },
  },
  {
    name: "verify_test_otp",
    description:
      "Verify a test OTP code for a phone number. Requires a user_key with the 'write' scope, verified live against the OTPy API (see README).",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "Iranian phone number in format 09xxxxxxxxx." },
        code: { type: "string", description: "6-digit OTP code." },
      },
      required: ["phone", "code"],
    },
  },
  {
    name: "create_api_key",
    description:
      "Create a new API key with optional daily/weekly/monthly limits. Requires a user_key with the 'write' scope, verified live against the OTPy API (see README).",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project ID." },
        name: { type: "string", description: "Key name." },
        limit_daily_otp: { type: "number", description: "Optional daily OTP limit." },
        limit_weekly_otp: { type: "number", description: "Optional weekly OTP limit." },
        limit_monthly_otp: { type: "number", description: "Optional monthly OTP limit." },
      },
      required: ["project_id", "name"],
    },
  },
  {
    name: "referral_overview",
    description:
      "Get your referral overview exactly as the OTPy API returns it: referral code, whether the code can still change, current percent, fee, minimum cash-out, referral balance, total earned, referee count, and pending/past cash-outs. Amounts are in tomans; balances can be negative and pass through unchanged. Requires a user_key with the 'billing' scope, verified live against the OTPy API; user keys limited to specific projects are refused. Bank account (شبا) setup is dashboard-only and not available as a tool.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "referral_earnings",
    description:
      "List your signed referral earnings (clawbacks are negative; amounts are in tomans). Requires a user_key with the 'billing' scope, verified live against the OTPy API; user keys limited to specific projects are refused. Optional from/to (YYYY-MM-DD, pass both together), referee_id (exact referee user ID), cursor, limit (1-1000; default 50), and format ('json' or 'csv'). CSV is passed through from the API unchanged. If more pages exist, the result says so and includes the next cursor in both formats; follow the cursor until no next cursor is returned instead of truncating.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", format: "date", description: "Inclusive start date (YYYY-MM-DD); pass together with to." },
        to: { type: "string", format: "date", description: "Inclusive end date (YYYY-MM-DD); pass together with from." },
        referee_id: { type: "string", description: "Optional exact referee user ID (UUID)." },
        cursor: { type: "string", description: "Pagination cursor returned by a previous referral_earnings call." },
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "Rows per page (default 50, maximum 1000)." },
        format: { type: "string", enum: ["json", "csv"], description: "Output format (default json)." },
      },
      required: [],
    },
  },
  {
    name: "referral_set_code",
    description:
      "Change your referral code. Requires a user_key with both the 'write' and 'billing' scopes, verified live against the OTPy API; user keys limited to specific projects are refused. The code can be changed only ONCE and forever: the change cannot be undone, and your old code and all links using it stop working. Requires confirm: true; without it no API call is made and a warning is returned.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "New referral code (5-20 characters: A-Z, 0-9, underscore or hyphen)." },
        confirm: { type: "boolean", description: "Must be true to confirm this permanent, one-time change." },
      },
      required: ["code", "confirm"],
    },
  },
  {
    name: "referral_cashout",
    description:
      "Request a cash-out from your referral balance to the bank account (شبا) saved in the dashboard «کسب درآمد» page. Amount is in tomans and must be a positive safe integer. Requires a user_key with both the 'write' and 'billing' scopes, verified live against the OTPy API; user keys limited to specific projects are refused. This moves money and requires confirm: true; without it no API call is made and a warning is returned. A fee applies — read the current fee and minimum with referral_overview or the dashboard (no rate or minimum is hardcoded here). Bank account (شبا) setup is dashboard-only; if the API reports iban_required, add it in the dashboard «کسب درآمد» page. Accepts an optional idempotency_key or generates a UUID; the key used is always returned and must be reused on retry (the tool never retries automatically).",
    inputSchema: {
      type: "object",
      properties: {
        amount_toman: { type: "integer", minimum: 1, description: "Cash-out amount in tomans (positive safe integer)." },
        idempotency_key: { type: "string", description: "Optional idempotency key (up to 100 characters); generated as a UUID if omitted." },
        confirm: { type: "boolean", description: "Must be true to confirm this money-moving cash-out request." },
      },
      required: ["amount_toman", "confirm"],
    },
  },
  {
    name: "referral_transfer",
    description:
      "Transfer an amount in tomans from your referral balance to your main wallet. Amount must be a positive safe integer. Requires a user_key with both the 'write' and 'billing' scopes, verified live against the OTPy API; user keys limited to specific projects are refused. This moves money and requires confirm: true; without it no API call is made and a warning is returned. A fee applies — read the current fee with referral_overview or the dashboard (no rate is hardcoded here). Accepts an optional idempotency_key or generates a UUID; the key used is always returned and must be reused on retry (the tool never retries automatically).",
    inputSchema: {
      type: "object",
      properties: {
        amount_toman: { type: "integer", minimum: 1, description: "Transfer amount in tomans (positive safe integer)." },
        idempotency_key: { type: "string", description: "Optional idempotency key (up to 100 characters); generated as a UUID if omitted." },
        confirm: { type: "boolean", description: "Must be true to confirm this money-moving transfer." },
      },
      required: ["amount_toman", "confirm"],
    },
  },
];

// Tools requiring the `write` scope on the presented user_key.
const WRITE_TOOLS = [
  "send_test_otp",
  "verify_test_otp",
  "create_api_key",
  "referral_set_code",
  "referral_cashout",
  "referral_transfer",
];
// Tools requiring the `billing` scope on the presented user_key.
// Mapping per the plan: billing -> get_balance/list_api_keys/topup endpoints.
// `root` is never a separate gate -- it is just "has both write AND billing".
// Referral writes need both write AND billing; referral reads need billing.
const BILLING_TOOLS = [
  "get_balance",
  "list_api_keys",
  "list_transactions",
  "referral_overview",
  "referral_earnings",
  "referral_set_code",
  "referral_cashout",
  "referral_transfer",
];
const USER_KEY_TOOLS = [
  "list_projects",
  "list_otp_messages",
  "list_transactions",
  "referral_overview",
  "referral_earnings",
  "referral_set_code",
  "referral_cashout",
  "referral_transfer",
];

export interface UserKeyScopes {
  write: boolean;
  billing: boolean;
  root: boolean;
  enabled: boolean;
}

export type ScopeVerification =
  | { ok: true; scopes: UserKeyScopes; projectAllowed: boolean | null }
  | { ok: false; reason: string };

/**
 * Real, server-verified scope check -- a live network call to
 * GET /v1/user-keys/self (packages/db/migrations/0018_user_key_authenticate.sql
 * via apps/api/src/routes/v1/user-keys.ts), never a client-side-only flag.
 *
 * When no `userKey` is configured at all, this deliberately returns "ok" with
 * every scope false rather than an error -- read-only tools (get_usage,
 * get_integration_snippet) must keep working with only a project api_key
 * configured, and write/billing tools must be denied (not crash) with a
 * clear message telling the operator to configure OTPY_USER_KEY.
 */
export async function verifyUserKeyScopes(
  config: McpServerConfig,
  fetchFn: typeof fetch = globalThis.fetch,
  projectId?: string,
  signal?: AbortSignal,
): Promise<ScopeVerification> {
  if (!config.userKey) {
    return {
      ok: true,
      scopes: { write: false, billing: false, root: false, enabled: false },
      projectAllowed: null,
    };
  }

  try {
    const url = new URL(`${config.baseUrl}/v1/user-keys/self`);
    if (projectId) url.searchParams.set("project_id", projectId);

    const fetchPromise = fetchFn(url.toString(), {
      headers: { authorization: `Bearer ${config.userKey}` },
      ...(signal ? { signal } : {}),
    });
    const res = signal
      ? await awaitWithAbort(Promise.resolve(fetchPromise), signal)
      : await fetchPromise;

    if (res.status === 401) {
      return { ok: false, reason: "The configured user_key was rejected (invalid, unknown, or revoked)." };
    }
    if (!res.ok) {
      return { ok: false, reason: `Scope verification request failed with status ${res.status}.` };
    }

    const bodyPromise = res.json();
    const data = (signal
      ? await awaitWithAbort(Promise.resolve(bodyPromise), signal)
      : await bodyPromise) as {
      write?: unknown;
      billing?: unknown;
      root?: unknown;
      enabled?: unknown;
      project_allowed?: unknown;
    };

    if (typeof data.write !== "boolean" || typeof data.billing !== "boolean") {
      return { ok: false, reason: "Scope verification response was malformed." };
    }

    return {
      ok: true,
      scopes: {
        write: data.write,
        billing: data.billing,
        root: Boolean(data.root),
        enabled: Boolean(data.enabled),
      },
      projectAllowed: typeof data.project_allowed === "boolean" ? data.project_allowed : null,
    };
  } catch (err) {
    return { ok: false, reason: `Network error while verifying user_key scopes: ${String(err)}` };
  }
}

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function toolError(text: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { isError: true, content: [{ type: "text", text }] };
}

// Cap for non-JSON bodies (e.g. a proxy's HTML error page) echoed back to the agent.
const MAX_RAW_BODY = 2000;

/**
 * One place for every OTPy API call a tool makes. The body is read as text and
 * then parsed as JSON, so a non-JSON response (a proxy 502 page, an empty 503)
 * becomes the raw text or `HTTP <status>` instead of a JSON SyntaxError, and any
 * non-2xx status is always flagged with `isError`.
 */
async function callApi(
  fetchFn: typeof fetch,
  url: string | (() => string),
  init: RequestInit,
): Promise<ToolResult> {
  let target: string;
  try {
    // A builder lets `new URL(...)` throw here (malformed --base-url) instead of
    // escaping handleToolCall as an unhandled rejection.
    target = typeof url === "function" ? url() : url;
  } catch (err) {
    return toolError(`Invalid OTPy base URL (check OTPY_BASE_URL / --base-url): ${String(err)}`);
  }
  let res: Response;
  let body: string;
  try {
    res = await fetchFn(target, init);
    body = await res.text();
  } catch (err) {
    return toolError(`Network error: ${String(err)}`);
  }

  let text: string;
  try {
    text = JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    const raw = body.trim().slice(0, MAX_RAW_BODY);
    text = res.ok ? raw || `HTTP ${res.status}` : raw ? `HTTP ${res.status}: ${raw}` : `HTTP ${res.status}`;
  }
  return { isError: !res.ok, content: [{ type: "text", text }] };
}

function requireProjectId(args: Record<string, unknown>): string | ToolResult {
  return typeof args.project_id === "string" && args.project_id
    ? args.project_id
    : toolError("Error: project_id is required.");
}

function requireApiKey(config: McpServerConfig): ToolResult | null {
  return config.apiKey ? null : toolError("Error: OTPY_API_KEY is not configured.");
}

type ReferralToolName =
  | "referral_overview"
  | "referral_earnings"
  | "referral_set_code"
  | "referral_cashout"
  | "referral_transfer";

function isReferralTool(name: string): name is ReferralToolName {
  return (
    name === "referral_overview" ||
    name === "referral_earnings" ||
    name === "referral_set_code" ||
    name === "referral_cashout" ||
    name === "referral_transfer"
  );
}

/** Confirmation warnings are checked before any network call (including scope check). */
function referralConfirmWarning(name: string, args: Record<string, unknown>): ToolResult | null {
  if (!isReferralTool(name) || name === "referral_overview" || name === "referral_earnings") {
    return null;
  }
  if (args.confirm === true) return null;
  const noCall = "No API call was made.";
  if (name === "referral_set_code") {
    return toolError(
      `Warning: your referral code can be changed only ONCE, and the change is forever. It cannot be undone, and your old code and all links using it stop working. ${noCall} Call referral_set_code again with confirm: true if you understand and want to proceed.`,
    );
  }
  if (name === "referral_cashout") {
    return toolError(
      `Warning: referral_cashout moves money from your referral balance by creating a cash-out request that pays to the bank account (شبا) saved in the dashboard «کسب درآمد» page. A fee applies — read the current fee and minimum with referral_overview or the dashboard; no rate or minimum is hardcoded here. ${noCall} Call referral_cashout again with confirm: true to proceed.`,
    );
  }
  return toolError(
    `Warning: referral_transfer moves money from your referral balance into your main wallet. A fee applies — read the current fee with referral_overview or the dashboard; no rate is hardcoded here. ${noCall} Call referral_transfer again with confirm: true to proceed.`,
  );
}

type ReferralApiResult =
  | { ok: boolean; status: number; body: string; headers: Headers | null }
  | { transportError: string };

function referralEndpoint(config: McpServerConfig, path: string): string {
  return new URL(`${config.baseUrl.replace(/\/+$/, "")}${path}`).toString();
}

/** AbortSignal.timeout only rejects fetch implementations that honor the signal; race
 *  both response headers and body reading against the same signal explicitly. */
async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new Error("The operation timed out");
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("The operation timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function requestReferralApi(
  fetchFn: typeof fetch,
  buildUrl: () => string,
  init: RequestInit,
): Promise<ReferralApiResult> {
  let target: string;
  try {
    target = buildUrl();
  } catch (err) {
    return {
      transportError: `Invalid OTPy base URL (check OTPY_BASE_URL / --base-url): ${String(err)}`,
    };
  }
  const signal = AbortSignal.timeout(30_000);
  try {
    const res = await awaitWithAbort(Promise.resolve(fetchFn(target, { ...init, signal })), signal);
    const body = await awaitWithAbort(Promise.resolve(res.text()), signal);
    return { ok: res.ok, status: res.status, body, headers: res.headers ?? null };
  } catch (err) {
    return { transportError: `Network error or timeout: ${String(err)}` };
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON.
  }
  return null;
}

function parseJsonValue(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function mapReferralErrorCode(kind: ReferralToolName, code: string): string | null {
  switch (code) {
    case "unauthorized":
      return "The configured user_key was rejected (invalid, unknown, or revoked).";
    case "forbidden":
      return "Access denied: referral tools require an unrestricted user_key with the required scopes; user keys limited to specific projects are refused.";
    case "service_unavailable":
      return "The referral service is temporarily unavailable. Try again shortly.";
    case "overflow":
      return "The API could not safely represent one of the amounts; check referral_overview for current balances.";
    case "bad_date_range":
      return "Invalid date range: pass both from and to as YYYY-MM-DD with to on or after from and within the allowed range.";
    case "bad_referee_id":
      return "referee_id must be a valid UUID.";
    case "bad_limit":
      return "limit must be an integer between 1 and 1000.";
    case "bad_cursor":
      return "Invalid cursor; use the cursor returned by the previous referral_earnings response.";
    case "bad_format":
      return "format must be json or csv.";
    case "bad_code_input":
      return "Invalid referral code input; code must be a string of at most 64 characters.";
    case "invalid":
      if (kind === "referral_set_code") {
        return "Invalid referral code: use 5-20 characters (A-Z, 0-9, _ or -) and choose a code different from your current one.";
      }
      return "Invalid request for this referral operation; check the amount and parameters.";
    case "taken":
      return "That referral code is already in use. Choose a different code.";
    case "already_changed":
      return "Your referral code has already been changed once and can never be changed again.";
    case "kyc_required":
      return "Identity verification (KYC) must be completed before requesting a cash-out.";
    case "iban_required":
      return "No bank account (شبا) is saved yet. Add your شبا in the dashboard «کسب درآمد» page, then retry.";
    case "below_minimum":
      return "Amount is below the current minimum cash-out amount; read the current minimum with referral_overview.";
    case "insufficient":
      return "Insufficient referral balance.";
    case "pending_exists":
      return "A cash-out request is already pending; wait for it to be resolved before requesting another.";
    case "bad_cashout_input":
      return "Invalid cash-out input; amount_toman must be a positive safe integer and idempotency_key must be at most 100 characters.";
    case "bad_transfer_input":
      return "Invalid transfer input; amount_toman must be a positive safe integer and idempotency_key must be at most 100 characters.";
    case "conflict":
      return "This idempotency_key was already used with different parameters. Use a new idempotency_key for a different request. Check referral_overview to see whether the original request was recorded.";
    default:
      return null;
  }
}

function formatReferralError(kind: ReferralToolName, status: number, body: string): string {
  const parsed = parseJsonObject(body);
  const code = typeof parsed?.error === "string" ? parsed.error : null;
  if (code) {
    const mapped = mapReferralErrorCode(kind, code);
    return mapped
      ? `${mapped} (error: ${code})`
      : `Referral API request failed with HTTP ${status} (error: ${code}).`;
  }
  const raw = body.trim().slice(0, 300);
  return raw
    ? `Referral API request failed with HTTP ${status}: ${raw}`
    : `Referral API request failed with HTTP ${status}.`;
}

function formatReferralJsonSuccess(body: string, key?: string): ToolResult {
  const parsed = parseJsonValue(body);
  let text: string;
  if (parsed.ok) {
    if (key && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
      text = JSON.stringify(
        { ...(parsed.value as Record<string, unknown>), idempotency_key: key },
        null,
        2,
      );
    } else {
      text = JSON.stringify(parsed.value, null, 2);
    }
  } else {
    text = body.trim();
    if (key) text = `${text}${text ? "\n" : ""}idempotency_key: ${key}`;
  }
  return { content: [{ type: "text", text }] };
}

function pagingNotice(cursor: string): string {
  return `More pages are available. Next cursor (next_cursor): ${cursor}. Call referral_earnings again with cursor="${cursor}" and the same filters to fetch the next page.`;
}

function formatEarningsJsonSuccess(body: string): ToolResult {
  const parsed = parseJsonObject(body);
  if (parsed) {
    const cursor =
      typeof parsed.next_cursor === "string" && parsed.next_cursor.length > 0
        ? parsed.next_cursor
        : null;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            cursor ? { ...parsed, notice: pagingNotice(cursor) } : parsed,
            null,
            2,
          ),
        },
      ],
    };
  }
  return { content: [{ type: "text", text: body.trim() }] };
}

function formatEarningsCsvSuccess(body: string, nextCursor: string | null): ToolResult {
  if (!nextCursor) return { content: [{ type: "text", text: body }] };
  const separator = body.endsWith("\n") ? "\n" : "\n\n";
  return {
    content: [
      {
        type: "text",
        text: `${body}${separator}${pagingNotice(nextCursor)}`,
      },
    ],
  };
}

const RETRY_MAYBE =
  "The first request may have gone through. Retry with the same idempotency_key.";
const NO_MONEY_MOVED = "No money was moved.";

function referralErrorCode(body: string): string | null {
  const parsed = parseJsonObject(body);
  return typeof parsed?.error === "string" ? parsed.error : null;
}

function referralWriteError(base: string, key: string, advice?: string): ToolResult {
  return toolError([base, `idempotency_key: ${key}`, ...(advice ? [advice] : [])].join("\n"));
}

function referralWriteJsonSuccess(body: string, status: number, key: string): ToolResult {
  const parsed = parseJsonValue(body);
  if (
    !parsed.ok ||
    !parsed.value ||
    typeof parsed.value !== "object" ||
    Array.isArray(parsed.value)
  ) {
    return referralWriteError(
      `Error: Received HTTP ${status} with an unreadable response body.`,
      key,
      RETRY_MAYBE,
    );
  }
  return formatReferralJsonSuccess(body, key);
}

function referralJsonResponse(kind: ReferralToolName, result: ReferralApiResult): ToolResult {
  if ("transportError" in result) return toolError(`Error: ${result.transportError}`);
  if (!result.ok) return toolError(`Error: ${formatReferralError(kind, result.status, result.body)}`);
  return formatReferralJsonSuccess(result.body);
}

async function handleReferralToolCall(
  name: ReferralToolName,
  args: Record<string, unknown>,
  config: McpServerConfig,
  fetchFn: typeof fetch,
): Promise<ToolResult> {
  const authHeaders = { authorization: `Bearer ${config.userKey}` };

  if (name === "referral_overview") {
    const accessError = await checkToolAccess(name, args, config, fetchFn, AbortSignal.timeout(30_000));
    if (accessError) return accessError;
    const result = await requestReferralApi(
      fetchFn,
      () => referralEndpoint(config, "/v1/mcp-scope/referral"),
      { method: "GET", headers: authHeaders },
    );
    return referralJsonResponse(name, result);
  }

  if (name === "referral_earnings") {
    const format = args.format === undefined ? "json" : args.format;
    if (format !== "json" && format !== "csv") {
      return toolError('Error: format must be "json" or "csv".');
    }
    for (const field of ["from", "to", "referee_id", "cursor"] as const) {
      if (args[field] !== undefined && typeof args[field] !== "string") {
        return toolError(`Error: ${field} must be a string.`);
      }
    }
    if (args.limit !== undefined) {
      if (
        typeof args.limit !== "number" ||
        !Number.isInteger(args.limit) ||
        args.limit < 1 ||
        args.limit > 1000
      ) {
        return toolError("Error: limit must be an integer between 1 and 1000.");
      }
    }
    const accessError = await checkToolAccess(name, args, config, fetchFn, AbortSignal.timeout(30_000));
    if (accessError) return accessError;

    const result = await requestReferralApi(
      fetchFn,
      () => {
        const url = new URL(referralEndpoint(config, "/v1/mcp-scope/referral/earnings"));
        if (typeof args.from === "string") url.searchParams.set("from", args.from);
        if (typeof args.to === "string") url.searchParams.set("to", args.to);
        if (typeof args.referee_id === "string") url.searchParams.set("referee_id", args.referee_id);
        if (typeof args.cursor === "string") url.searchParams.set("cursor", args.cursor);
        if (typeof args.limit === "number") url.searchParams.set("limit", String(args.limit));
        if (format === "csv") url.searchParams.set("format", "csv");
        return url.toString();
      },
      { method: "GET", headers: authHeaders },
    );
    if ("transportError" in result) return toolError(`Error: ${result.transportError}`);
    if (!result.ok) {
      return toolError(`Error: ${formatReferralError(name, result.status, result.body)}`);
    }
    if (format === "csv") {
      const nextCursor = result.headers?.get("x-next-cursor") ?? null;
      return formatEarningsCsvSuccess(result.body, nextCursor || null);
    }
    return formatEarningsJsonSuccess(result.body);
  }

  if (name === "referral_set_code") {
    if (typeof args.code !== "string" || args.code.trim() === "") {
      return toolError("Error: code is required and must be a non-empty string.");
    }
    const accessError = await checkToolAccess(name, args, config, fetchFn, AbortSignal.timeout(30_000));
    if (accessError) return accessError;
    const result = await requestReferralApi(
      fetchFn,
      () => referralEndpoint(config, "/v1/mcp-scope/referral/code"),
      {
        method: "PUT",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ code: args.code }),
      },
    );
    return referralJsonResponse(name, result);
  }

  // referral_cashout / referral_transfer: money-moving writes with idempotency keys.
  let providedKey: string | null = null;
  if (args.idempotency_key !== undefined && args.idempotency_key !== null) {
    if (typeof args.idempotency_key !== "string") {
      return toolError("Error: idempotency_key must be a non-empty string of at most 100 characters.");
    }
    const trimmedKey = args.idempotency_key.trim();
    if (trimmedKey.length === 0 || trimmedKey.length > 100) {
      return toolError("Error: idempotency_key must be a non-empty string of at most 100 characters.");
    }
    providedKey = trimmedKey;
  }
  const idempotencyKey = providedKey ?? randomUUID();
  const amount = args.amount_toman;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    return referralWriteError(
      "Error: amount_toman must be a positive safe integer amount in tomans.",
      idempotencyKey,
      NO_MONEY_MOVED,
    );
  }
  const accessError = await checkToolAccess(name, args, config, fetchFn, AbortSignal.timeout(30_000));
  if (accessError) {
    return referralWriteError(
      accessError.content[0]?.text ?? "Error",
      idempotencyKey,
      NO_MONEY_MOVED,
    );
  }

  const path = name === "referral_cashout" ? "/cashouts" : "/transfers";
  const result = await requestReferralApi(
    fetchFn,
    () => referralEndpoint(config, `/v1/mcp-scope/referral${path}`),
    {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ amount_toman: amount, idempotency_key: idempotencyKey }),
    },
  );
  if ("transportError" in result) {
    return referralWriteError(`Error: ${result.transportError}`, idempotencyKey, RETRY_MAYBE);
  }
  if (!result.ok) {
    const base = `Error: ${formatReferralError(name, result.status, result.body)}`;
    const code = referralErrorCode(result.body);
    if (code === "conflict") return referralWriteError(base, idempotencyKey);
    if (result.status >= 500 && result.status <= 599) {
      return referralWriteError(base, idempotencyKey, RETRY_MAYBE);
    }
    return referralWriteError(base, idempotencyKey, NO_MONEY_MOVED);
  }
  return referralWriteJsonSuccess(result.body, result.status, idempotencyKey);
}

const PHONE_RE = /^09\d{9}$/;
// Same pattern the API enforces on POST /v1/otp/verify.
const CODE_RE = /^\d{6}$/;

async function checkToolAccess(
  name: string,
  args: Record<string, unknown>,
  config: McpServerConfig,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  const needsWrite = WRITE_TOOLS.includes(name);
  const needsBilling = BILLING_TOOLS.includes(name);
  const needsUserKey = USER_KEY_TOOLS.includes(name);

  if (!needsWrite && !needsBilling && !needsUserKey) return null;

  const projectId = typeof args.project_id === "string" ? args.project_id : undefined;
  const verification = await verifyUserKeyScopes(config, fetchFn, projectId, signal);

  if (!verification.ok) {
    return toolError(
      `❌ Could not verify this MCP connection's user_key scopes: ${verification.reason}\nConfigure a valid user_key (OTPY_USER_KEY / --user-key), obtained from the "Integration" page at https://dash.otpy.ir/integrate.`,
    );
  }

  if (!verification.scopes.enabled) {
    return toolError(
      `❌ No valid user_key is configured for this MCP connection.\nThis tool requires a user_key with the required scope. Create one on the "Integration" page at https://dash.otpy.ir/integrate and set OTPY_USER_KEY (or --user-key).`,
    );
  }

  if (needsWrite && !verification.scopes.write) {
    return toolError(
      `❌ This MCP connection's user_key does not have the 'write' scope.\nWrite actions (sending test OTPs, creating/modifying keys) require a user_key with write enabled. Configure this on the "Integration" page at https://dash.otpy.ir/integrate.`,
    );
  }

  if (needsBilling && !verification.scopes.billing) {
    return toolError(
      `❌ This MCP connection's user_key does not have the 'billing' scope.\nBilling-related reads (balance, API key listing) require a user_key with billing enabled. Configure this on the "Integration" page at https://dash.otpy.ir/integrate.`,
    );
  }

  if (projectId && verification.projectAllowed === false) {
    return toolError(
      `❌ This MCP connection's user_key is not granted access to project ${projectId}.\nEither omit project_id, or grant this user_key access to that project on the "Integration" page at https://dash.otpy.ir/integrate.`,
    );
  }

  return null;
}

export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  config: McpServerConfig,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ToolResult> {
  const confirmationWarning = referralConfirmWarning(name, args);
  if (confirmationWarning) return confirmationWarning;

  if (isReferralTool(name)) {
    return handleReferralToolCall(name, args, config, fetchFn);
  }

  const accessError = await checkToolAccess(name, args, config, fetchFn);
  if (accessError) return accessError;

  if (name === "get_usage") {
    const missingKey = requireApiKey(config);
    if (missingKey) return missingKey;
    return callApi(fetchFn, () => {
      const url = new URL(`${config.baseUrl}/v1/usage`);
      if (typeof args.from === "string") url.searchParams.set("from", args.from);
      if (typeof args.to === "string") url.searchParams.set("to", args.to);
      return url.toString();
    }, {
      headers: { authorization: `Bearer ${config.apiKey}` },
    });
  }

  if (name === "list_projects") {
    return callApi(fetchFn, `${config.baseUrl}/v1/mcp-scope/projects`, {
      headers: { authorization: `Bearer ${config.userKey}` },
    });
  }

  if (name === "list_otp_messages" || name === "list_transactions") {
    const projectId = requireProjectId(args);
    if (typeof projectId !== "string") return projectId;

    const limit = typeof args.limit === "number" ? args.limit : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return toolError("Error: limit must be an integer between 1 and 100.");
    }

    const endpoint = name === "list_otp_messages" ? "otp-messages" : "ledger";
    return callApi(fetchFn, () => {
      const url = new URL(`${config.baseUrl}/v1/mcp-scope/projects/${encodeURIComponent(projectId)}/${endpoint}`);
      url.searchParams.set("limit", String(limit));
      return url.toString();
    }, {
      headers: { authorization: `Bearer ${config.userKey}` },
    });
  }

  if (name === "get_balance") {
    const projectId = requireProjectId(args);
    if (typeof projectId !== "string") return projectId;
    return callApi(fetchFn, () => {
      const url = new URL(`${config.baseUrl}/v1/mcp-scope/balance`);
      url.searchParams.set("project_id", projectId);
      return url.toString();
    }, {
      headers: { authorization: `Bearer ${config.userKey}` },
    });
  }

  if (name === "get_integration_snippet") {
    const lang = String(args.language || "nodejs");
    let snippet = "";
    if (lang === "python") {
      snippet = `import os\nimport requests\n\nres = requests.post("https://api.otpy.ir/v1/otp/send", json={"phone": "09123456789"}, headers={"Authorization": f"Bearer {os.environ['OTPY_API_KEY']}"})\nprint(res.json())`;
    } else if (lang === "curl") {
      snippet = `curl -X POST https://api.otpy.ir/v1/otp/send -H "Authorization: Bearer $OTPY_API_KEY" -H "Content-Type: application/json" -d '{"phone": "09123456789"}'`;
    } else if (lang === "go") {
      snippet = `package main\n\nimport (\n\t"bytes"\n\t"encoding/json"\n\t"fmt"\n\t"net/http"\n\t"os"\n)\n\nfunc main() {\n\tpayload, _ := json.Marshal(map[string]string{"phone": "09123456789"})\n\treq, _ := http.NewRequest("POST", "https://api.otpy.ir/v1/otp/send", bytes.NewBuffer(payload))\n\treq.Header.Set("Authorization", "Bearer "+os.Getenv("OTPY_API_KEY"))\n\treq.Header.Set("Content-Type", "application/json")\n\tresp, err := http.DefaultClient.Do(req)\n\tif err != nil {\n\t\tpanic(err)\n\t}\n\tdefer resp.Body.Close()\n\tvar result map[string]any\n\tjson.NewDecoder(resp.Body).Decode(&result)\n\tfmt.Println(result)\n}`;
    } else if (lang === "php") {
      // Framework-neutral: plain cURL works in any PHP stack (Laravel, Symfony,
      // WordPress, plain scripts). Do not assume Laravel's Http facade.
      snippet = `<?php\n\n$ch = curl_init('https://api.otpy.ir/v1/otp/send');\ncurl_setopt_array($ch, [\n    CURLOPT_RETURNTRANSFER => true,\n    CURLOPT_POST => true,\n    CURLOPT_HTTPHEADER => [\n        'Authorization: Bearer ' . getenv('OTPY_API_KEY'),\n        'Content-Type: application/json',\n    ],\n    CURLOPT_POSTFIELDS => json_encode(['phone' => '09123456789']),\n]);\n$response = curl_exec($ch);\ncurl_close($ch);\necho $response;`;
    } else if (lang === "csharp") {
      snippet = `using System;\nusing System.Net.Http;\nusing System.Net.Http.Headers;\nusing System.Text;\n\nusing var client = new HttpClient();\nclient.DefaultRequestHeaders.Authorization =\n    new AuthenticationHeaderValue("Bearer", Environment.GetEnvironmentVariable("OTPY_API_KEY"));\n\nvar content = new StringContent(\n    "{\\"phone\\":\\"09123456789\\"}",\n    Encoding.UTF8,\n    "application/json");\n\nvar response = await client.PostAsync("https://api.otpy.ir/v1/otp/send", content);\nvar body = await response.Content.ReadAsStringAsync();\nConsole.WriteLine(body);`;
    } else {
      snippet = `import { OtpyClient } from "@o-t-p-y/sdk";\nconst otpy = new OtpyClient({ apiKey: process.env.OTPY_API_KEY! });\nawait otpy.sendOtp("09123456789");`;
    }
    return { content: [{ type: "text", text: snippet }] };
  }

  if (name === "send_test_otp") {
    const missingKey = requireApiKey(config);
    if (missingKey) return missingKey;
    const phone = String(args.phone || "");
    if (!PHONE_RE.test(phone)) {
      return toolError("Invalid phone format. Expected 09xxxxxxxxx.");
    }
    return callApi(fetchFn, `${config.baseUrl}/v1/otp/send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ phone }),
    });
  }

  if (name === "verify_test_otp") {
    const missingKey = requireApiKey(config);
    if (missingKey) return missingKey;
    const phone = String(args.phone || "");
    if (!PHONE_RE.test(phone)) {
      return toolError("Invalid phone format. Expected 09xxxxxxxxx.");
    }
    const code = String(args.code ?? "").trim();
    if (!CODE_RE.test(code)) {
      return toolError("Invalid code format. Expected a 6-digit code.");
    }
    return callApi(fetchFn, `${config.baseUrl}/v1/otp/verify`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ phone, code }),
    });
  }

  if (name === "list_api_keys") {
    const projectId = requireProjectId(args);
    if (typeof projectId !== "string") return projectId;
    return callApi(fetchFn, `${config.baseUrl}/v1/mcp-scope/projects/${encodeURIComponent(projectId)}/api-keys`, {
      headers: { authorization: `Bearer ${config.userKey}` },
    });
  }

  if (name === "create_api_key") {
    const projectId = requireProjectId(args);
    if (typeof projectId !== "string") return projectId;
    const body: Record<string, unknown> = { name: String(args.name ?? "") };
    for (const key of ["limit_daily_otp", "limit_weekly_otp", "limit_monthly_otp"] as const) {
      if (typeof args[key] === "number") body[key] = args[key];
    }
    return callApi(fetchFn, `${config.baseUrl}/v1/mcp-scope/projects/${encodeURIComponent(projectId)}/api-keys`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.userKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  return toolError(`Unknown tool: ${name}`);
}

export function startMcpServer(
  config: McpServerConfig = parseConfig(),
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  fetchFn: typeof fetch = globalThis.fetch,
) {
  const rl = createInterface({ input, terminal: false });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let request: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      request = JSON.parse(trimmed);
    } catch {
      output.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n",
      );
      return;
    }

    if (!request.method) return;

    if (request.method === "initialize") {
      output.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: {
              name: "otpy-mcp",
              version: SERVER_VERSION,
            },
          },
        }) + "\n",
      );
      return;
    }

    if (request.method === "notifications/initialized") {
      return;
    }

    if (request.method === "ping") {
      output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }) + "\n");
      return;
    }

    if (request.method === "tools/list") {
      output.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { tools: TOOLS },
        }) + "\n",
      );
      return;
    }

    if (request.method === "tools/call") {
      const toolName = String((request.params as { name?: string })?.name || "");
      const toolArgs = ((request.params as { arguments?: Record<string, unknown> })?.arguments ||
        {}) as Record<string, unknown>;

      // Last-resort guard: an unexpected throw must become a JSON-RPC error,
      // not an unhandled rejection that kills the stdio server.
      let res: ToolResult;
      try {
        res = await handleToolCall(toolName, toolArgs, config, fetchFn);
      } catch (err) {
        output.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32603, message: `Internal error: ${String(err)}` },
          }) + "\n",
        );
        return;
      }
      output.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: res,
        }) + "\n",
      );
      return;
    }

    output.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: `Method not found: ${request.method}` },
      }) + "\n",
    );
  });
}

// Auto-start when executed directly. npm links bins via symlink, so argv[1]
// is the link path while import.meta.url is the realpath — compare realpaths.
const invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  const action = parseCliAction();
  if (action === "help") {
    process.stdout.write(HELP_TEXT);
  } else if (action === "version") {
    process.stdout.write(`${SERVER_VERSION}\n`);
  } else {
    const config = parseConfig();
    for (const notice of startupNotices(config, Boolean(process.stdin.isTTY))) {
      process.stderr.write(`${notice}\n`);
    }
    startMcpServer(config);
  }
}
