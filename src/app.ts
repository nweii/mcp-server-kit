// Express application factory for a remote MCP server: assembles CORS, request logging, a
// bearer-gated health endpoint, and the stateless streamable-HTTP `/mcp` mount around a
// caller-supplied tool-registration function and a pluggable auth middleware. Used by the
// process entry and by tests.
import express from 'express';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { ServerEventBus } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { AuthInfo } from '@modelcontextprotocol/server-legacy/auth';
import type { Auth } from './auth.js';
import { applyAnnotationDefaults } from './annotations.js';
import { callerFromAuthInfo, currentCaller, runAsCaller } from './caller.js';
import type { Caller } from './caller.js';

// Registers the server's tools onto a fresh McpServer. Called once per POST /mcp request, so a
// slow or async registration (reading a store, awaiting I/O) is supported, and so the tool set can
// differ by caller. `caller` is the verified client making the request (also available anywhere in
// the request through currentCaller()); it is undefined when /mcp is guarded by an authMiddleware
// other than createAccessAuth.
export type RegisterTools = (server: McpServer, caller: Caller | undefined) => void | Promise<void>;

export interface CreateAppOptions {
  // Display name and version reported in MCP server info and the health body.
  name: string;
  version: string;
  // Registers the server's tools onto each per-request McpServer instance.
  registerTools: RegisterTools;
  // The auth module guarding /mcp. When supplied, its OAuth routes (discovery, /authorize,
  // /oauth/token) are mounted and its bearer check gates /mcp. Provide this or authMiddleware.
  auth?: Auth;
  // Bare middleware guarding /mcp, as an alternative to `auth` when no OAuth routes are needed
  // (a static-token check, or a stub in tests). Ignored when `auth` is supplied. Runs before /mcp.
  authMiddleware?: RequestHandler;
  // Bearer token for /health. When omitted the route responds 404, so the secret pasted into an
  // uptime monitor grants nothing and rotates independently of the /mcp auth.
  healthToken?: string;
  // Allowed CORS origins. Omit or pass null to allow any origin (`*`); pass an array to restrict.
  corsOrigins?: Array<string> | null;
  // Optional liveness probe run on an authorized /health request. Throwing marks the server
  // unhealthy (503); returning normally reports healthy (200).
  healthProbe?: () => void | Promise<void>;
  // Largest combined count of array elements and object members a tools/call `arguments`
  // payload may hold before the SDK rejects it, bounding validation work per request.
  // Defaults to DEFAULT_MAX_TOOL_INPUT_ELEMENTS; pass Infinity to disable.
  maxToolInputElements?: number;
  // Change-event bus for `subscriptions/listen` streams. Publish `resource_updated` and list-change
  // events on it from anywhere in the process; every open stream that opted in receives them.
  // Supplying it also declares resource subscriptions, so clients can opt in to resource URIs.
  // Omit to let the SDK create a private in-memory bus that nothing outside can publish to.
  bus?: ServerEventBus;
  // When true, suppresses the per-request console log line (keeps test output quiet).
  testMode?: boolean;
}

const DEFAULT_MAX_TOOL_INPUT_ELEMENTS = 10_000;

function ts(): string {
  return new Date().toISOString();
}

function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = Array.isArray(forwarded)
    ? forwarded[0]
    : (forwarded?.split(',')[0] ?? req.socket.remoteAddress ?? '?');
  return ip.trim();
}

function makeRequestLogger(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on('finish', () => {
      console.log(
        `[${ts()}] ${clientIp(req)} ${req.method} ${req.path} → ${res.statusCode} (${Date.now() - start}ms)`,
      );
    });
    next();
  };
}

function setCorsHeaders(req: Request, res: Response, allowedOrigins: Array<string> | null): boolean {
  const origin = req.headers.origin;

  if (allowedOrigins === null) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (req.method === 'OPTIONS' && origin) {
    res.status(403).end();
    return false;
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
  );
  return true;
}

