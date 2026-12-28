import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  handleToolCall,
  parseCliAction,
  parseConfig,
  startMcpServer,
  startupNotices,
  TOOLS,
  verifyUserKeyScopes,
} from "../src/index.js";
import type { McpServerConfig } from "../src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const baseConfig: McpServerConfig = {
  apiKey: "test_api_key",
  userKey: "test_user_key",
  baseUrl: "https://api.otpy.ir",
};

describe("otpy mcp server", () => {
  describe("parseConfig", () => {
    it("parses apiKey/userKey/baseUrl from cli args", () => {
      const config = parseConfig(
        ["--api-key", "otpy_cli_key", "--user-key", "otpy_uk_cli_key", "--base-url", "https://custom.example"],
        {},
      );
      expect(config).toEqual({
        apiKey: "otpy_cli_key",
        userKey: "otpy_uk_cli_key",
        baseUrl: "https://custom.example",
      });
    });

    it("parses apiKey/userKey from env vars, defaulting baseUrl", () => {
      const config = parseConfig([], { OTPY_API_KEY: "otpy_env_key", OTPY_USER_KEY: "otpy_uk_env_key" });
      expect(config).toEqual({
        apiKey: "otpy_env_key",
        userKey: "otpy_uk_env_key",
        baseUrl: "https://api.otpy.ir",
      });
    });

    it("has no writeEnabled field at all -- the old client-only flag is gone, not just unused", () => {
      const config = parseConfig(["--write"], { OTPY_MCP_WRITE: "true" });
      expect(config).not.toHaveProperty("writeEnabled");
      expect(Object.keys(config).sort()).toEqual(["apiKey", "baseUrl", "userKey"]);
    });

    it("silently ignores the legacy --write flag and OTPY_MCP_WRITE env var (no-op, not an error)", () => {
      const config = parseConfig(["--api-key", "k", "--write"], { OTPY_MCP_WRITE: "1" });
      expect(config.apiKey).toBe("k");
      // No exception, no hidden field -- parseConfig simply has nothing left that reads these.
    });
  });

  describe("TOOLS", () => {
    it("lists read and write tools", () => {
      expect(TOOLS.some((t) => t.name === "get_usage")).toBe(true);
      expect(TOOLS.some((t) => t.name === "get_balance")).toBe(true);
      expect(TOOLS.some((t) => t.name === "list_projects")).toBe(true);
      expect(TOOLS.some((t) => t.name === "list_otp_messages")).toBe(true);
      expect(TOOLS.some((t) => t.name === "list_transactions")).toBe(true);
      expect(TOOLS.some((t) => t.name === "send_test_otp")).toBe(true);
    });

    it("documents internal message status and verified_at without claiming carrier receipts", () => {
      const tool = TOOLS.find((t) => t.name === "list_otp_messages")!;
      expect(tool.description).toMatch(/internal/);
      expect(tool.description).toMatch(/carrier delivery receipts/);
      expect(tool.description).toMatch(/verified_at/);
      expect(tool.inputSchema.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100 });
    });

    it("no longer references the old Write Mode / dashboard-toggle mechanism in tool descriptions", () => {
      for (const tool of TOOLS) {
        expect(tool.description).not.toMatch(/Write Mode/i);
        expect(tool.description).not.toMatch(/OTPY_MCP_WRITE/);
      }
    });

    it("describes write-gated tools as requiring a real, server-verified user_key scope", () => {
      const writeTool = TOOLS.find((t) => t.name === "send_test_otp")!;
      expect(writeTool.description).toMatch(/user_key/);
      expect(writeTool.description).toMatch(/write/);
    });
  });

  describe("verifyUserKeyScopes (real, server-verified scope check)", () => {
    it("calls GET /v1/user-keys/self with the user_key as a bearer token", async () => {
      const mockFetch = vi.fn(async () =>
        jsonResponse({ user_key_id: "uk1", write: true, billing: false, root: false, enabled: true }),
      );

      const result = await verifyUserKeyScopes(baseConfig, mockFetch as unknown as typeof fetch);

      expect(result).toEqual({
        ok: true,
        scopes: { write: true, billing: false, root: false, enabled: true },
        projectAllowed: null,
      });
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/user-keys/self");
      expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer test_user_key" });
    });

    it("passes project_id as a query param and surfaces project_allowed when present", async () => {
      const mockFetch = vi.fn(async () =>
        jsonResponse({ user_key_id: "uk1", write: true, billing: true, root: true, enabled: true, project_allowed: false }),
      );

      const result = await verifyUserKeyScopes(baseConfig, mockFetch as unknown as typeof fetch, "proj_123");

      expect(result).toEqual({
        ok: true,
        scopes: { write: true, billing: true, root: true, enabled: true },
        projectAllowed: false,
      });
      const [url] = mockFetch.mock.calls[0]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/user-keys/self?project_id=proj_123");
    });

    it("treats a missing userKey as all-scopes-false rather than erroring (read tools still work)", async () => {
      const mockFetch = vi.fn();
      const result = await verifyUserKeyScopes({ ...baseConfig, userKey: "" }, mockFetch as unknown as typeof fetch);

      expect(result).toEqual({
        ok: true,
        scopes: { write: false, billing: false, root: false, enabled: false },
        projectAllowed: null,
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("fails closed (ok: false) when the API rejects the user_key with 401", async () => {
      const mockFetch = vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401));
      const result = await verifyUserKeyScopes(baseConfig, mockFetch as unknown as typeof fetch);
      expect(result.ok).toBe(false);
    });

    it("fails closed (ok: false) on a network error", async () => {
      const mockFetch = vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      });
      const result = await verifyUserKeyScopes(baseConfig, mockFetch as unknown as typeof fetch);
      expect(result.ok).toBe(false);
    });
  });

  describe("handleToolCall: real server-verified scope gating (not the old local flag)", () => {
    it("denies a write tool when the server reports write:false, even though the legacy env var claims otherwise", async () => {
      // The brief's exact scenario: an operator sets OTPY_MCP_WRITE=true locally, but the
      // real user_key on file has write:false. parseConfig no longer even has a field for
      // the legacy flag (see above), so there is nothing for it to influence here -- the
      // live scope response is the only thing that matters.
      parseConfig(["--write"], { OTPY_MCP_WRITE: "true" }); // legacy inputs: proven inert above
      const scopeFetch = vi.fn(async () =>
        jsonResponse({ user_key_id: "uk1", write: false, billing: false, root: false, enabled: true }),
      );

      const res = await handleToolCall("send_test_otp", { phone: "09123456789" }, baseConfig, scopeFetch as unknown as typeof fetch);

      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("write");
      expect(scopeFetch).toHaveBeenCalled();
    });

    it("permits a write tool when the server reports write:true, with no legacy flag involved at all", async () => {
      const fetchFn = vi
        .fn()
        // First call: scope verification.
        .mockImplementationOnce(async () =>
          jsonResponse({ user_key_id: "uk1", write: true, billing: false, root: false, enabled: true }),
        )
        // Second call: the actual send_test_otp request.
        .mockImplementationOnce(async () => jsonResponse({ request_id: "test_req_123", free: true }));

      const res = await handleToolCall(
        "send_test_otp",
        { phone: "09123456789" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      expect(res.content[0]?.text).toContain("test_req_123");
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it("denies a write tool outright when no userKey is configured at all", async () => {
      const scopeFetch = vi.fn();
      const res = await handleToolCall(
        "verify_test_otp",
        { phone: "09123456789", code: "123456" },
        { ...baseConfig, userKey: "" },
        scopeFetch as unknown as typeof fetch,
      );

      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("user_key");
    });

    it("denies a billing tool (get_balance) when the server reports billing:false", async () => {
      const scopeFetch = vi.fn(async () =>
        jsonResponse({ user_key_id: "uk1", write: true, billing: false, root: false, enabled: true }),
      );
      const res = await handleToolCall("get_balance", {}, baseConfig, scopeFetch as unknown as typeof fetch);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("billing");
    });

    it("permits a billing tool (get_balance) when the server reports billing:true", async () => {
      const fetchFn = vi
        .fn()
        .mockImplementationOnce(async () =>
          jsonResponse({ user_key_id: "uk1", write: false, billing: true, root: false, enabled: true }),
        )
        .mockImplementationOnce(async () => jsonResponse({ balance_toman: 5000 }));

      const res = await handleToolCall(
        "get_balance",
        { project_id: "proj_1" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      expect(res.content[0]?.text).toContain("balance_toman");
      const [url, init] = fetchFn.mock.calls[1]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/balance?project_id=proj_1");
      expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer test_user_key" });
    });

    it("rejects get_balance without project_id after the scope gate passes", async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse({ user_key_id: "uk1", write: false, billing: true, root: false, enabled: true }),
      );
      const res = await handleToolCall("get_balance", {}, baseConfig, fetchFn as unknown as typeof fetch);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("project_id is required");
    });

    it("wires list_api_keys to GET /v1/mcp-scope/projects/:projectId/api-keys", async () => {
      const fetchFn = vi
        .fn()
        .mockImplementationOnce(async () =>
          jsonResponse({ user_key_id: "uk1", write: false, billing: true, root: false, enabled: true }),
        )
        .mockImplementationOnce(async () => jsonResponse({ api_keys: [{ id: "ak_1", name: "default" }] }));

      const res = await handleToolCall(
        "list_api_keys",
        { project_id: "proj_1" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      const [url] = fetchFn.mock.calls[1]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/projects/proj_1/api-keys");
      expect(res.content[0]?.text).toContain("ak_1");
    });

    it("denies write tools requiring project access when project_allowed is false for the given project_id", async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse({
          user_key_id: "uk1",
          write: true,
          billing: true,
          root: true,
          enabled: true,
          project_allowed: false,
        }),
      );

      const res = await handleToolCall(
        "create_api_key",
        { project_id: "proj_not_granted", name: "x" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("not granted access");
    });

    it("wires create_api_key to POST /v1/mcp-scope/projects/:projectId/api-keys when the gate passes", async () => {
      const fetchFn = vi
        .fn()
        .mockImplementationOnce(async () =>
          jsonResponse({
            user_key_id: "uk1",
            write: true,
            billing: false,
            root: false,
            enabled: true,
            project_allowed: true,
          }),
        )
        .mockImplementationOnce(async () =>
          jsonResponse({ api_key_id: "ak_new", api_key: "otpy_secret_once", key_prefix: "otpy_secr", version: 0 }),
        );

      const res = await handleToolCall(
        "create_api_key",
        { project_id: "proj_granted", name: "x", limit_daily_otp: 100 },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      const [url, init] = fetchFn.mock.calls[1]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/projects/proj_granted/api-keys");
      expect((init as RequestInit).method).toBe("POST");
      expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer test_user_key" });
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: "x", limit_daily_otp: 100 });
      expect(res.content[0]?.text).toContain("ak_new");
    });

    it("executes read tools (get_usage) regardless of scopes, without calling scope verification", async () => {
      const mockFetch = vi.fn(async () =>
        jsonResponse({
          free_used_today: 1,
          free_quota_today: 10,
          paid_today: 0,
          daily_limit: 100,
        }),
      );

      const res = await handleToolCall("get_usage", {}, baseConfig, mockFetch as unknown as typeof fetch);
      expect(res.isError).toBeFalsy();
      expect(res.content[0]?.text).toContain("free_used_today");
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.otpy.ir/v1/usage",
        expect.objectContaining({ headers: { authorization: "Bearer test_api_key" } }),
      );
    });

    it("passes an optional usage date range to the API", async () => {
      const mockFetch = vi.fn(async () => jsonResponse({ free_used_today: 2 }));

      const res = await handleToolCall(
        "get_usage",
        { from: "2026-09-01", to: "2026-09-07" },
        baseConfig,
        mockFetch as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        "https://api.otpy.ir/v1/usage?from=2026-09-01&to=2026-09-07",
      );
    });

    it("marks API authorization failures as MCP tool errors", async () => {
      const usage = await handleToolCall(
        "get_usage",
        {},
        baseConfig,
        vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)) as unknown as typeof fetch,
      );
      expect(usage.isError).toBe(true);

      const projectsFetch = vi
        .fn()
        .mockImplementationOnce(async () => jsonResponse({ write: false, billing: false, enabled: true }))
        .mockImplementationOnce(async () => jsonResponse({ error: "forbidden" }, 403));
      const projects = await handleToolCall("list_projects", {}, baseConfig, projectsFetch as unknown as typeof fetch);
      expect(projects.isError).toBe(true);
    });

    it("lists projects through the user-key read surface", async () => {
      const fetchFn = vi
        .fn()
        .mockImplementationOnce(async () => jsonResponse({ write: false, billing: false, enabled: true }))
        .mockImplementationOnce(async () => jsonResponse({ projects: [{ id: "p1", name: "Demo" }] }));

      const res = await handleToolCall("list_projects", {}, baseConfig, fetchFn as unknown as typeof fetch);

      expect(res.isError).toBeFalsy();
      expect(String(fetchFn.mock.calls[1]?.[0])).toBe("https://api.otpy.ir/v1/mcp-scope/projects");
      expect((fetchFn.mock.calls[1]?.[1] as RequestInit).headers).toMatchObject({
        authorization: "Bearer test_user_key",
      });
      expect(res.content[0]?.text).toContain("Demo");
    });

    it("lists OTP messages with a bounded limit and project grant check", async () => {
      const fetchFn = vi
        .fn()
        .mockImplementationOnce(async () =>
          jsonResponse({ write: false, billing: false, enabled: true, project_allowed: true }),
        )
        .mockImplementationOnce(async () =>
          jsonResponse({ messages: [{ status: "sent", verified_at: null }] }),
        );

      const res = await handleToolCall(
        "list_otp_messages",
        { project_id: "project-1", limit: 25 },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      expect(String(fetchFn.mock.calls[1]?.[0])).toBe(
        "https://api.otpy.ir/v1/mcp-scope/projects/project-1/otp-messages?limit=25",
      );
      expect(res.content[0]?.text).toContain("verified_at");
    });

    it("lists ledger transactions only after billing scope verification", async () => {
      const fetchFn = vi
        .fn()
        .mockImplementationOnce(async () =>
          jsonResponse({ write: false, billing: true, enabled: true, project_allowed: true }),
        )
        .mockImplementationOnce(async () =>
          jsonResponse({ transactions: [{ amount_toman: 220, direction: -1 }] }),
        );

      const res = await handleToolCall(
        "list_transactions",
        { project_id: "project-1" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      expect(String(fetchFn.mock.calls[1]?.[0])).toBe(
        "https://api.otpy.ir/v1/mcp-scope/projects/project-1/ledger?limit=50",
      );
      expect((fetchFn.mock.calls[1]?.[1] as RequestInit).headers).toMatchObject({
        authorization: "Bearer test_user_key",
      });
    });

    it("never embeds the raw API key in integration snippets", async () => {
      const rawKey = "otpy_super_secret_should_not_appear";
      for (const language of ["nodejs", "python", "go", "php", "curl", "csharp"]) {
        const res = await handleToolCall(
          "get_integration_snippet",
          { language },
          { ...baseConfig, apiKey: rawKey },
          vi.fn() as unknown as typeof fetch,
        );
        expect(res.content[0]?.text).not.toContain(rawKey);
        expect(res.content[0]?.text).toContain("OTPY_API_KEY");
      }
    });

    it("returns a framework-neutral PHP snippet (no Laravel assumption)", async () => {
      const res = await handleToolCall(
        "get_integration_snippet",
        { language: "php" },
        baseConfig,
        vi.fn() as unknown as typeof fetch,
      );
      const text = res.content[0]?.text ?? "";
      // The PHP snippet must run in any PHP stack: plain cURL, no framework facades.
      expect(text).toContain("curl_init");
      expect(text).not.toContain("Illuminate");
      expect(text).not.toContain("Laravel");
      expect(text).toContain("OTPY_API_KEY");
    });
  });

  describe("handleToolCall: API error flags and input validation (#43)", () => {
    const allScopes = { write: true, billing: true, root: true, enabled: true, project_allowed: true };

    function gatedFetch(apiResponse: () => Response) {
      return vi
        .fn()
        .mockImplementationOnce(async () => jsonResponse(allScopes))
        .mockImplementation(async () => apiResponse());
    }

    const toolCases: [string, Record<string, unknown>][] = [
      ["get_balance", { project_id: "proj_1" }],
      ["list_api_keys", { project_id: "proj_1" }],
      ["create_api_key", { project_id: "proj_1", name: "x" }],
      ["send_test_otp", { phone: "09123456789" }],
      ["verify_test_otp", { phone: "09123456789", code: "123456" }],
    ];

    for (const [tool, args] of toolCases) {
      it(`${tool} flags a 500 response as an MCP tool error`, async () => {
        const fetchFn = gatedFetch(() => jsonResponse({ error: "internal" }, 500));
        const res = await handleToolCall(tool, args, baseConfig, fetchFn as unknown as typeof fetch);
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain("internal");
        expect(fetchFn).toHaveBeenCalledTimes(2);
      });
    }

    it("turns a non-JSON 502 body into an error with the raw text, never a SyntaxError", async () => {
      const fetchFn = gatedFetch(
        () => new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }),
      );
      const res = await handleToolCall("get_balance", { project_id: "proj_1" }, baseConfig, fetchFn as unknown as typeof fetch);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("502 Bad Gateway");
      expect(res.content[0]?.text).not.toContain("SyntaxError");
    });

    it("reports HTTP <status> when an error body is empty", async () => {
      const fetchFn = vi.fn(async () => new Response("", { status: 503 }));
      const res = await handleToolCall("get_usage", {}, baseConfig, fetchFn as unknown as typeof fetch);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("HTTP 503");
      expect(res.content[0]?.text).not.toContain("SyntaxError");
    });

    for (const tool of ["list_api_keys", "create_api_key"]) {
      it(`${tool} URL-encodes project_id in the request path`, async () => {
        const fetchFn = gatedFetch(() => jsonResponse({ ok: true }));
        await handleToolCall(
          tool,
          { project_id: "a/../b?x=1#y", name: "k" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(String(fetchFn.mock.calls[1]?.[0])).toBe(
          "https://api.otpy.ir/v1/mcp-scope/projects/a%2F..%2Fb%3Fx%3D1%23y/api-keys",
        );
      });
    }

    for (const [tool, args] of [
      ["get_usage", { from: "2026-01-01" }],
      ["list_otp_messages", { project_id: "proj_1" }],
      ["get_balance", { project_id: "proj_1" }],
    ] as const) {
      it(`${tool} returns an isError result (not a throw) for a scheme-less base URL`, async () => {
        const fetchFn = gatedFetch(() => jsonResponse({ ok: true }));
        const res = await handleToolCall(
          tool,
          { ...args },
          { ...baseConfig, baseUrl: "api.otpy.ir" },
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        // Gated tools hit the scope check first; either way it is a result, not a throw.
        expect(res.content[0]?.text).toMatch(/base URL|Invalid URL/);
      });
    }

    function otpCalls(fetchFn: ReturnType<typeof vi.fn>) {
      return fetchFn.mock.calls.filter(([url]) => String(url).includes("/v1/otp/"));
    }

    for (const phone of ["9123456789", "0912345678", "+989123456789", "0912345678a"]) {
      it(`verify_test_otp rejects bad phone ${JSON.stringify(phone)} without calling the API`, async () => {
        const fetchFn = gatedFetch(() => jsonResponse({ verified: true }));
        const res = await handleToolCall(
          "verify_test_otp",
          { phone, code: "123456" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain("phone");
        expect(otpCalls(fetchFn)).toHaveLength(0);
      });
    }

    for (const code of ["", "12345", "1234567", "12345a", "۱۲۳۴۵۶"]) {
      it(`verify_test_otp rejects bad code ${JSON.stringify(code)} without calling the API`, async () => {
        const fetchFn = gatedFetch(() => jsonResponse({ verified: true }));
        const res = await handleToolCall(
          "verify_test_otp",
          { phone: "09123456789", code },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain("code");
        expect(otpCalls(fetchFn)).toHaveLength(0);
      });
    }

    it("verify_test_otp trims the code before sending it", async () => {
      const fetchFn = gatedFetch(() => jsonResponse({ verified: true }));
      const res = await handleToolCall(
        "verify_test_otp",
        { phone: "09123456789", code: " 123456 " },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );
      expect(res.isError).toBeFalsy();
      const [, init] = otpCalls(fetchFn)[0]!;
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({ phone: "09123456789", code: "123456" });
    });

    for (const [tool, args] of [
      ["send_test_otp", { phone: "09123456789" }],
      ["verify_test_otp", { phone: "09123456789", code: "123456" }],
    ] as const) {
      it(`${tool} refuses to call the API when OTPY_API_KEY is empty`, async () => {
        const fetchFn = gatedFetch(() => jsonResponse({ ok: true }));
        const res = await handleToolCall(tool, { ...args }, { ...baseConfig, apiKey: "" }, fetchFn as unknown as typeof fetch);
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain("OTPY_API_KEY");
        expect(otpCalls(fetchFn)).toHaveLength(0);
      });
    }
  });

  describe("referral tools", () => {
    function scopedFetch(
      scopes: { write?: boolean; billing?: boolean; enabled?: boolean } = {},
      action: (url: string, init: RequestInit) => Response | Promise<Response> = () => {
        throw new Error("unexpected referral action request");
      },
    ) {
      return vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("/v1/user-keys/self")) {
          const write = scopes.write ?? true;
          const billing = scopes.billing ?? true;
          return jsonResponse({
            user_key_id: "uk1",
            write,
            billing,
            root: write && billing,
            enabled: scopes.enabled ?? true,
          });
        }
        return action(String(url), init ?? {});
      });
    }

    function referralActionCalls(fetchFn: ReturnType<typeof vi.fn>) {
      return fetchFn.mock.calls.filter(([url]) => String(url).includes("/v1/mcp-scope/referral"));
    }

    it("documents scope requirements, restricted-key refusal, warnings, fees and dashboard-only شبا setup", () => {
      const byName = new Map(TOOLS.map((t) => [t.name, t]));
      const overview = byName.get("referral_overview")!;
      const earnings = byName.get("referral_earnings")!;
      const setCode = byName.get("referral_set_code")!;
      const cashout = byName.get("referral_cashout")!;
      const transfer = byName.get("referral_transfer")!;

      expect(overview.description).toMatch(/billing/);
      expect(overview.description).toMatch(/limited to specific projects are refused/i);
      expect(earnings.description).toMatch(/billing/);
      expect(earnings.description).toMatch(/limited to specific projects are refused/i);
      expect(earnings.description).toMatch(/CSV/);
      expect(setCode.description).toMatch(/write/);
      expect(setCode.description).toMatch(/billing/);
      expect(setCode.description).toMatch(/only ONCE/i);
      expect(setCode.description).toMatch(/forever/i);
      expect(setCode.description).toMatch(/cannot be undone/i);
      expect(setCode.description).toMatch(/old code/i);
      expect(setCode.description).toMatch(/links.*stop working/i);
      expect(cashout.description).toMatch(/write/);
      expect(cashout.description).toMatch(/billing/);
      expect(cashout.description).toMatch(/fee applies/i);
      expect(cashout.description).toMatch(/referral_overview/);
      expect(cashout.description).toMatch(/dashboard/);
      expect(cashout.description).toMatch(/کسب درآمد/);
      expect(cashout.description).toMatch(/confirm: true/);
      expect(transfer.description).toMatch(/write/);
      expect(transfer.description).toMatch(/billing/);
      expect(transfer.description).toMatch(/fee applies/i);
      expect(transfer.description).toMatch(/referral_overview/);
      expect(transfer.description).toMatch(/confirm: true/);
      expect(transfer.description).not.toMatch(/\d+\s*%/);
      expect(cashout.description).not.toMatch(/\d+\s*%/);
    });

    it("referral_overview calls GET /v1/mcp-scope/referral and passes overview values through unchanged", async () => {
      const body = {
        referral_code: "REF12345",
        can_change_code: false,
        referral_percent: 12.5,
        referral_fee_percent: 7.5,
        referral_cashout_min_toman: 5000000,
        balance_toman: -25000,
        total_earned_toman: 30000,
        referee_count: 2,
        cashouts: [
          {
            id: "cash-1",
            gross_toman: 1000,
            fee_toman: 75,
            net_toman: 925,
            fee_percent: 7.5,
            status: "paid",
            bank_reference: "TRK-1",
            reject_reason: null,
            created_at: "2026-12-21T10:00:00.000Z",
            resolved_at: "2026-12-22T10:00:00.000Z",
          },
        ],
      };
      const fetchFn = scopedFetch({}, () => jsonResponse(body));

      const res = await handleToolCall("referral_overview", {}, baseConfig, fetchFn as unknown as typeof fetch);

      expect(res.isError).toBeFalsy();
      expect(JSON.parse(res.content[0]?.text ?? "")).toEqual(body);
      const [url, init] = referralActionCalls(fetchFn)[0]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/referral");
      expect((init as RequestInit).method).toBe("GET");
      expect((init as RequestInit).headers).toEqual({ authorization: "Bearer test_user_key" });
      expect((init as RequestInit).body).toBeUndefined();
      expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    });

    it("referral_earnings sends the API query parameters and passes signed amounts through in JSON", async () => {
      const fetchFn = scopedFetch({}, () =>
        jsonResponse({
          items: [
            {
              id: 11,
              created_at: "2026-12-21T09:00:00.000Z",
              source: "clawback",
              direction: -1,
              amount_toman: -100,
              base_toman: 1000,
              percent: 10,
              referee_id: "66666666-6666-4666-8666-666666666666",
              balance_after_toman: -50,
            },
          ],
          next_cursor: null,
        }),
      );

      const res = await handleToolCall(
        "referral_earnings",
        {
          from: "2026-12-01",
          to: "2026-12-21",
          referee_id: "66666666-6666-4666-8666-666666666666",
          cursor: "cursor-1",
          limit: 25,
          format: "json",
        },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      const text = res.content[0]?.text ?? "";
      expect(text).toContain('"amount_toman": -100');
      expect(text).toContain('"balance_after_toman": -50');
      expect(text).toContain('"next_cursor": null');
      const [url, init] = referralActionCalls(fetchFn)[0]!;
      expect(String(url)).toBe(
        "https://api.otpy.ir/v1/mcp-scope/referral/earnings?from=2026-12-01&to=2026-12-21&referee_id=66666666-6666-4666-8666-666666666666&cursor=cursor-1&limit=25",
      );
      expect((init as RequestInit).method).toBe("GET");
      expect((init as RequestInit).headers).toEqual({ authorization: "Bearer test_user_key" });
      expect((init as RequestInit).body).toBeUndefined();
    });

    it("referral_earnings defaults to JSON without a format query and reports the next cursor", async () => {
      const fetchFn = scopedFetch({}, () =>
        jsonResponse({ items: [{ id: 1, amount_toman: 10 }], next_cursor: "next-page-1" }),
      );

      const res = await handleToolCall("referral_earnings", {}, baseConfig, fetchFn as unknown as typeof fetch);
      expect(res.isError).toBeFalsy();
      expect(String(referralActionCalls(fetchFn)[0]?.[0])).toBe(
        "https://api.otpy.ir/v1/mcp-scope/referral/earnings",
      );
      const parsed = JSON.parse(res.content[0]?.text ?? "") as {
        next_cursor: string;
        notice: string;
      };
      expect(parsed.next_cursor).toBe("next-page-1");
      expect(parsed.notice).toContain("More pages are available");
      expect(parsed.notice).toContain("next-page-1");
    });

    it("referral_earnings passes the API CSV through unchanged and appends the paging notice", async () => {
      const csvBody = [
        "id,created_at,source,direction,amount_toman,base_toman,percent,referee_id,balance_after_toman",
        '1,2026-12-21T10:00:00.000Z,commission.topup,1,-500,1000,10,"a,b",-50',
        "2,2026-12-21T09:00:00.000Z,clawback,-1,-100,2000,10,plain,-50",
      ].join("\n") + "\n";
      const fetchFn = scopedFetch({}, () =>
        new Response(csvBody, {
          status: 200,
          headers: { "content-type": "text/csv; charset=utf-8", "x-next-cursor": "next-csv-2" },
        }),
      );

      const res = await handleToolCall(
        "referral_earnings",
        { format: "csv", limit: 10, from: "2026-12-01", to: "2026-12-21" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      const text = res.content[0]?.text ?? "";
      expect(text.slice(0, csvBody.length)).toBe(csvBody);
      expect(text).not.toContain("'");
      expect(text).toContain("More pages are available");
      expect(text).toContain("next-csv-2");
      expect(text).toContain('cursor="next-csv-2"');

      const [url, init] = referralActionCalls(fetchFn)[0]!;
      const parsedUrl = new URL(String(url));
      expect(parsedUrl.pathname).toBe("/v1/mcp-scope/referral/earnings");
      expect(parsedUrl.searchParams.get("format")).toBe("csv");
      expect(parsedUrl.searchParams.get("limit")).toBe("10");
      expect(parsedUrl.searchParams.get("from")).toBe("2026-12-01");
      expect(parsedUrl.searchParams.get("to")).toBe("2026-12-21");
      expect((init as RequestInit).method).toBe("GET");
      expect((init as RequestInit).headers).toEqual({ authorization: "Bearer test_user_key" });
      expect((init as RequestInit).body).toBeUndefined();
      expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    });

    it("referral_earnings rejects bad local format/limit before calling the API", async () => {
      for (const args of [{ format: "xlsx" }, { limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { limit: "10" }]) {
        const fetchFn = vi.fn();
        const res = await handleToolCall(
          "referral_earnings",
          args as Record<string, unknown>,
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(fetchFn).not.toHaveBeenCalled();
      }
    });

    it("referral_earnings maps documented API error codes with short messages keeping the original code", async () => {
      const cases: Array<[number, string, RegExp]> = [
        [400, "bad_date_range", /Invalid date range/],
        [400, "bad_referee_id", /referee_id must be a valid UUID/],
        [400, "bad_limit", /limit must be an integer/],
        [400, "bad_cursor", /Invalid cursor/],
        [400, "bad_format", /format must be json or csv/],
      ];
      for (const [status, code, message] of cases) {
        const fetchFn = scopedFetch({}, () => jsonResponse({ error: code }, status));
        const res = await handleToolCall(
          "referral_earnings",
          { format: "json" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toMatch(message);
        expect(res.content[0]?.text).toContain(code);
        expect(referralActionCalls(fetchFn)).toHaveLength(1);
      }
    });

    it("referral_set_code calls PUT /v1/mcp-scope/referral/code with the code body after confirmation", async () => {
      const fetchFn = scopedFetch({}, () => jsonResponse({ ok: true }));

      const res = await handleToolCall(
        "referral_set_code",
        { code: "NEWCODE1", confirm: true },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      expect(res.content[0]?.text).toContain('"ok": true');
      const [url, init] = referralActionCalls(fetchFn)[0]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/referral/code");
      expect((init as RequestInit).method).toBe("PUT");
      expect((init as RequestInit).headers).toMatchObject({
        authorization: "Bearer test_user_key",
        "content-type": "application/json",
      });
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({ code: "NEWCODE1" });
    });

    it("referral_set_code without confirm: true makes no API call and warns once/forever", async () => {
      for (const confirm of [undefined, false, "true"]) {
        const fetchFn = vi.fn();
        const res = await handleToolCall(
          "referral_set_code",
          { code: "NEWCODE1", confirm },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(fetchFn).not.toHaveBeenCalled();
        const text = res.content[0]?.text ?? "";
        expect(text).toMatch(/confirm: true/i);
        expect(text).toMatch(/only ONCE/i);
        expect(text).toMatch(/forever/i);
        expect(text).toMatch(/cannot be undone/i);
        expect(text).toMatch(/old code/i);
        expect(text).toMatch(/links.*stop working/i);
      }
    });

    it("referral_set_code maps documented API error codes", async () => {
      const cases: Array<[number, string, RegExp]> = [
        [400, "bad_code_input", /at most 64/],
        [400, "invalid", /Invalid referral code/],
        [409, "taken", /already in use/],
        [409, "already_changed", /already been changed once/],
      ];
      for (const [status, code, message] of cases) {
        const fetchFn = scopedFetch({}, () => jsonResponse({ error: code }, status));
        const res = await handleToolCall(
          "referral_set_code",
          { code: "NEWCODE1", confirm: true },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toMatch(message);
        expect(res.content[0]?.text).toContain(code);
      }
    });

    it("referral_cashout calls POST /v1/mcp-scope/referral/cashouts with amount and a generated UUID key", async () => {
      const cashoutBody = {
        id: "cash-1",
        status: "pending",
        gross_toman: 5000000,
        fee_toman: 375000,
        net_toman: 4625000,
        fee_percent: 7.5,
        balance_toman: 1000000,
        created_at: "2026-12-21T10:00:00.000Z",
      };
      const fetchFn = scopedFetch({}, () => jsonResponse(cashoutBody));

      const res = await handleToolCall(
        "referral_cashout",
        { amount_toman: 5000000, confirm: true },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      const [url, init] = referralActionCalls(fetchFn)[0]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/referral/cashouts");
      expect((init as RequestInit).method).toBe("POST");
      expect((init as RequestInit).headers).toMatchObject({
        authorization: "Bearer test_user_key",
        "content-type": "application/json",
      });
      const sent = JSON.parse(String((init as RequestInit).body)) as {
        amount_toman: number;
        idempotency_key: string;
      };
      expect(sent.amount_toman).toBe(5000000);
      expect(sent.idempotency_key).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      const returned = JSON.parse(res.content[0]?.text ?? "") as Record<string, unknown>;
      expect(returned).toMatchObject(cashoutBody);
      expect(returned.idempotency_key).toBe(sent.idempotency_key);
    });

    it("referral_cashout reuses a provided idempotency key on retry and never retries automatically", async () => {
      const firstFetch = scopedFetch({}, () => jsonResponse({ id: "cash-1", status: "pending" }));
      const first = await handleToolCall(
        "referral_cashout",
        { amount_toman: 1000, confirm: true, idempotency_key: "retry-key-1" },
        baseConfig,
        firstFetch as unknown as typeof fetch,
      );
      expect(first.isError).toBeFalsy();
      const firstBody = JSON.parse(
        String((referralActionCalls(firstFetch)[0]?.[1] as RequestInit).body),
      ) as { idempotency_key: string };
      expect(firstBody.idempotency_key).toBe("retry-key-1");
      expect(first.content[0]?.text).toContain('"idempotency_key": "retry-key-1"');

      const errorFetch = scopedFetch({}, () => jsonResponse({ error: "insufficient" }, 402));
      const failed = await handleToolCall(
        "referral_cashout",
        { amount_toman: 1000, confirm: true, idempotency_key: "retry-key-1" },
        baseConfig,
        errorFetch as unknown as typeof fetch,
      );
      expect(failed.isError).toBe(true);
      expect(referralActionCalls(errorFetch)).toHaveLength(1);
      expect(errorFetch.mock.calls).toHaveLength(2);
      expect(failed.content[0]?.text).toContain("retry-key-1");
      expect(failed.content[0]?.text).toContain("No money was moved.");
      expect(failed.content[0]?.text).not.toContain("first request may have gone through");

      const retryFetch = scopedFetch({}, () => jsonResponse({ id: "cash-1", status: "pending", replayed: true }));
      const retried = await handleToolCall(
        "referral_cashout",
        { amount_toman: 1000, confirm: true, idempotency_key: "retry-key-1" },
        baseConfig,
        retryFetch as unknown as typeof fetch,
      );
      expect(retried.isError).toBeFalsy();
      expect(
        JSON.parse(String((referralActionCalls(retryFetch)[0]?.[1] as RequestInit).body)),
      ).toMatchObject({ idempotency_key: "retry-key-1", amount_toman: 1000 });
    });

    it("referral_cashout and transfer reject confirm:false/missing with a no-call warning mentioning money movement and fee", async () => {
      for (const tool of ["referral_cashout", "referral_transfer"] as const) {
        for (const confirm of [undefined, false]) {
          const fetchFn = vi.fn();
          const res = await handleToolCall(
            tool,
            { amount_toman: 100000, confirm },
            baseConfig,
            fetchFn as unknown as typeof fetch,
          );
          expect(res.isError).toBe(true);
          expect(fetchFn).not.toHaveBeenCalled();
          const text = res.content[0]?.text ?? "";
          expect(text).toMatch(/confirm: true/i);
          expect(text).toMatch(/fee applies/i);
          expect(text).toMatch(/referral_overview/);
          expect(text).not.toMatch(/\d+\s*%/);
          if (tool === "referral_cashout") {
            expect(text).toMatch(/شبا/);
            expect(text).toMatch(/dashboard/);
            expect(text).toMatch(/کسب درآمد/);
          } else {
            expect(text).toMatch(/main wallet/);
          }
        }
      }
    });

    it("referral_cashout and transfer validate amount_toman and idempotency_key without calling the API", async () => {
      for (const tool of ["referral_cashout", "referral_transfer"] as const) {
        for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "100"]) {
          const fetchFn = vi.fn();
          const res = await handleToolCall(
            tool,
            { amount_toman: amount, confirm: true },
            baseConfig,
            fetchFn as unknown as typeof fetch,
          );
          expect(res.isError).toBe(true);
          expect(fetchFn).not.toHaveBeenCalled();
          expect(res.content[0]?.text).toMatch(/amount_toman/);
        }
        for (const key of ["", "   ", "k".repeat(101), 123]) {
          const fetchFn = vi.fn();
          const res = await handleToolCall(
            tool,
            { amount_toman: 1000, confirm: true, idempotency_key: key },
            baseConfig,
            fetchFn as unknown as typeof fetch,
          );
          expect(res.isError).toBe(true);
          expect(fetchFn).not.toHaveBeenCalled();
          expect(res.content[0]?.text).toMatch(/idempotency_key/);
        }
      }
    });

    it("referral_cashout maps every documented API error code with outcome-matched retry guidance", async () => {
      const cases: Array<[number, string, RegExp]> = [
        [400, "bad_cashout_input", /Invalid cash-out input/],
        [400, "invalid", /Invalid request/],
        [403, "kyc_required", /Identity verification/],
        [409, "iban_required", /کسب درآمد/],
        [400, "below_minimum", /minimum cash-out amount/],
        [402, "insufficient", /Insufficient referral balance/],
        [409, "pending_exists", /already pending/],
        [409, "conflict", /already used with different parameters/],
        [403, "forbidden", /limited to specific projects/],
        [401, "unauthorized", /user_key was rejected/],
        [503, "service_unavailable", /temporarily unavailable/],
        [500, "overflow", /safely represent/],
      ];
      for (const [status, code, message] of cases) {
        const fetchFn = scopedFetch({}, () =>
          jsonResponse(
            code === "iban_required"
              ? { error: code, setup_url: "https://dash.otpy.ir/referral" }
              : { error: code },
            status,
          ),
        );
        const res = await handleToolCall(
          "referral_cashout",
          { amount_toman: 5000000, confirm: true, idempotency_key: "err-key-1" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        const text = res.content[0]?.text ?? "";
        expect(text).toMatch(message);
        expect(text).toContain(code);
        expect(text).toContain("err-key-1");
        if (code === "conflict") {
          expect(text).toContain("Use a new idempotency_key for a different request");
          expect(text).toContain("referral_overview");
          expect(text).not.toContain("first request may have gone through");
          expect(text).not.toContain("No money was moved.");
        } else if (status >= 500 && status <= 599) {
          expect(text).toContain(
            "The first request may have gone through. Retry with the same idempotency_key.",
          );
          expect(text).not.toContain("No money was moved.");
        } else {
          expect(text).toContain("No money was moved.");
          expect(text).not.toContain("first request may have gone through");
        }
        expect(referralActionCalls(fetchFn)).toHaveLength(1);
        expect(fetchFn.mock.calls).toHaveLength(2);
      }
    });

    it("failed local scope check on a write returns the key and says no money was moved", async () => {
      const fetchFn = scopedFetch({ write: true, billing: false });
      const res = await handleToolCall(
        "referral_cashout",
        { amount_toman: 1000, confirm: true, idempotency_key: "scope-key-1" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );
      expect(res.isError).toBe(true);
      const text = res.content[0]?.text ?? "";
      expect(text).toContain("billing");
      expect(text).toContain("scope-key-1");
      expect(text).toContain("No money was moved.");
      expect(text).not.toContain("first request may have gone through");
      expect(referralActionCalls(fetchFn)).toHaveLength(0);
      expect(fetchFn.mock.calls).toHaveLength(1);
    });

    it("referral requests pass AbortSignal.timeout and write timeouts return the key with may-have-gone-through advice", async () => {
      for (const tool of ["referral_cashout", "referral_transfer"] as const) {
        let actionSignal: AbortSignal | undefined;
        const fetchFn = scopedFetch({}, (_url, init) => {
          actionSignal = init.signal ?? undefined;
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        });
        const res = await handleToolCall(
          tool,
          { amount_toman: 1000, confirm: true, idempotency_key: "timeout-key-1" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(actionSignal).toBeInstanceOf(AbortSignal);
        const text = res.content[0]?.text ?? "";
        expect(text).toMatch(/Network error or timeout/);
        expect(text).toContain("timeout-key-1");
        expect(text).toContain(
          "The first request may have gone through. Retry with the same idempotency_key.",
        );
        expect(text).not.toContain("No money was moved.");
        expect(referralActionCalls(fetchFn)).toHaveLength(1);
        expect(fetchFn.mock.calls).toHaveLength(2);
      }
    });

    it("aborted referral write without a supplied key returns the generated key and may-have-gone-through advice", async () => {
      let sentKey: string | undefined;
      const fetchFn = scopedFetch({}, (_url, init) => {
        sentKey = (JSON.parse(String(init.body)) as { idempotency_key: string }).idempotency_key;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      });
      const res = await handleToolCall(
        "referral_cashout",
        { amount_toman: 1000, confirm: true },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );
      expect(res.isError).toBe(true);
      expect(sentKey).toMatch(/^[0-9a-f-]{36}$/);
      const text = res.content[0]?.text ?? "";
      expect(text).toContain(`idempotency_key: ${sentKey}`);
      expect(text).toContain(
        "The first request may have gone through. Retry with the same idempotency_key.",
      );
      expect(text).not.toContain("No money was moved.");
    });

    it("body-read aborts on cash-out/transfer also return the key with may-have-gone-through advice", async () => {
      for (const tool of ["referral_cashout", "referral_transfer"] as const) {
        let actionSignal: AbortSignal | undefined;
        const fetchFn = scopedFetch({}, (_url, init) => {
          actionSignal = init.signal ?? undefined;
          return {
            text: async () => {
              throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
            },
          } as unknown as Response;
        });
        const res = await handleToolCall(
          tool,
          { amount_toman: 1000, confirm: true, idempotency_key: "body-abort-key" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(actionSignal).toBeInstanceOf(AbortSignal);
        const text = res.content[0]?.text ?? "";
        expect(text).toMatch(/Network error or timeout/);
        expect(text).toContain("body-abort-key");
        expect(text).toContain(
          "The first request may have gone through. Retry with the same idempotency_key.",
        );
        expect(text).not.toContain("No money was moved.");
      }
    });

    it("unreadable 2xx bodies on cash-out/transfer return the key with may-have-gone-through advice", async () => {
      for (const tool of ["referral_cashout", "referral_transfer"] as const) {
        const fetchFn = scopedFetch({}, () => new Response("not-json", { status: 200 }));
        const res = await handleToolCall(
          tool,
          { amount_toman: 1000, confirm: true, idempotency_key: "unreadable-key" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        const text = res.content[0]?.text ?? "";
        expect(text).toContain("unreadable response body");
        expect(text).toContain("unreadable-key");
        expect(text).toContain(
          "The first request may have gone through. Retry with the same idempotency_key.",
        );
        expect(text).not.toContain("No money was moved.");
      }
    });

    it("referral_transfer calls POST /v1/mcp-scope/referral/transfers with amount and idempotency key", async () => {
      const transferBody = {
        gross_toman: 100000,
        fee_toman: 7500,
        net_toman: 92500,
        referral_balance_toman: 900000,
        wallet_balance_toman: 92500,
      };
      const fetchFn = scopedFetch({}, () => jsonResponse(transferBody));

      const res = await handleToolCall(
        "referral_transfer",
        { amount_toman: 100000, confirm: true, idempotency_key: "tr-key-1" },
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );

      expect(res.isError).toBeFalsy();
      const [url, init] = referralActionCalls(fetchFn)[0]!;
      expect(String(url)).toBe("https://api.otpy.ir/v1/mcp-scope/referral/transfers");
      expect((init as RequestInit).method).toBe("POST");
      expect((init as RequestInit).headers).toMatchObject({
        authorization: "Bearer test_user_key",
        "content-type": "application/json",
      });
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({
        amount_toman: 100000,
        idempotency_key: "tr-key-1",
      });
      const returned = JSON.parse(res.content[0]?.text ?? "") as Record<string, unknown>;
      expect(returned).toMatchObject(transferBody);
      expect(returned.idempotency_key).toBe("tr-key-1");
    });

    it("referral_transfer maps documented API error codes", async () => {
      const cases: Array<[number, string, RegExp]> = [
        [400, "bad_transfer_input", /Invalid transfer input/],
        [400, "invalid", /Invalid request/],
        [402, "insufficient", /Insufficient referral balance/],
        [409, "conflict", /already used with different parameters/],
        [403, "forbidden", /limited to specific projects/],
        [401, "unauthorized", /user_key was rejected/],
        [503, "service_unavailable", /temporarily unavailable/],
        [500, "overflow", /safely represent/],
      ];
      for (const [status, code, message] of cases) {
        const fetchFn = scopedFetch({}, () => jsonResponse({ error: code }, status));
        const res = await handleToolCall(
          "referral_transfer",
          { amount_toman: 100000, confirm: true, idempotency_key: "tr-err" },
          baseConfig,
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        const text = res.content[0]?.text ?? "";
        expect(text).toMatch(message);
        expect(text).toContain(code);
        expect(text).toContain("tr-err");
        if (code === "conflict") {
          expect(text).toContain("Use a new idempotency_key for a different request");
          expect(text).toContain("referral_overview");
          expect(text).not.toContain("first request may have gone through");
        } else if (status >= 500 && status <= 599) {
          expect(text).toContain(
            "The first request may have gone through. Retry with the same idempotency_key.",
          );
        } else {
          expect(text).toContain("No money was moved.");
        }
      }
    });

    it("maps overview API errors including restricted-key forbidden", async () => {
      const cases: Array<[number, string, RegExp]> = [
        [401, "unauthorized", /user_key was rejected/],
        [403, "forbidden", /limited to specific projects/],
        [503, "service_unavailable", /temporarily unavailable/],
        [500, "overflow", /safely represent/],
      ];
      for (const [status, code, message] of cases) {
        const fetchFn = scopedFetch({}, () => jsonResponse({ error: code }, status));
        const res = await handleToolCall("referral_overview", {}, baseConfig, fetchFn as unknown as typeof fetch);
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toMatch(message);
        expect(res.content[0]?.text).toContain(code);
      }
    });

    it("requires billing for reads and both write and billing for writes", async () => {
      for (const tool of ["referral_overview", "referral_earnings"] as const) {
        const fetchFn = scopedFetch({ write: true, billing: false });
        const res = await handleToolCall(tool, {}, baseConfig, fetchFn as unknown as typeof fetch);
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain("billing");
        expect(fetchFn.mock.calls).toHaveLength(1);
        expect(fetchFn.mock.calls.every(([url]) => String(url).includes("/v1/user-keys/self"))).toBe(true);
      }

      const writeCalls: Array<[string, Record<string, unknown>]> = [
        ["referral_set_code", { code: "NEWCODE1", confirm: true }],
        ["referral_cashout", { amount_toman: 1000, confirm: true }],
        ["referral_transfer", { amount_toman: 1000, confirm: true }],
      ];
      for (const [tool, args] of writeCalls) {
        for (const scopes of [
          { write: false, billing: true },
          { write: true, billing: false },
        ]) {
          const fetchFn = scopedFetch(scopes);
          const res = await handleToolCall(tool, args, baseConfig, fetchFn as unknown as typeof fetch);
          expect(res.isError).toBe(true);
          expect(res.content[0]?.text).toContain(scopes.write === false ? "write" : "billing");
          expect(fetchFn.mock.calls).toHaveLength(1);
          expect(fetchFn.mock.calls.every(([url]) => String(url).includes("/v1/user-keys/self"))).toBe(true);
        }
      }
    });

    it("denies referral tools when no user key is configured without calling the API", async () => {
      for (const tool of ["referral_overview", "referral_earnings"] as const) {
        const fetchFn = vi.fn();
        const res = await handleToolCall(
          tool,
          {},
          { ...baseConfig, userKey: "" },
          fetchFn as unknown as typeof fetch,
        );
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain("user_key");
        expect(fetchFn).not.toHaveBeenCalled();
      }
      const cashoutFetch = vi.fn();
      const cashout = await handleToolCall(
        "referral_cashout",
        { amount_toman: 1000, confirm: true, idempotency_key: "no-key" },
        { ...baseConfig, userKey: "" },
        cashoutFetch as unknown as typeof fetch,
      );
      expect(cashout.isError).toBe(true);
      expect(cashout.content[0]?.text).toContain("user_key");
      expect(cashout.content[0]?.text).toContain("no-key");
      expect(cashoutFetch).not.toHaveBeenCalled();
    });

    it("flags HTTP error bodies and non-JSON errors for referral tools", async () => {
      const fetchFn = scopedFetch(
        {},
        () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
      );
      const res = await handleToolCall("referral_overview", {}, baseConfig, fetchFn as unknown as typeof fetch);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("502");
      expect(res.content[0]?.text).toContain("502 Bad Gateway");
      expect(res.content[0]?.text).not.toContain("SyntaxError");
    });
  });

  describe("startMcpServer", () => {
    function runOne(line: string, config: McpServerConfig, fetchFn: typeof fetch): Promise<Record<string, unknown>> {
      const input = new PassThrough();
      const output = new PassThrough();
      startMcpServer(config, input, output, fetchFn);
      return new Promise((resolve) => {
        output.once("data", (chunk: Buffer) => resolve(JSON.parse(chunk.toString()) as Record<string, unknown>));
        input.write(`${line}\n`);
      });
    }

    it("lists all old tools unchanged plus the five referral tools over tools/list", async () => {
      const msg = await runOne(
        '{"jsonrpc":"2.0","id":5,"method":"tools/list"}',
        baseConfig,
        vi.fn() as unknown as typeof fetch,
      );
      const tools = (msg.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((tool) => tool.name)).toEqual([
        "get_usage",
        "list_projects",
        "list_otp_messages",
        "list_transactions",
        "get_balance",
        "list_api_keys",
        "get_integration_snippet",
        "send_test_otp",
        "verify_test_otp",
        "create_api_key",
        "referral_overview",
        "referral_earnings",
        "referral_set_code",
        "referral_cashout",
        "referral_transfer",
      ]);
    });

    it("answers tools/call get_usage with an isError result when the base URL is malformed", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({ ok: true }));
      const msg = await runOne(
        '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_usage","arguments":{}}}',
        { ...baseConfig, baseUrl: "api.otpy.ir" },
        fetchFn as unknown as typeof fetch,
      );
      expect(msg.id).toBe(7);
      expect((msg.result as { isError?: boolean }).isError).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it("replies with a JSON-RPC internal error instead of crashing when a tool throws", async () => {
      // A response whose `ok` getter throws escapes callApi's try blocks.
      const fetchFn = vi.fn(async () => ({
        text: async () => "{}",
        get ok(): boolean {
          throw new Error("boom");
        },
      }));
      const msg = await runOne(
        '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"get_usage","arguments":{}}}',
        baseConfig,
        fetchFn as unknown as typeof fetch,
      );
      expect(msg.id).toBe(8);
      expect((msg.error as { code: number; message: string }).code).toBe(-32603);
      expect((msg.error as { message: string }).message).toContain("boom");
    });
  });

  describe("startupNotices", () => {
    it("warns when neither key is configured", () => {
      const notices = startupNotices({ ...baseConfig, apiKey: "", userKey: "" }, false);
      expect(notices.join("\n")).toMatch(/OTPY_API_KEY/);
      expect(notices.join("\n")).toMatch(/OTPY_USER_KEY/);
    });

    it("is silent when a key is configured and stdin is not a TTY", () => {
      expect(startupNotices(baseConfig, false)).toEqual([]);
      expect(startupNotices({ ...baseConfig, userKey: "" }, false)).toEqual([]);
      expect(startupNotices({ ...baseConfig, apiKey: "" }, false)).toEqual([]);
    });

    it("notes that the server is waiting for a client when stdin is a TTY", () => {
      const notices = startupNotices(baseConfig, true);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatch(/waiting/i);
      expect(notices[0]).toMatch(/--help/);
    });
  });

  describe("parseCliAction", () => {
    it("detects help and version flags", () => {
      expect(parseCliAction(["--help"])).toBe("help");
      expect(parseCliAction(["-h"])).toBe("help");
      expect(parseCliAction(["--version"])).toBe("version");
      expect(parseCliAction(["-v"])).toBe("version");
      expect(parseCliAction(["--api-key", "k"])).toBeNull();
      expect(parseCliAction([])).toBeNull();
    });

    it("does not mistake a flag value for --help/--version", () => {
      expect(parseCliAction(["--api-key", "-h"])).toBeNull();
      expect(parseCliAction(["--base-url", "--version"])).toBeNull();
    });
  });

  describe("bin startup", () => {
    const distPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    // Locally these are skipped until `pnpm build` has run; under CI a missing
    // dist is a pipeline bug (build must run before test), so fail instead.
    if (process.env.CI && !existsSync(distPath)) {
      throw new Error(`dist/index.js is missing under CI — run \`pnpm build\` before \`pnpm test\`.`);
    }
    const distIt = it.skipIf(!existsSync(distPath));
    const pkgVersion = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
    const noKeysEnv = (() => {
      const env = { ...process.env };
      delete env.OTPY_API_KEY;
      delete env.OTPY_USER_KEY;
      return env;
    })();

    for (const flag of ["--version", "-v"]) {
      distIt(`prints the version for ${flag} and exits without reading stdin`, () => {
        const result = spawnSync(process.execPath, [distPath, flag], { encoding: "utf8", timeout: 5000 });
        expect(result.status).toBe(0);
        expect(result.stdout.trim()).toBe(pkgVersion);
      });
    }

    for (const flag of ["--help", "-h"]) {
      distIt(`prints usage for ${flag} and exits without reading stdin`, () => {
        const result = spawnSync(process.execPath, [distPath, flag], { encoding: "utf8", timeout: 5000 });
        expect(result.status).toBe(0);
        expect(result.stdout).toMatch(/Usage/);
        expect(result.stdout).toContain("--api-key");
        expect(result.stdout).toContain("--user-key");
        expect(result.stdout).toContain("--base-url");
        expect(result.stdout).toContain("--version");
      });
    }

    distIt("keeps stdout pure JSON-RPC and warns on stderr when no keys are configured", () => {
      const result = spawnSync(process.execPath, [distPath], {
        encoding: "utf8",
        env: noKeysEnv,
        input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(/OTPY_API_KEY/);
      const lines = result.stdout.split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      const msg = JSON.parse(lines[0]!) as { jsonrpc: string; id: number; result: { serverInfo: unknown } };
      expect(msg.jsonrpc).toBe("2.0");
      expect(msg.id).toBe(1);
      expect(msg.result.serverInfo).toBeTruthy();
    });

    distIt("starts the server when invoked through a symlink (npm bin link)", () => {
      const dir = mkdtempSync(join(tmpdir(), "otpy-mcp-link-"));
      try {
        const link = join(dir, "otpy-mcp");
        symlinkSync(distPath, link);
        const result = spawnSync(process.execPath, [link], {
          encoding: "utf8",
          input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('"serverInfo"');
        const pkg = createRequire(import.meta.url)("../package.json") as { version: string };
        expect(result.stdout).toContain(`"version":"${pkg.version}"`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    distIt("single-sources the server version from package.json", () => {
      const pkg = createRequire(import.meta.url)("../package.json") as { version: string };
      const result = spawnSync(process.execPath, [distPath], {
        encoding: "utf8",
        input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`"version":"${pkg.version}"`);
    });
  });
});
