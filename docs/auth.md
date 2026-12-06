# Authentication (OAuth 2.1)

`createAuth(config)` creates an OAuth 2.1 authorization server for an MCP server. It provides discovery documents, an authorization-code flow with PKCE, an HTML approval page, file-persisted opaque access token hashes, and bearer middleware for `/mcp`. Pass the returned `Auth` object to `createApp` as `auth` so `createApp` mounts its routes and guards `/mcp`.

The module wraps the MCP TypeScript SDK's `mcpAuthRouter` and `requireBearerAuth`. The SDK handles the OAuth protocol endpoints, while the kit supplies the approval page, client registration policy, and persisted token store. Each `createAuth` call holds its own configuration and state with no module-level singleton.

## Choose a client model

Pick one or more client models to match how your MCP clients authenticate:

| Client model | Configure | Use when |
| --- | --- | --- |
| Pre-registered OAuth client | `clientId` and `allowedRedirectUris` | You know the MCP client identifier and callback URI ahead of time. |
| Dynamic Client Registration (DCR) | `dynamicClientRegistration` | The client registers its own public OAuth client at runtime, such as ChatGPT desktop or Codex. |
| Static bearer | `staticBearerToken` | A client can send a fixed `Authorization` header but cannot complete OAuth. |

Configure `clientId`, `dynamicClientRegistration`, or both. `createAuth` throws at startup when neither is set. Requests to `/mcp` succeed when their bearer token came from a valid OAuth flow or matches `staticBearerToken`.

## Start with a pre-registered client

Use this path when a client lets you supply its OAuth client ID and redirect URI. `clientId` and `allowedRedirectUris` describe that single pre-registered client.

```ts
import { createApp, createAuth, startServer } from 'mcp-server-kit';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);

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

`createAuth` accepts resolved configuration values directly, so read and map environment variables at your call site.

## Use dynamic client registration

Dynamic Client Registration (DCR) lets an MCP client create its own public OAuth client at runtime, so clients such as ChatGPT desktop and Codex can connect without per-client server configuration. DCR is disabled by default. Enable it by passing `dynamicClientRegistration`, using `{}` for open registration.

DCR requires `approvalPassword`. With open registration, that password is the gate that stops a self-registered public client from gaining access. A `clientSecret` cannot substitute because public clients do not present a secret, and `approvalOpen` cannot substitute because a self-registering client might not pass through an external proxy.

```ts
const auth = createAuth({
  baseUrl: 'https://mcp.example.com',
  displayName: 'my-mcp',
  tokenStorePath: './tokens.json',
  approvalPassword: process.env.APPROVAL_PASSWORD,
  dynamicClientRegistration: {}, // open registration; the approval password is the gate
});
```

Without `clientId`, dynamically registered clients are the only OAuth clients. Add `clientId` alongside `dynamicClientRegistration` to accept one pre-registered client as well. Because `clientSecret` and `allowedRedirectUris` configure that pre-registered client, both options require `clientId`.

When DCR is enabled, the SDK advertises `/register` in authorization-server metadata. `/register` accepts only public clients (`token_endpoint_auth_method: 'none'`) requesting the `code` response type and the `authorization_code` grant (optionally alongside `refresh_token`). By default, each client's declared redirect URIs are accepted unless they use plaintext `http` on a non-loopback host, and the SDK matches them exactly at `/authorize` as OAuth 2.1 requires.

To restrict which redirect URIs may register, set `dynamicClientRegistration.allowedRedirectUris`. Each entry may be an exact redirect URI, a loopback URI whose port may vary for native clients, or a host-scoped `https://host/*` pattern that matches any path on that origin. Use host-scoped patterns for providers that generate an ephemeral callback path per connector, such as ChatGPT, because an exact path breaks when the client re-registers.

```ts
// Optional restriction for a closed server:
dynamicClientRegistration: {
  allowedRedirectUris: ['https://chatgpt.com/*', 'com.example.mcp:/oauth/callback'],
}
```

Registration stores client metadata only and never issues an authorization code or access token. A registered client still goes through the approval page and password gate. Its registration metadata and issued-token binding are persisted in `tokenStorePath` alongside the `sha256(token)` expiry entries, written atomically with file mode `0600`.

