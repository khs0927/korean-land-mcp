import { describe, it, expect, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHttpApp, extractBearerToken, type HttpAppHandle } from "../src/http.js";

const VALID_TOKEN = "test-bearer-secret-with-at-least-32-chars-0123456789";

function dummyServerFactory(): McpServer {
  const s = new McpServer({ name: "korean-land-mcp-test", version: "2.0.0" });
  s.tool("ping", "ping tool", {}, async () => ({
    content: [{ type: "text" as const, text: "pong" }],
  }));
  return s;
}

describe("extractBearerToken", () => {
  it("extracts token case-insensitively and ignores invalid headers", () => {
    expect(extractBearerToken("Bearer abc123")).toBe("abc123");
    expect(extractBearerToken("bearer abc123")).toBe("abc123");
    expect(extractBearerToken("Basic abc123")).toBeNull();
    expect(extractBearerToken("Bearer ")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });
});

describe("createHttpApp", () => {
  let server: Server | undefined;
  let handle: HttpAppHandle | undefined;

  afterEach(async () => {
    if (handle) {
      await handle.closeAll();
      handle = undefined;
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function start(opts?: { sessionTtlMs?: number; maxSessions?: number }) {
    handle = createHttpApp(dummyServerFactory, {
      bearerToken: VALID_TOKEN,
      sessionTtlMs: opts?.sessionTtlMs ?? 60_000,
      maxSessions: opts?.maxSessions ?? 10,
      sweepIntervalMs: 60_000,
    });
    server = await new Promise<Server>((resolve) => {
      const s = handle!.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async function initSession(base: string, authHeader = `Bearer ${VALID_TOKEN}`) {
    return fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(authHeader ? { authorization: authHeader } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0" },
        },
      }),
    });
  }

  it("rejects short or whitespace-only bearer tokens at startup", () => {
    expect(() => createHttpApp(dummyServerFactory, { bearerToken: "short" })).toThrow(/at least 32/);
    expect(() => createHttpApp(dummyServerFactory, { bearerToken: " ".repeat(40) })).toThrow(/at least 32/);
  });

  it("enforces Bearer auth, JSON parse errors, and method rules", async () => {
    const base = await start();

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    const healthJson = await health.json();
    expect(healthJson).toMatchObject({ status: "ok", service: "korean-land-mcp", active_sessions: 0 });

    const noAuth = await initSession(base, "");
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");

    const wrongAuth = await initSession(base, "Bearer wrong-token");
    expect(wrongAuth.status).toBe(401);

    const badJson = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${VALID_TOKEN}` },
      body: "{bad",
    });
    expect(badJson.status).toBe(400);
    const badJsonBody = await badJson.json();
    expect(badJsonBody.error?.code).toBe(-32700);

    const getRes = await fetch(`${base}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST, DELETE");
  });

  it("supports multi-session lifecycle, maxSessions cap, TTL sweep, and DELETE", async () => {
    const base = await start({ sessionTtlMs: 1_000, maxSessions: 2 });

    const r1 = await initSession(base, `bearer ${VALID_TOKEN}`);
    expect(r1.status).toBe(200);
    const s1 = r1.headers.get("mcp-session-id");
    expect(s1).toBeTruthy();

    const r2 = await initSession(base);
    expect(r2.status).toBe(200);
    const s2 = r2.headers.get("mcp-session-id");
    expect(s2).toBeTruthy();
    expect(s1).not.toBe(s2);
    expect(handle!.sessions.size).toBe(2);

    // Third session hits maxSessions=2 cap
    const r3 = await initSession(base);
    expect(r3.status).toBe(503);
    expect(r3.headers.get("retry-after")).toBe("30");

    // DELETE removes s1 and frees capacity
    const del = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${VALID_TOKEN}`, "mcp-session-id": s1! },
    });
    expect(del.status).toBeGreaterThanOrEqual(200);
    expect(del.status).toBeLessThan(300);
    expect(handle!.sessions.size).toBe(1);

    // Sweeping past TTL evicts s2
    const evicted = await handle!.sweepExpired(Date.now() + 2_000);
    expect(evicted).toBe(1);
    expect(handle!.sessions.size).toBe(0);
  });
});
