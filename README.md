# mcp-server-kit

MCP ServerKit standardizes recurring server plumbing for long-lived Bun + Express [MCP](https://modelcontextprotocol.io) services, usually running in Docker behind a reverse proxy. It serves modern and legacy stateless Streamable HTTP at `/mcp` around your tool-registration function, with CORS, request logging, a bearer-gated health endpoint, result helpers, optional OAuth and audit logging, and process startup/shutdown.

Use `createApp` with your own `authMiddleware` when you already have an authentication layer. Use `createAuth` when this server should issue and verify OAuth access tokens itself. Use `createAccessAuth` when the server sits behind a Cloudflare Access application with Managed OAuth, so Access runs sign-in and the server only checks who Access let through.

## When to use it

Use this kit when you are building another service with the same deployment shape and want its transport and operational behavior to match your other MCP services. It is designed for servers that:

- Run as persistent Bun + Express processes.
- Can provide a writable, persistent filesystem when enabling token persistence or audit logging.
- Need the included Streamable HTTP transport, OAuth approval flow, health checks, request logging, and process lifecycle.

Keep Cloudflare Workers separate. Workers provide a native stateless [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), an OAuth Provider Library and Access integration, and platform storage and secret bindings. Use those primitives directly instead of adapting this kit's Express process, signal handling, and filesystem persistence. Apply the same test to other request-native runtimes: start from the platform's lifecycle, identity, and persistence model. Runtime adapters belong in this package only when multiple implementations demonstrate a stable shared contract. Use the MCP SDK directly when you only need one small helper from the kit.

## Install

The kit is distributed as a git dependency. With Bun:

```bash
bun add git+https://github.com/nweii/mcp-server-kit.git#v0.1.0 zod@^4
```

Each [release](https://github.com/nweii/mcp-server-kit/releases) is a `v<version>` tag, and its notes list what changed. Pin a tag to take a release, or a commit to take unreleased work. [CHANGELOG.md](CHANGELOG.md) holds the same notes, plus what has merged since the last release.

If the repository is private and the git install cannot authenticate in your environment, clone it and install from a local path instead:

```bash
git clone https://github.com/nweii/mcp-server-kit.git
bun add ./mcp-server-kit zod@^4
```

The kit includes Express and the stable split MCP TypeScript SDK v2 server packages. The install commands also add Zod v4 for your tool schemas.

## Quickstart

Assemble a server from the factory, register your tools, and start it. The example below is the fixture server shipped in this repo (`fixture/server.ts`).

```ts
import type { RequestHandler } from 'express';
import { z } from 'zod/v4';
import { createApp, startServer, jsonResult, errorResult } from 'mcp-server-kit';

// Your auth seam. This stub accepts a single static bearer; swap in a real check.
const bearer: RequestHandler = (req, res, next) => {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (token !== process.env.TOKEN) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
};

const app = createApp({
  name: 'my-mcp',
  version: '1.0.0',
  authMiddleware: bearer,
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

startServer({ app, port: 3000 });
```

Run the fixture directly:

```bash
bun run fixture/server.ts
```

## What the factory gives you

`createApp(options)` returns an Express app with:

- **CORS** — allows any origin by default; pass `corsOrigins: ['https://…']` to restrict. Disallowed preflights and `/mcp` requests carrying a disallowed Origin are rejected with 403; Origin-less non-browser clients continue normally. CORS does not authenticate remote MCP clients.
- **Request logging** — one line per request with client IP, method, path, status, and duration. Suppressed when `testMode: true`.
- **`GET /health`** — returns `404` when no `healthToken` is configured, `401` on a missing or wrong bearer, and `200 { ok, version, uptime_seconds }` on a valid one. Pass an optional `healthProbe` (an async liveness check); if it throws, health responds `503 { ok: false, … }`.
- **`/mcp`** — `POST` serves MCP `2026-07-28` and legacy 2025-era stateless HTTP through one `createMcpHandler` factory, with a fresh `McpServer` built from your `registerTools` for every request and guarded by your `authMiddleware`. `GET` and `DELETE` return `405` (no standalone SSE, no session to delete in stateless mode).
- **Tool annotations** — a tool registered with `readOnlyHint: true` and no `destructiveHint` is listed with `destructiveHint: false`. The spec defaults `destructiveHint` to true, and some clients read it without checking `readOnlyHint`, so they label such tools as able to delete data. An explicit `destructiveHint` is kept. `withAnnotationDefaults` exposes the same rule.

### Options

| Option | Type | Notes |
| --- | --- | --- |
| `name` | `string` | MCP server display name. |
| `version` | `string` | Reported in MCP server info and the health body. |
| `registerTools` | `(server, caller) => void \| Promise<void>` | Registers tools onto each per-request `McpServer`. `caller` is the client making the request (see [Know who is calling](#know-who-is-calling)), or `undefined` when `/mcp` is guarded by `authMiddleware`. |
| `auth` | `Auth?` | The auth module from `createAuth`; mounts its OAuth routes and guards `/mcp`. Provide this or `authMiddleware`. |
| `authMiddleware` | `express.RequestHandler?` | A bare middleware guarding `/mcp`, as an alternative to `auth`. Ignored when `auth` is set. |
| `healthToken` | `string?` | Bearer for `/health`; omit to return `404`. |
| `corsOrigins` | `string[] \| null?` | Allowed origins; omit or `null` for `*`. |
| `healthProbe` | `() => void \| Promise<void>?` | Optional liveness check; throwing yields `503`. |
| `maxToolInputElements` | `number?` | Most array elements plus object members a `tools/call` `arguments` payload may hold; a larger payload gets a tool result with `isError: true` and the tool handler never runs. Defaults to `10000`; `Infinity` disables the limit. |
| `testMode` | `boolean?` | Suppresses per-request console logging. |

## Result helpers

Tool handlers return one of three shapes so the MCP `CallToolResult` is built once:

- `textResult(text)` — a single text block.
- `jsonResult(data, { structured? })` — pretty-printed JSON as text, plus `structuredContent` by default (arrays wrapped as `{ items }`, primitives omitted). Pass `{ structured: false }` for text only.
- `errorResult(err)` — an `isError: true` result carrying `err.message` (or `String(err)`).

## Auth module

`createAuth(config)` creates an OAuth 2.1 authorization server for an MCP server. It provides discovery documents, an authorization-code flow with PKCE, file-persisted opaque access tokens, and bearer middleware for `/mcp`. Pass the returned value to `createApp` as `auth`; the factory mounts its routes and uses its middleware.

The module wraps the MCP TypeScript SDK's `mcpAuthRouter` and `requireBearerAuth`. The SDK handles the OAuth wire surface; the kit supplies the approval page, client policy, and persisted token store. Each `createAuth` call has its own configuration and state.

### Choose a client model

| Client model | Configure | Use when |
| --- | --- | --- |
| Pre-registered OAuth client | `clientId` and `allowedRedirectUris` | You know the MCP client identifier and callback URI ahead of time. |
| Dynamic Client Registration (DCR) | `dynamicClientRegistration` | The client can register its own public OAuth client, such as ChatGPT desktop or Codex. |
| Static bearer | `staticBearerToken` | A client can send a shared `Authorization` header but cannot use OAuth. |

Configure `clientId`, `dynamicClientRegistration`, or both; `createAuth` refuses to start with neither. A request is accepted when its bearer token came from a valid OAuth flow or matches `staticBearerToken`.

### Start with a pre-registered client

Use this path when a client lets you supply its OAuth client ID and redirect URI. `clientId` and `allowedRedirectUris` describe that one known client.

```ts
import { createApp, createAuth, startServer } from 'mcp-server-kit';

const port = parseInt(process.env.PORT ?? '3000', 10);

const auth = createAuth({
  baseUrl: process.env.MCP_BASE_URL ?? `http://localhost:${port}`,
  clientId: process.env.MCP_CLIENT_ID!,
  displayName: 'my-mcp',
  tokenStorePath: process.env.TOKEN_STORE_PATH ?? './tokens.json',
  approvalPassword: process.env.APPROVAL_PASSWORD, // enables the password gate
});

const app = createApp({
  name: 'my-mcp',
  version: '1.0.0',
  auth,
  registerTools() {
    // Register MCP tools here.
  },
});

// Persist issued tokens on clean shutdown so clients survive a restart.
startServer({ app, port, onShutdown: () => auth.saveTokens() });
```

The kit takes resolved values, not env-var names. Map your own environment at the call site.

### Use dynamic client registration when the client chooses its own ID

Dynamic Client Registration (DCR) lets an MCP client create its own public OAuth client at runtime, so a client you never configured — ChatGPT desktop, Codex — can connect with no per-client server change. It is disabled by default. Enable it by passing `dynamicClientRegistration`; pass `{}` for standard open registration.

DCR requires `approvalPassword`. With open registration that password is the gate: it is what stops a self-registered public client from gaining access. A static client secret cannot substitute (public clients do not present one), and `approvalOpen` is not enough either (it delegates the gate to a proxy the self-registering client may not pass through).

```ts
const auth = createAuth({
  baseUrl: 'https://mcp.example.com',
  displayName: 'my-mcp',
  tokenStorePath: './tokens.json',
  approvalPassword: process.env.APPROVAL_PASSWORD,
  dynamicClientRegistration: {}, // open registration; the approval password is the gate
});
```

Without `clientId`, registered clients are the only OAuth clients. Add `clientId` to also accept one pre-registered client beside them. `clientSecret` and `allowedRedirectUris` describe that pre-registered client, so they require `clientId`.

When enabled, the SDK publishes `/register` in authorization-server metadata. It accepts only public clients (`token_endpoint_auth_method: 'none'`) using the authorization-code grant and `code` response type. By default a client's own declared redirect URIs are accepted (plaintext `http` is refused except on loopback), and the SDK matches them exactly against that client at `/authorize` — the per-client validation OAuth 2.1 requires. This is how DCR is meant to work: the operator does not maintain a list of clients' callback URLs.

Optionally, restrict which redirects may register with `allowedRedirectUris`. Each entry is an exact redirect URI, a loopback URI (any port may vary, for native clients), or a host-scoped `https://host/*` pattern that accepts any path on that origin — useful when a provider's callback path is ephemeral (e.g. ChatGPT mints a per-connector id). Prefer host-scoping over exact paths for such providers; a bare exact URI would need updating whenever the client re-registers.

```ts
// Optional hardening — only if you want a closed server:
dynamicClientRegistration: {
  allowedRedirectUris: ['https://chatgpt.com/*', 'com.example.mcp:/oauth/callback'],
}
```

Registration creates client metadata only. It never issues an authorization code or access token. A registered client still goes through the same approval page and password gate, and its client metadata and issued-token binding are stored beside the hashed `sha256(token) → expiry` entries in `tokenStorePath`.

ChatGPT desktop and Codex can use this route because they can discover `/register` and complete OAuth. Hosted connectors can have separate registration requirements; this kit supports pre-registered OAuth and DCR, not Client ID Metadata Documents. See the [Apps SDK authentication guide](https://developers.openai.com/apps-sdk/build/auth) when you are configuring a hosted connector.

### Use static bearer only for a client without OAuth

`staticBearerToken` accepts one fixed bearer token on `/mcp` in addition to tokens issued by OAuth. It is useful for a client that can send an `Authorization` header but cannot complete OAuth. Treat it like a password: keep it out of source control, store it in the client and server's secret storage, and rotate it when that client loses access.

Static bearer does not replace the approval guard. OAuth-capable clients should use the OAuth flow instead, especially when DCR is available.

Requests using the static bearer report the client id `STATIC_BEARER_CLIENT_ID` (`static-bearer`), never the pre-registered client's id, so logs and per-client rules can tell them apart.

### Know who is calling

Every `/mcp` request runs as its caller: the client behind the bearer token. `registerTools` receives it as its second argument, and `currentCaller()` returns it anywhere during the request, including inside tool handlers and the code they call. Outside a request it returns `undefined`.

| Field | Notes |
| --- | --- |
| `clientId` | The pre-registered client's id, a registered client's generated id, or `static-bearer`. Behind Access, the client Access registered for the connection, or the user's email for a request without one. |
| `clientName` | The name a registered client declared for itself. Self-asserted, so show it to people but don't base decisions on it. |
| `kind` | `'static'` (pre-registered client), `'dynamic'` (registered through DCR), `'bearer'` (static bearer token) or `'access'` (signed in through Cloudflare Access). |
| `email`, `userId` | Behind Access only: the signed-in user's email and the stable id Access assigns them. |
| `scopes` | The scopes the connection was granted. |

Because registration runs per request, the tool set can differ by caller. `runAsCaller(caller, fn)` runs `fn` as a given caller, for tests that exercise per-caller behavior without an HTTP round trip.

### Managing registered clients

`createAuth` returns management methods for use behind your own administration surface. The kit does not expose an HTTP administration route. `listDynamicClients()` returns registered public clients. `revokeDynamicClient(clientId)` permanently removes one registration and every access token issued to it. `clearDynamicClients()` does the same for every DCR registration. If the token store cannot be updated, either revocation method throws and leaves the in-memory registration and tokens intact.

```ts
const clients = auth.listDynamicClients();

const result = auth.revokeDynamicClient(clients[0].client_id);
// { removed: true, revokedTokenCount: 3 }

const cleared = auth.clearDynamicClients();
// { removedClientCount: 4, revokedTokenCount: 12 }
```

Disabling `dynamicClientRegistration` rejects DCR registrations and their existing credentials without deleting them. Re-enable it to accept still-registered clients again. Use revocation when access must stay removed; management methods remain available while DCR is disabled.

### The approval guard

`/authorize` is always reachable, so `createAuth` refuses to construct unless one of three guards is configured, and throws otherwise. Pick the one that matches your deployment.

The password gate is the standard built-in approval path. Set `approvalPassword` when the service protects `/authorize` itself. If an external gateway such as Cloudflare Access or an authenticated reverse proxy protects `/authorize`, select that boundary explicitly with `approvalOpen: true`.

| Configuration | Set | Behavior |
| --- | --- | --- |
| Password gate | `approvalPassword` | Standard built-in path. The approval page shows a password field; a code is issued only when the correct password is posted. |
| Explicit external guard | `approvalOpen: true` | Click-to-approve with no password or secret; declares that an external gateway (reverse proxy, zero-trust layer) already guards `/authorize`. |
| Client-secret guard | `clientSecret` (no password) | The approval page is click-to-approve, but token exchange requires the secret via `client_secret_post`, so a code alone is useless. |

### Let people choose each connection's access

Declare `scopes` to let the person approving a connection grant or withhold permissions for it. Each offered scope is a checkbox on the approval page, ticked by default, so approving without changes keeps full access. Scopes left unticked are withheld from that connection's token for its lifetime, and each request reports what was granted in `caller.scopes`. Your tools decide what each scope allows.

```ts
const auth = createAuth({
  // …
  scopesPrompt: 'Every connection can read your notes. Also allow this one to:',
  scopes: [
    { id: 'notes:write', label: 'Edit notes', hint: 'Create, edit and delete notes.' },
    { id: 'app:control', label: 'Control the app', offered: () => appControlEnabled() },
  ],
});
```

Write each label as what the box adds beyond what every connection can already do, and use `scopesPrompt` to say what that baseline is. "Edit notes" under "Every connection can read your notes" is clear; "Allow commands" on a server whose whole purpose is commands is not.

How grants behave:

- A connection holds only the boxes ticked when it was approved. `offered` hides a checkbox while your app has that capability switched off, and a hidden box is withheld: switching the capability on later reaches a connection only once the person connects again and ticks it. Base `offered` on your app's settings rather than on conditions that come and go, so a box isn't missing by chance when someone approves.
- A scope you add later is withheld from connections approved before it existed. Tokens issued before you declared any scopes hold every scope, so declaring scopes never takes access away from an existing connection.
- If a client asks for declared scopes in its authorization request, the page starts with only those ticked. Undeclared scopes in a request are ignored and are never granted.
- To change a connection's access, the person connects again and approves with different choices.
- Requests using `staticBearerToken` get `staticBearerScopes`, or every declared scope when that is unset.

### OAuth details to know

The SDK sets the OAuth endpoint paths. The token endpoint is `/token`, not `/oauth/token`; discovery is served at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`.

Two SDK metadata details are fixed upstream:

- **Client secret vs. advertised auth methods.** When `clientSecret` is set, the token endpoint enforces it (a code cannot be exchanged without the matching secret). The SDK's discovery document still advertises `token_endpoint_auth_methods_supported: ['client_secret_post', 'none']` — the `none` method cannot be removed via configuration in this SDK version. Clients that read discovery and try `none` are rejected at the token endpoint with `invalid_client`. This mismatch is cosmetic (discovery over-advertises), not a security gap.
- **Refresh tokens.** The SDK's discovery always lists `refresh_token` in `grant_types_supported`. This server does not issue or accept refresh tokens (tokens live 30 days; clients re-authorize). A refresh-token request is rejected cleanly with `400 invalid_grant` rather than failing as a server error.

### Config

| Field | Type | Notes |
| --- | --- | --- |
| `baseUrl` | `string` | Public base URL, baked into the discovery documents and the `WWW-Authenticate` hint at construction (the SDK resolves it once, not live per request). |
| `clientId` | `string?` | The one pre-registered OAuth client ID. Optional when `dynamicClientRegistration` is set; at least one of the two is required. |
| `displayName` | `string` | Shown on the approval page ("Authorize \<displayName>") and as the protected-resource name. |
| `tokenStorePath` | `string` | File the hashed issued tokens persist to; read at construction (unless `testMode`), migrating any legacy raw tokens to SHA-256 hashes, and rewritten on each issuance and `saveTokens()`. |
| `clientSecret` | `string?` | Enables the client-secret guard (see above). Requires `clientId`. |
| `allowedRedirectUris` | `string[]?` | Redirect URIs for the pre-registered client only. Requires `clientId`. Defaults to `DEFAULT_ALLOWED_REDIRECT_URIS`. |
| `dynamicClientRegistration` | `{ allowedRedirectUris?: string[] }?` | Enables public-client DCR at `/register`; requires `approvalPassword`. Pass `{}` for open registration (clients' own declared redirects, matched per-client at `/authorize`). Set `allowedRedirectUris` only to restrict which redirects may register — exact, loopback (any port), or host-scoped `https://host/*`. |
| `staticBearerToken` | `string?` | A fixed bearer accepted on `/mcp` in addition to issued OAuth tokens. Use only for clients that cannot use OAuth. |
| `approvalPassword` | `string?` | Enables the password gate. |
| `approvalOpen` | `boolean?` | Declares `/authorize` externally guarded. |
| `approvalPrompt` | `string?` | Body text on the approval page. |
| `scopes` | `ScopeDefinition[]?` | Permissions offered as checkboxes on the approval page: `{ id, label, hint?, offered? }`. See [Let people choose each connection's access](#let-people-choose-each-connections-access). |
| `scopesPrompt` | `string?` | Line above the checkboxes. Defaults to "Also allow this connection to:". |
| `staticBearerScopes` | `string[]?` | Scopes granted to `staticBearerToken` requests. Defaults to every declared scope. |
| `testMode` | `boolean?` | Skips the disk load at construction and enables `seedTestToken()`, which seeds a pre-registered client token and so needs `clientId`. |
| `disableRateLimit` | `boolean?` | Turns off the SDK's per-endpoint rate limiting (on by default). |

The returned `Auth` exposes `authMiddleware`, `routes`, `saveTokens()`, `listDynamicClients()`, `revokeDynamicClient()`, `clearDynamicClients()`, and `seedTestToken()` (test-mode only).

## Behind Cloudflare Access

`createAccessAuth(config)` returns middleware for `createApp`'s `authMiddleware`, for a server behind a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) application with [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) turned on. Access becomes the OAuth server: it registers MCP clients, signs the user in, issues and refreshes tokens, and applies your Access policies. The MCP server keeps no token store, approval page, or password.

On each request Access lets through, it replaces the client's token with a signed JWT in the `Cf-Access-Jwt-Assertion` header. The middleware verifies that JWT's RS256 signature against the team's published keys, its issuer, its audience tag, and its expiry, then runs the request as an `'access'` caller (see [Know who is calling](#know-who-is-calling)). A request with a missing or invalid JWT gets `403`: it did not come through Access, so the middleware never answers with an OAuth challenge of its own.

```ts
import { createAccessAuth, createApp, startServer } from 'mcp-server-kit';

const app = createApp({
  name: 'my-mcp',
  version: '1.0.0',
  authMiddleware: createAccessAuth({
    teamDomain: 'myteam.cloudflareaccess.com',
    audience: process.env.ACCESS_AUD!, // the application's audience (AUD) tag
    scopes: ['notes:write'],           // what every signed-in user holds; defaults to none
  }),
  registerTools(server, caller) {
    // caller.email is the signed-in user; caller.clientId is their connection.
  },
});

startServer({ app, port: 3000 });
```

Set up the Access application to cover the whole hostname, with Managed OAuth on, dynamic client registration allowed for your clients' redirect URIs (for claude.ai, `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`), a short access token lifetime, and a longer grant session duration. Revoke a connection from the Access dashboard.

Things to know:

- **Scopes are per server, not per connection.** Access grants no scopes, so `scopes` applies to every signed-in user. A server that offered per-connection choices on the kit's approval page moves them to server configuration.
- **Other routes on the host are behind Access too.** A settings page served by the same app is protected by the same policy without code of its own. `/health` keeps its own bearer token, so an uptime monitor needs an Access service token or a bypass policy on `/health`.
- **Keys are cached.** The team's signing keys are fetched on first use and refetched when a token names an unknown key, at most once a minute.
- **Service tokens are refused.** A JWT without an email is a machine, not a person, so it has no caller identity here.

## Audit logging

`createAuditLog(config)` returns an opt-in JSONL audit trail for tool calls and feedback. Its `registerLogged` wrapper times each tool handler and records its outcome. It supports two modes:

- **`'summary'` (default)** is a debugging and tool-design log for trusted environments. It writes `tool-calls.jsonl` (timestamp, tool name, summarized arguments, outcome, duration, and error text) and `feedback.jsonl` under `logDir`.
- **`'metadata'`** is an operational audit log that keeps tool inputs, error text, and feedback prose off disk.

Records written during an `/mcp` request also carry `client` (the caller's client id) and, when the client declared one, `client_name`.

```ts
import { createAuditLog } from 'mcp-server-kit';

const { registerLogged, logFeedback, isLoggingEnabled } = createAuditLog({
  logDir: process.env.LOG_DIR ?? './logs',
  // Argument names whose values may carry user content; redacted at any depth, keeping the shape.
  redactedFields: ['content', 'value'],
  enabled: () => process.env.LOG_ENABLED !== 'false',
  suppressWrites: () => process.env.NODE_ENV === 'test',
});

// In your registerTools function, register a tool through the wrapper instead of server.registerTool:
registerLogged(server, 'my_tool', def, async (args) => jsonResult(await doWork(args)));
```

In summary mode, argument summarization keeps logs small. Strings over 80 characters become a `<str:Nchars>` marker. Any field named in `redactedFields` becomes `<redacted:…>` regardless of type or depth. Short strings are retained unless their field name is redacted, so include every argument name that can carry user content or a secret.

By default in summary mode, tool error text (from both `isError` results and thrown errors) is persisted unredacted, and the JSONL files are append-only with no built-in rotation. Pass `sanitizeError` to trim or drop error text in summary mode, or set `mode: 'metadata'` when no tool inputs, error text, or feedback should reach disk. Do not rely on `redactedFields` alone as a privacy boundary in summary mode.

### Metadata mode

Set `mode: 'metadata'` to keep caller attribution and outcomes while leaving tool inputs out of the audit log.

- **Keeps** the timestamp (`ts`), tool name (`tool`), success flag (`ok`), and duration in milliseconds (`duration_ms`). When caller information is available, it also keeps the client ID (`client`) and any client-declared name (`client_name`). For a Cloudflare Access request without a Managed OAuth client, `client` contains the signed-in user's email.
- **Omits** tool argument keys and values and all tool error text, including messages from thrown errors and `isError` results. This applies to both `registerLogged` and direct `logToolCall` calls. Calls to `logFeedback` skip writing feedback records.

### Config

| Field | Type | Notes |
| --- | --- | --- |
| `logDir` | `string` | Directory the JSONL files are written to; created lazily on the first write. |
| `mode` | `'summary' \| 'metadata'?` | Detail level for written records. `'summary'` (default) logs summarized arguments, error text, and feedback. `'metadata'` omits `args` (keys and values), omits `error`, and skips `feedback.jsonl` writes. |
| `redactedFields` | `Iterable<string>?` | Argument names whose values are always redacted, matched by exact key at any depth. Applies in `'summary'` mode and `summarizeArgs()`; unused for written records in `'metadata'` mode. Default: redact nothing. |
| `sanitizeError` | `(error: string, ctx: { tool: string }) => string \| undefined` | Optional filter for error text in `'summary'` mode, applied to both `registerLogged` and direct `logToolCall`. Returning `undefined` or `''` (or throwing) omits `error`. Ignored in `'metadata'` mode. Default: persist error text verbatim. |
| `toolCallsFile` | `string?` | Filename for tool-call records. Default `tool-calls.jsonl`. |
| `feedbackFile` | `string?` | Filename for feedback records. Default `feedback.jsonl`. |
| `enabled` | `() => boolean?` | Evaluated live on each call; when it returns false nothing is written and `isLoggingEnabled()` reports false. Default: on. |
| `suppressWrites` | `() => boolean?` | Evaluated live; when true, records are summarized but never written (for test runs). Default: off. |

Use the boolean returned by `logFeedback(entry)` to acknowledge a report. It returns true after the append succeeds and false when writes are disabled, suppressed, or fail.

The returned `AuditLogger` exposes `registerLogged`, `logToolCall`, `logFeedback`, `summarizeArgs`, and `isLoggingEnabled`.

## Process helpers

`startServer({ app, port, host?, onListen?, onShutdown? })` starts listening and registers `SIGTERM`/`SIGINT` handlers that run `onShutdown` (persist state here) before exiting, so a container restart doesn't drop in-memory data.

## Development

```bash
bun install
bun test
bun run typecheck
bun run audit
```

The suite assembles the fixture server and exercises it over HTTP: the health contract, `/mcp` method gating and tool listing, CORS behavior, the result-helper shapes observable through the fixture's `echo` tool, the full auth contract (discovery, the PKCE flow, all three approval-gate configurations, static bearer, and error shapes), token persistence across a spawned-process restart, and the audit-logging module's summarization, record shapes, gates, and `registerLogged` wrapper.

## AI disclosure

This kit grew out of consolidating repeated server plumbing across the maintainer's custom MCP servers. AI assisted with that consolidation and the resulting code and documentation, which the maintainer reviewed and tested.

## License

MIT. See [LICENSE](LICENSE).