ChatGPT desktop and Codex can use DCR because they discover `/register` and complete OAuth. Hosted connectors may require separate registration flows. This kit supports pre-registered OAuth and DCR, whereas Client ID Metadata Documents are unsupported. See the [Apps SDK authentication guide](https://developers.openai.com/apps-sdk/build/auth) when configuring a hosted connector.

## Use static bearer for clients without OAuth

`staticBearerToken` accepts one fixed bearer token on `/mcp` in addition to tokens issued by OAuth. Use it only for a client that can send an `Authorization` header and cannot complete OAuth. Keep the token out of source control, store it in secret storage on both client and server, and rotate it when that client loses access.

`staticBearerToken` does not satisfy the approval guard. Prefer the OAuth flow for OAuth-capable clients, especially when DCR is enabled.

Requests authenticated with `staticBearerToken` report the client ID `STATIC_BEARER_CLIENT_ID` (`static-bearer`) instead of any pre-registered client ID, so logs and per-client rules can distinguish them.

## Know who is calling

Every `/mcp` request runs in the context of its verified caller. `registerTools` receives the caller as its second argument, and `currentCaller()` returns it anywhere during the request, including inside tool handlers and helper functions they call. Outside a request, or when `/mcp` is guarded by custom `authMiddleware` other than `createAccessAuth`, `currentCaller()` returns `undefined`.

| Field | Notes |
| --- | --- |
| `clientId` | The pre-registered client ID, a dynamically registered client's generated ID, or `static-bearer`. Behind Cloudflare Access, the client Access registered for the connection, or the user's email when the request has no OAuth client. |
| `clientName` | The name a dynamically registered client declared for itself. Because it is self-asserted, display it to people and avoid using it for access decisions. |
| `kind` | `'static'` (pre-registered client), `'dynamic'` (DCR client), `'bearer'` (static bearer token), or `'access'` (signed in through Cloudflare Access). |
| `email`, `userId` | Present only behind Cloudflare Access. Holds the signed-in user's email and the stable `sub` ID Access assigns them. |
| `scopes` | The scopes granted to this connection. |

Because tool registration runs on every request, you can expose different tools per caller. `runAsCaller(caller, fn)` runs `fn` under a given caller so tests can exercise per-caller logic without an HTTP round trip.

## Manage registered clients

`createAuth` returns methods for managing DCR clients from your own administration layer. The kit exposes no HTTP administration endpoints.

- **`listDynamicClients()`.** Returns clones of all registered public clients.
- **`revokeDynamicClient(clientId)`.** Permanently removes one registration and every access token issued to it, returning `{ removed, revokedTokenCount }`.
- **`clearDynamicClients()`.** Permanently removes every DCR registration and all tokens issued to them, returning `{ removedClientCount, revokedTokenCount }`.

If the updated token store cannot be written to disk, `revokeDynamicClient` and `clearDynamicClients` throw and leave the in-memory registrations and tokens unchanged.

```ts
const clients = auth.listDynamicClients();

const result = auth.revokeDynamicClient(clients[0].client_id);
// { removed: true, revokedTokenCount: 3 }

const cleared = auth.clearDynamicClients();
// { removedClientCount: 4, revokedTokenCount: 12 }
```

Disabling `dynamicClientRegistration` causes the server to reject DCR registrations and their existing tokens without deleting them from disk. Re-enabling it accepts still-registered clients again. Use the revocation methods when access must remain removed. All management methods stay available while DCR is disabled.

## Choose an approval guard

Because `/authorize` is reachable over HTTP, `createAuth` throws at startup unless one of three guards is configured:

| Configuration | Set | Behavior |
| --- | --- | --- |
| Password gate | `approvalPassword` | Built-in default. The approval page displays a password field and issues a code only when the matching password is submitted. |
| Explicit external guard | `approvalOpen: true` | Click-to-approve with no password or client secret. Declares that an external gateway such as Cloudflare Access or an authenticated reverse proxy already guards `/authorize`. Logs a startup security warning when `approvalPassword` is absent. |
| Client-secret guard | `clientSecret` without `approvalPassword` | Click-to-approve at `/authorize`, while token exchange requires the matching secret via `client_secret_post` so an authorization code alone cannot mint a token. |

Set `approvalPassword` whenever the server guards `/authorize` itself.

## Let people choose each connection's access

Declare `scopes` to let the person approving a connection grant or withhold specific permissions. Each offered scope appears as a checked box on the approval page, so approving without changes keeps full access. Unchecked scopes are withheld from that connection's token for its lifetime, and each request reports granted scopes in `caller.scopes`. Your tool code decides what each scope allows.

```ts
const auth = createAuth({
  // ...
  scopesPrompt: 'Every connection can read your notes. Also allow this one to:',
  scopes: [
    { id: 'notes:write', label: 'Edit notes', hint: 'Create, edit and delete notes.' },
    { id: 'app:control', label: 'Control the app', offered: () => appControlEnabled() },
  ],
});
```

Write each scope label as what the checkbox adds beyond baseline access, and use `scopesPrompt` to state that baseline clearly.

Scope grants follow five rules:

- A connection holds only the checkboxes ticked when it was approved. `offered` hides a checkbox while your app has that capability disabled, and a hidden checkbox is withheld. Base `offered` on app settings rather than transient conditions so a checkbox does not disappear unexpectedly during approval.
- A scope added after a connection was approved stays withheld from that older connection. Tokens issued before your server declared any scopes hold every declared scope, so introducing scopes preserves existing connections.
- When a client requests declared scopes in its authorization URL, the approval page starts with only those scopes ticked. Undeclared scopes in the request are ignored and never granted.
- To change a connection's granted scopes, the user connects again and approves with new choices.
- Requests using `staticBearerToken` receive `staticBearerScopes`, or every declared scope when `staticBearerScopes` is omitted.

## OAuth endpoint and SDK details

The MCP TypeScript SDK sets the OAuth endpoint paths: `/token` for token exchange, `/authorize` for approval, `/register` when DCR is enabled, `/.well-known/oauth-authorization-server` for authorization-server metadata, and `/.well-known/oauth-protected-resource` for protected-resource metadata.

Two upstream SDK metadata behaviors are fixed in this SDK version:

- **Client secret and advertised auth methods.** When `clientSecret` is set, `/token` enforces it so an authorization code cannot be exchanged without the matching secret. The SDK's discovery document still advertises `token_endpoint_auth_methods_supported: ['client_secret_post', 'none']` because `none` cannot be removed through configuration. Clients that attempt `none` are rejected at `/token` with `invalid_client`.
- **Refresh tokens.** Discovery always lists `refresh_token` in `grant_types_supported`. This server issues 30-day access tokens and never issues or accepts refresh tokens, so clients re-authorize when a token expires. Any refresh-token request is rejected with `400 invalid_grant`.

## createAuth options

| Option | Type | Notes |
| --- | --- | --- |
| `baseUrl` | `string` | Public base URL baked into discovery documents and the `WWW-Authenticate` hint at construction. |
| `clientId` | `string?` | Pre-registered OAuth client ID. Optional when `dynamicClientRegistration` is set, and at least one of the two is required. |
| `displayName` | `string` | Shown in the approval page title (`Authorize <displayName>`) and as the protected-resource name. |
| `tokenStorePath` | `string` | File storing hashed issued tokens, granted scopes, and DCR client metadata (`0600`). Read at construction unless `testMode` is true, migrating any legacy raw tokens to SHA-256 hashes, and rewritten atomically on token issuance, DCR registration or revocation, and `saveTokens()`. |
| `clientSecret` | `string?` | Enables the client-secret guard for the pre-registered client. Requires `clientId`. |
| `allowedRedirectUris` | `string[]?` | Allowed redirect URIs for the pre-registered client only. Requires `clientId`. Defaults to `DEFAULT_ALLOWED_REDIRECT_URIS` (Claude.ai, ChatGPT connectors, Cursor, and Poke). |
| `dynamicClientRegistration` | `{ allowedRedirectUris?: string[] }?` | Enables public-client DCR at `/register`. Requires `approvalPassword`. Pass `{}` for open registration, or set `allowedRedirectUris` with exact, loopback (any port), or `https://host/*` patterns. |
| `staticBearerToken` | `string?` | Fixed bearer token accepted on `/mcp` in addition to OAuth tokens. Use only for clients without OAuth support. |
| `approvalPassword` | `string?` | Enables the password gate on `/authorize`. |
| `approvalOpen` | `boolean?` | Declares `/authorize` externally guarded. |
| `approvalPrompt` | `string?` | Body text displayed on the approval page. |
| `scopes` | `ScopeDefinition[]?` | Permissions offered as checkboxes on the approval page: `{ id, label, hint?, offered? }`. |
| `scopesPrompt` | `string?` | Legend text above the scope checkboxes. Defaults to `Also allow this connection to:`. |
| `staticBearerScopes` | `string[]?` | Scopes granted to `staticBearerToken` requests. Defaults to every declared scope. |
| `testMode` | `boolean?` | Skips loading `tokenStorePath` at construction and enables `seedTestToken()` (which requires `clientId`). |
| `disableRateLimit` | `boolean?` | Disables the SDK's per-endpoint rate limiting, which is enabled by default. |

The returned `Auth` object exposes `authMiddleware`, `routes`, `saveTokens()`, `listDynamicClients()`, `revokeDynamicClient()`, `clearDynamicClients()`, and `seedTestToken()` (available only when `testMode` is true).
