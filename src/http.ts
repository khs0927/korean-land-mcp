import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

export interface HttpAppOptions {
  bearerToken: string;
  sessionTtlMs?: number;
  maxSessions?: number;
  sweepIntervalMs?: number;
  version?: string;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
  closing: boolean;
}

export interface HttpAppHandle {
  app: Express;
  sessions: Map<string, SessionEntry>;
  sweepExpired: (now?: number) => Promise<number>;
  closeAll: () => Promise<void>;
}

const MIN_TOKEN_LENGTH = 32;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 100;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

export function verifyBearerToken(supplied: string | null, expectedHash: Buffer): boolean {
  if (!supplied) return false;
  return timingSafeEqual(sha256(supplied), expectedHash);
}

export function createHttpApp(
  createServer: () => McpServer,
  options: HttpAppOptions
): HttpAppHandle {
  const bearerToken = options.bearerToken.trim();
  if (bearerToken.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `HTTP MCP requires a non-whitespace MCP_BEARER_TOKEN of at least ${MIN_TOKEN_LENGTH} characters`
    );
  }
  const expectedTokenHash = sha256(bearerToken);
  const sessionTtlMs = Math.max(1_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
  const maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const version = options.version ?? "2.0.0";

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb" }));

  // Convert Express body-parser JSON syntax errors into clean JSON-RPC 400 responses.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (
      err &&
      typeof err === "object" &&
      "status" in err &&
      (err as { status?: number }).status === 400 &&
      "body" in err
    ) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error: invalid JSON" },
        id: null,
      });
      return;
    }
    next(err);
  });

  const sessions = new Map<string, SessionEntry>();

  async function closeEntry(sessionId: string, entry: SessionEntry): Promise<void> {
    if (entry.closing) return;
    entry.closing = true;
    sessions.delete(sessionId);
    await Promise.allSettled([entry.transport.close(), entry.server.close()]);
  }

  async function sweepExpired(now = Date.now()): Promise<number> {
    const expired: Array<[string, SessionEntry]> = [];
    for (const [id, entry] of sessions.entries()) {
      if (now - entry.lastSeen >= sessionTtlMs) {
        expired.push([id, entry]);
      }
    }
    if (expired.length > 0) {
      await Promise.allSettled(expired.map(([id, entry]) => closeEntry(id, entry)));
    }
    return expired.length;
  }

  const sweepIntervalMs = Math.max(
    1_000,
    options.sweepIntervalMs ?? Math.min(60_000, Math.max(5_000, Math.floor(sessionTtlMs / 2)))
  );
  const sweepTimer = setInterval(() => {
    void sweepExpired();
  }, sweepIntervalMs);
  sweepTimer.unref();

  async function closeAll(): Promise<void> {
    clearInterval(sweepTimer);
    const active = Array.from(sessions.entries());
    await Promise.allSettled(active.map(([id, entry]) => closeEntry(id, entry)));
  }

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "korean-land-mcp",
      version,
      transport: "http",
      active_sessions: sessions.size,
    });
  });

  app.use("/mcp", (req, res, next) => {
    const supplied = extractBearerToken(req.header("authorization"));
    if (!verifyBearerToken(supplied, expectedTokenHash)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="korean-land-mcp"');
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });

  // One transport + McpServer per client session with TTL eviction and max-session cap.
  app.post("/mcp", async (req, res) => {
    const id = req.header("mcp-session-id");
    let entry: SessionEntry | undefined = id ? sessions.get(id) : undefined;

    if (id) {
      if (!entry) {
        res.status(404).json({ error: "MCP session not found" });
        return;
      }
      if (Date.now() - entry.lastSeen >= sessionTtlMs) {
        await closeEntry(id, entry);
        res.status(404).json({ error: "MCP session expired" });
        return;
      }
      entry.lastSeen = Date.now();
    }

    let createdFresh = false;
    if (!id) {
      if (req.body?.method !== "initialize") {
        res.status(400).json({ error: "MCP initialize required" });
        return;
      }
      if (sessions.size >= maxSessions) {
        await sweepExpired();
      }
      if (sessions.size >= maxSessions) {
        res.setHeader("Retry-After", "30");
        res.status(503).json({ error: "MCP session limit reached" });
        return;
      }

      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sessionId) => {
          if (entry && !entry.closing) {
            sessions.set(sessionId, entry);
          }
        },
      });
      entry = { transport, server, lastSeen: Date.now(), closing: false };
      createdFresh = true;

      const currentEntry = entry;
      transport.onclose = () => {
        const sessionId = transport.sessionId;
        if (sessionId) {
          sessions.delete(sessionId);
        }
        if (!currentEntry.closing) {
          currentEntry.closing = true;
          void server.close().catch(() => {});
        }
      };

      try {
        await server.connect(transport);
      } catch {
        currentEntry.closing = true;
        await Promise.allSettled([transport.close(), server.close()]);
        if (!res.headersSent) res.status(500).json({ error: "MCP server initialization failed" });
        return;
      }
    }

    if (!entry) {
      res.status(500).json({ error: "MCP transport unavailable" });
      return;
    }

    try {
      await entry.transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
    } finally {
      // Clean up orphan transport/server if initialize failed before a session ID was established.
      if (createdFresh && !entry.transport.sessionId && !entry.closing) {
        entry.closing = true;
        await Promise.allSettled([entry.transport.close(), entry.server.close()]);
      }
    }
  });

  app.delete("/mcp", async (req, res) => {
    const id = req.header("mcp-session-id") ?? "";
    const entry = sessions.get(id);
    if (!entry) {
      res.status(404).json({ error: "MCP session not found" });
      return;
    }
    entry.lastSeen = Date.now();
    try {
      await entry.transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: "MCP session close failed" });
    } finally {
      await closeEntry(id, entry);
    }
  });

  app.get("/mcp", (_req, res) => {
    res.status(405).setHeader("Allow", "POST, DELETE").end();
  });

  return { app, sessions, sweepExpired, closeAll };
}