function makeOriginGuard(allowedOrigins: Array<string> | null): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (allowedOrigins !== null && origin && !allowedOrigins.includes(origin)) {
      res.status(403).end();
      return;
    }
    next();
  };
}

// Constant-time string comparison so the health token can't be recovered by timing.
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function makeHealthHandler(opts: CreateAppOptions): RequestHandler {
  return async (req: Request, res: Response) => {
    const expected = opts.healthToken?.trim();
    if (!expected) {
      res.status(404).end();
      return;
    }
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token || !constantTimeEqual(token, expected)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (opts.healthProbe) {
      try {
        await opts.healthProbe();
      } catch {
        res.status(503).json({ ok: false, version: opts.version, uptime_seconds: process.uptime() });
        return;
      }
    }
    res.json({ ok: true, version: opts.version, uptime_seconds: process.uptime() });
  };
}

export function createApp(opts: CreateAppOptions): Express {
  const authMiddleware = opts.auth ? opts.auth.authMiddleware : opts.authMiddleware;
  if (!authMiddleware) {
    throw new Error('createApp requires either an `auth` module or an `authMiddleware` to guard /mcp');
  }
  // Checked here so a bad value fails at startup instead of on every /mcp request.
  const maxToolInputElements = opts.maxToolInputElements ?? DEFAULT_MAX_TOOL_INPUT_ELEMENTS;
  if (!(maxToolInputElements >= 1)) {
    throw new RangeError(`maxToolInputElements must be at least 1 or Infinity, got ${String(maxToolInputElements)}`);
  }

  const app = express();
  const allowedOrigins = opts.corsOrigins ?? null;
  const originGuard = makeOriginGuard(allowedOrigins);

  app.use((req, res, next) => {
    if (!setCorsHeaders(req, res, allowedOrigins)) return;
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  if (!opts.testMode) app.use(makeRequestLogger());

  // Liveness probe — gated by its own health token, not the /mcp auth middleware.
  app.get('/health', makeHealthHandler(opts));

  // OAuth surface (discovery, /authorize, /oauth/token) from the auth module, when one is supplied.
  if (opts.auth) app.use(opts.auth.routes);

  // Streamable HTTP clients probe GET with Accept: text/event-stream; 405 means "no standalone
  // SSE" (not 404). Stateless transport has no session to delete, so DELETE is 405 too.
  const methodNotAllowed: RequestHandler = (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).end();
  };
  app.get('/mcp', originGuard, authMiddleware, methodNotAllowed);
  app.delete('/mcp', originGuard, authMiddleware, methodNotAllowed);

  const mcpHandler = createMcpHandler(
    async () => {
      const server = new McpServer(
        { name: opts.name, version: opts.version },
        { maxToolInputElements },
      );
      applyAnnotationDefaults(server);
      if (opts.bus) server.server.registerCapabilities({ resources: { subscribe: true } });
      await opts.registerTools(server, currentCaller());
      return server;
    },
    { responseMode: 'json', ...(opts.bus ? { bus: opts.bus } : {}) },
  );
  const nodeMcpHandler = toNodeHandler(mcpHandler);

  app.post('/mcp', originGuard, authMiddleware, async (req, res) => {
    if (!opts.testMode) {
      // SAFETY: only used for a log line; optional chaining tolerates any body.
      const body = req.body as { method?: string; params?: { name?: string } };
      const mcpMethod = body?.method ?? '?';
      const toolName = body?.params?.name;
      console.log(`[${ts()}] MCP ${mcpMethod}${toolName ? ` (${toolName})` : ''}`);
    }
    // Everything the request does, from tool registration to each tool handler, runs as its caller.
    // SAFETY: the auth middleware sets req.auth; a missing one yields an undefined caller.
    const caller = callerFromAuthInfo((req as Request & { auth?: AuthInfo }).auth);
    await runAsCaller(caller, () => nodeMcpHandler(req, res, req.body));
  });

  return app;
}
