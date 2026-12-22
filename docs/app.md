# App, result, and process helpers

`createApp(options)` builds the Express application that serves `/mcp` and `/health`. Pair it with the tool-result helpers (`textResult`, `jsonResult`, `structuredResult`, `errorResult`) and `startServer` to run a persistent Bun and Express MCP server.

## createApp

`createApp(options)` returns an Express app with five built-in behaviors:

- **CORS.** Allows any origin by default. Pass `corsOrigins: ['https://example.com']` to restrict allowed origins. Preflight requests and `/mcp` requests carrying a disallowed `Origin` header receive `403`, while non-browser clients without an `Origin` header continue normally. CORS does not authenticate remote MCP clients.
- **Request logging.** Writes a console line per request with the client IP, HTTP method, path, status code, and duration in milliseconds, plus a line per authorized `POST /mcp` request with the MCP method and tool name. Set `testMode: true` to suppress console output.
- **Health endpoint at `GET /health`.** Returns `404` when `healthToken` is omitted, `401` when the bearer token is missing or wrong, and `200` with `{ ok: true, version, uptime_seconds }` when valid. If an optional `healthProbe` throws or rejects, `/health` responds `503` with `{ ok: false, version, uptime_seconds }`.
- **Stateless MCP endpoint at `/mcp`.** Handles `POST` requests for MCP `2026-07-28` and legacy 2025-era stateless HTTP in JSON response mode through one `createMcpHandler` instance. Each request passes through the origin check and your `auth` or `authMiddleware` guard, then constructs a fresh `McpServer` and runs your `registerTools` callback. `GET` and `DELETE` run the same origin and auth guards and return `405` with `Allow: POST` because stateless mode has no standalone SSE stream and no session to delete. Modern clients receive change notices over `subscriptions/listen` instead, a `POST` whose response stays open as an SSE stream; see the `bus` option.
- **Read-only tool annotation defaults.** When a tool declares `readOnlyHint: true` and leaves `destructiveHint` unset, `createApp` sets `destructiveHint: false`. The MCP specification defaults `destructiveHint` to `true`, so clients that inspect only `destructiveHint` would otherwise label read-only tools as destructive. Explicit `destructiveHint` values are preserved. `withAnnotationDefaults` exports the same helper for direct use.

### createApp options

| Option | Type | Notes |
| --- | --- | --- |
| `name` | `string` | MCP server display name. |
| `version` | `string` | Reported in MCP server info and the `/health` response body. |
| `registerTools` | `(server, caller) => void \| Promise<void>` | Registers tools onto each per-request `McpServer`. `caller` is the verified client making the request (see [Know who is calling](auth.md#know-who-is-calling)), or `undefined` when `/mcp` is guarded by custom `authMiddleware` other than `createAccessAuth`. |
| `auth` | `Auth?` | The auth module from `createAuth`. Mounts its OAuth routes and guards `/mcp`. Provide either `auth` or `authMiddleware`. |
| `authMiddleware` | `express.RequestHandler?` | Express middleware guarding `/mcp`, such as `createAccessAuth` or a custom check. Ignored when `auth` is set. |
| `healthToken` | `string?` | Bearer token for `GET /health`. Omit to return `404`. |
| `corsOrigins` | `string[] \| null?` | Allowed CORS origins. Omit or pass `null` to allow `*`. |
| `healthProbe` | `(() => void \| Promise<void>)?` | Optional liveness check run on authorized `/health` requests. Throwing or rejecting yields `503`. |
| `maxToolInputElements` | `number?` | Maximum combined count of array elements and object members in a `tools/call` `arguments` payload. Larger payloads return an `isError: true` tool result before the tool handler runs. Defaults to `10000`. Pass `Infinity` to disable. |
| `bus` | `ServerEventBus?` | Change-event bus for `subscriptions/listen` streams, such as an `InMemoryServerEventBus` from `@modelcontextprotocol/server`. Publish `{ kind: 'resource_updated', uri }` or list-change events on it from anywhere in the process, and every open stream that opted in to them receives the notice. Supplying it also declares resource subscriptions, so clients can opt in to resource URIs. Omit it and the SDK keeps a private bus that nothing outside can publish to. |
| `testMode` | `boolean?` | Suppresses per-request console logging. |

To serve [skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview), load a catalog once at startup with `SkillsExtension.load` (or `loadSkills` from `@modelcontextprotocol/server/ext/skills/node`) and call `skills.attach(server)` inside `registerTools`. The modern `server/discover` response then declares the skills extension, and `skills/list`, `skills/get` and the skill files' `resources/read` are answered on every request.

## Result helpers

Four helpers build MCP `CallToolResult` objects so tool handlers do not assemble `content` arrays by hand:

- **`textResult(text)`.** Returns a single text content block.
- **`jsonResult(data, { structured? })`.** Returns pretty-printed JSON as text plus `structuredContent` by default. Because MCP requires `structuredContent` to be a JSON object, arrays are wrapped as `{ items }` and primitives omit `structuredContent`. Pass `{ structured: false }` for text only.
- **`structuredResult(schema, data, toText?)`.** Validates `data` through `schema.parse(data)` (such as a Zod object schema matching the tool's `outputSchema`) and returns the parsed object as `structuredContent`. The text block defaults to pretty-printed JSON of the parsed data. Pass `toText(parsed)` when a tool reads better as prose derived from the parsed value.
- **`errorResult(err)`.** Returns an `isError: true` text result carrying `err.message` for `Error` instances, or `String(err)` for other values.

## Process helpers

`startServer(options)` starts the HTTP listener and registers `SIGTERM` and `SIGINT` handlers that await `onShutdown` before exiting with status `0`. Persist in-memory state such as OAuth tokens in `onShutdown` so process or container restarts keep issued credentials.

`host` defaults to `0.0.0.0`, which accepts connections on all network interfaces. Pass `host: '127.0.0.1'` when the server should listen only on loopback, such as behind a local reverse proxy on a shared host.

### startServer options

| Option | Type | Notes |
| --- | --- | --- |
| `app` | `Express` | Express app returned by `createApp`. |
| `port` | `number` | TCP port to listen on. |
| `host` | `string?` | Bind address. Defaults to `0.0.0.0`. |
| `onListen` | `(() => void)?` | Runs once the listener is bound. Defaults to logging `listening on port <port>`. |
| `onShutdown` | `(() => void \| Promise<void>)?` | Runs on `SIGTERM` and `SIGINT` before the process exits. |
