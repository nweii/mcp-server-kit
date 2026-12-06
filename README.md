# mcp-server-kit

Shared scaffolding for self-hosted, single-user remote [MCP](https://modelcontextprotocol.io) servers on Bun and Express. You write your tool registrations, and the kit handles stateless Streamable HTTP at `/mcp`, authentication, health checks, audit logging, and clean shutdown on `SIGTERM` and `SIGINT`.

Choose the authentication model that fits your deployment. Pass your own middleware as `authMiddleware` when another layer handles authentication, pass `createAuth` as `auth` when the server issues and verifies its own OAuth 2.1 tokens, or pass `createAccessAuth` as `authMiddleware` when a Cloudflare Access application with Managed OAuth fronts the server.

## When to use it

Use this kit for MCP servers that match all three conditions:

- Run as a persistent Bun and Express process.
- Have a writable, persistent filesystem when you enable OAuth token persistence or JSONL audit logging.
- Need stateless Streamable HTTP transport, health checks, request logging, and graceful process shutdown.

Built for single-user or small-team self-hosted servers rather than multi-tenant SaaS. For Cloudflare Workers, use Cloudflare's native stateless [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), OAuth provider library, Access integration, and platform storage bindings instead of adapting this Express process and filesystem model. Apply the same test to other request-native runtimes, and use the MCP TypeScript SDK directly when you only need one small helper.

## Install

Requires Bun. Consumers import TypeScript sources directly from this repository with no build step.

```bash
bun add git+https://github.com/nweii/mcp-server-kit.git#v<version> zod@^4
```

Replace `<version>` with a tag from [GitHub releases](https://github.com/nweii/mcp-server-kit/releases), or pin a commit SHA for unreleased work. [CHANGELOG.md](CHANGELOG.md) lists each release alongside changes merged since the last tag.

The kit bundles Express and the split MCP TypeScript SDK v2 server packages. The install command adds Zod v4 for your tool schemas.

## Quickstart

Create a `server.ts` file that wires `createApp`, a custom bearer check, one tool, and `startServer`:

```ts
import { z } from 'zod/v4';
import { createApp, startServer, jsonResult, errorResult } from 'mcp-server-kit';

const app = createApp({
  name: 'my-mcp',
  version: '1.0.0',
  // Replace this static bearer check with createAuth, createAccessAuth, or your own middleware.
  authMiddleware(req, res, next) {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!process.env.TOKEN || token !== process.env.TOKEN) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  },
  healthToken: process.env.HEALTH_TOKEN, // omit to leave /health returning 404
  registerTools(server) {
    server.registerTool(
      'echo',
      { title: 'Echo', description: 'Returns its input.', inputSchema: z.object({ message: z.string() }) },
      async ({ message }) =>
        message === 'boom' ? errorResult(new Error('boom')) : jsonResult({ echoed: message }),
    );
  },
});

startServer({ app, port: 3000, host: '127.0.0.1' });
```

Start the server with test tokens and verify the health endpoint:

```console
$ TOKEN=dev-token HEALTH_TOKEN=health-token bun run server.ts
listening on port 3000
```

In a second terminal, query `/health`:

```console
$ curl -s -H "Authorization: Bearer health-token" http://127.0.0.1:3000/health
{"ok":true,"version":"1.0.0","uptime_seconds":2.14}
```

For a runnable server wired with the built-in OAuth module instead of a static bearer stub, see [fixture/server.ts](fixture/server.ts) and run `bun run fixture`.

## createApp

`createApp(options)` builds an Express app with five built-in behaviors:

- **CORS.** Allows any origin by default. Pass `corsOrigins: ['https://example.com']` to restrict allowed origins. Preflight requests and `/mcp` requests carrying a disallowed `Origin` header receive `403`, while non-browser clients without an `Origin` header continue normally. CORS does not authenticate remote MCP clients.
- **Request logging.** Writes a console line per request with the client IP, HTTP method, path, status code, and duration in milliseconds, plus a line per authorized `POST /mcp` request with the MCP method and tool name. Set `testMode: true` to suppress console output.
- **Health endpoint at `GET /health`.** Returns `404` when `healthToken` is omitted, `401` when the bearer token is missing or wrong, and `200` with `{ ok: true, version, uptime_seconds }` when valid. If an optional `healthProbe` throws or rejects, `/health` responds `503` with `{ ok: false, version, uptime_seconds }`.
- **Stateless MCP endpoint at `/mcp`.** Handles `POST` requests for MCP `2026-07-28` and legacy 2025-era stateless HTTP in JSON response mode through one `createMcpHandler` instance. Each request passes through the origin check and your `auth` or `authMiddleware` guard, then constructs a fresh `McpServer` and runs your `registerTools` callback. `GET` and `DELETE` run the same origin and auth guards and return `405` with `Allow: POST` because stateless mode has no standalone SSE stream and no session to delete.
- **Read-only tool annotation defaults.** When a tool declares `readOnlyHint: true` and leaves `destructiveHint` unset, `createApp` sets `destructiveHint: false`. The MCP specification defaults `destructiveHint` to `true`, so clients that inspect only `destructiveHint` would otherwise label read-only tools as destructive. Explicit `destructiveHint` values are preserved. `withAnnotationDefaults` exports the same helper for direct use.

### createApp options

| Option | Type | Notes |
| --- | --- | --- |
| `name` | `string` | MCP server display name. |
| `version` | `string` | Reported in MCP server info and the `/health` response body. |
| `registerTools` | `(server, caller) => void \| Promise<void>` | Registers tools onto each per-request `McpServer`. `caller` is the verified client making the request (see [Know who is calling](docs/auth.md#know-who-is-calling)), or `undefined` when `/mcp` is guarded by custom `authMiddleware` other than `createAccessAuth`. |
| `auth` | `Auth?` | The auth module from `createAuth`. Mounts its OAuth routes and guards `/mcp`. Provide either `auth` or `authMiddleware`. |
| `authMiddleware` | `express.RequestHandler?` | Express middleware guarding `/mcp`, such as `createAccessAuth` or a custom check. Ignored when `auth` is set. |
| `healthToken` | `string?` | Bearer token for `GET /health`. Omit to return `404`. |
| `corsOrigins` | `string[] \| null?` | Allowed CORS origins. Omit or pass `null` to allow `*`. |
| `healthProbe` | `(() => void \| Promise<void>)?` | Optional liveness check run on authorized `/health` requests. Throwing or rejecting yields `503`. |
| `maxToolInputElements` | `number?` | Maximum combined count of array elements and object members in a `tools/call` `arguments` payload. Larger payloads return an `isError: true` tool result before the tool handler runs. Defaults to `10000`. Pass `Infinity` to disable. |
| `testMode` | `boolean?` | Suppresses per-request console logging. |

## Result helpers

Four helpers build MCP `CallToolResult` objects so tool handlers do not assemble `content` arrays by hand:

- **`textResult(text)`.** Returns a single text content block.
- **`jsonResult(data, { structured? })`.** Returns pretty-printed JSON as text plus `structuredContent` by default. Because MCP requires `structuredContent` to be a JSON object, arrays are wrapped as `{ items }` and primitives omit `structuredContent`. Pass `{ structured: false }` for text only.
- **`structuredResult(schema, data, toText?)`.** Validates `data` through `schema.parse(data)` (such as a Zod object schema matching the tool's `outputSchema`) and returns the parsed object as `structuredContent`. The text block defaults to pretty-printed JSON of the parsed data. Pass `toText(parsed)` when a tool reads better as prose derived from the parsed value.
- **`errorResult(err)`.** Returns an `isError: true` text result carrying `err.message` for `Error` instances, or `String(err)` for other values.

## Modules and guides

Read the module guides in `docs/` for setup examples, security boundaries, and full option tables:

| Guide | Exports | Covers |
| --- | --- | --- |
| [Authentication (OAuth 2.1)](docs/auth.md) | `createAuth`, `currentCaller`, `runAsCaller`, `DEFAULT_ALLOWED_REDIRECT_URIS`, `STATIC_BEARER_CLIENT_ID` | Built-in OAuth 2.1 authorization server with PKCE, approval page, dynamic client registration, per-connection scopes, static bearer fallback, SHA-256 token persistence, and caller identity. |
| [Cloudflare Access](docs/cloudflare-access.md) | `createAccessAuth`, `ACCESS_JWT_HEADER` | Middleware that verifies `Cf-Access-Jwt-Assertion` JWTs for servers behind Cloudflare Access with Managed OAuth. |
| [Audit logging](docs/audit-logging.md) | `createAuditLog` | Opt-in append-only JSONL trail for tool calls and feedback, with `summary` and `metadata` modes, recursive field redaction, and error sanitization. |

## Process helpers

`startServer({ app, port, host?, onListen?, onShutdown? })` starts the HTTP listener and registers `SIGTERM` and `SIGINT` handlers that await `onShutdown` before exiting with status `0`. Persist in-memory state such as OAuth tokens in `onShutdown` so process or container restarts keep issued credentials.

`host` defaults to `0.0.0.0`, which accepts connections on all network interfaces. Pass `host: '127.0.0.1'` when the server should listen only on loopback, such as behind a local reverse proxy on a shared host.

## Development

Run the local checks and sample fixture server with Bun:

```bash
bun install
bun run typecheck
bun run lint
bun run test
bun run audit
bun run fixture
```

The test suite exercises the kit through unit tests and live HTTP requests against the fixture server, covering routing, CORS, health checks, result helpers, OAuth flows, per-connection scopes, Cloudflare Access verification, caller identity, token persistence across a subprocess restart, and audit logging.

## Contributing

I maintain this kit for my own self-hosted MCP servers and keep it public in case the package or the patterns in `src/` (such as the OAuth 2.1 approval flow and Cloudflare Access JWT verification) are useful to others. Because it follows my stack and preferences, open an issue before putting work into a pull request.

## AI usage

I built this kit to consolidate repeated MCP server setup across my Bun and Express services. I used AI coding agents to help draft the code, tests, and documentation, and I reviewed and tested the results.

## License

MIT. See [LICENSE](LICENSE).
