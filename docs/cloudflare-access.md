# Cloudflare Access

`createAccessAuth(config)` returns Express middleware for `createApp`'s `authMiddleware` option when your server runs behind a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) application with [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) enabled. Cloudflare Access handles client registration, user sign-in, token issuance and refresh, and Access policies, so the MCP server keeps no token store, approval page, or approval password.

## How verification works

On every request that Cloudflare Access lets through, Access forwards a signed JWT in the `Cf-Access-Jwt-Assertion` header (exported as `ACCESS_JWT_HEADER`).

`createAccessAuth` checks five things before passing the request to `/mcp`:

1. The JWT header uses `RS256` and carries a `kid` matching one of your team's published keys.
2. The RSA-SHA256 signature verifies against that key.
3. `iss` matches your team domain and `aud` contains your Access application's audience tag.
4. `exp` and optional `nbf` are valid within a 60-second clock-skew tolerance.
5. A non-empty `email` string identifies a signed-in user. Otherwise, `common_name` must be a string that exactly matches a Client ID in `serviceTokens`.

Verified requests run as an `'access'` caller (see [Know who is calling](auth.md#know-who-is-calling)). Requests that fail any check receive `403` with `{ error: 'forbidden', error_description: 'Request did not come through Cloudflare Access' }` and no OAuth challenge, because Cloudflare Access owns sign-in.

**Outbound network access.** `createAccessAuth` fetches your team's public JWK set over HTTPS from `https://<teamDomain>/cdn-cgi/access/certs` on first use and caches the keys in memory. When a token names an unknown `kid`, the middleware refetches keys at most once per minute. This key fetch is the only outbound network call in `mcp-server-kit`.

## Configure createAccessAuth

Pass the middleware to `createApp` as `authMiddleware`:

```ts
import { createAccessAuth, createApp, startServer } from 'mcp-server-kit';

const app = createApp({
  name: 'my-mcp',
  version: '1.0.0',
  authMiddleware: createAccessAuth({
    teamDomain: 'myteam.cloudflareaccess.com',
    audience: process.env.ACCESS_AUD!, // the application's audience (AUD) tag
    scopes: ['notes:write'],           // granted to every verified caller
  }),
  registerTools(server, caller) {
    // caller.email identifies a signed-in user and is absent for service tokens.
  },
});

startServer({ app, port: 3000 });
```

### createAccessAuth options

| Option | Type | Notes |
| --- | --- | --- |
| `teamDomain` | `string` | Your Cloudflare Zero Trust team domain, such as `myteam.cloudflareaccess.com`. Accepts either a bare hostname (read as `https://`) or a full URL. |
| `audience` | `string` | The Access application's audience (`AUD`) tag from the Cloudflare Access dashboard. Tokens minted for other applications in the same team are rejected. |
| `scopes` | `string[]?` | Scopes assigned to every verified Access caller. Defaults to `[]`. |
| `serviceTokens` | `string[]?` | Client IDs of Access service tokens allowed on `/mcp`. Defaults to `[]`. An empty or whitespace-only entry throws when you call `createAccessAuth`. |

### Allow a program to call `/mcp`

Include the program's service token in a [Service Auth policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/#authenticate-a-service-using-a-service-token) for the Access application. Add the token's Client ID to `createAccessAuth`, for example `serviceTokens: ['e367826f.access']`. The server doesn't need the Client Secret.

The program runs as an `'access'` caller with the token's Client ID in `caller.clientId`. Both `caller.email` and `caller.userId` are absent.

## Configure the Cloudflare Access application

Configure the Access application with these settings:

- Cover the entire hostname serving the MCP server.
- Turn on Managed OAuth and allow dynamic client registration for your clients' redirect URIs (for Claude.ai, allow `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`).
- Set a short access token lifetime and a longer grant session duration.
- Revoke individual client connections from the Cloudflare Access dashboard when needed.

## Behavior and limits

- **Server-wide scopes.** Cloudflare Access issues no per-connection OAuth scopes, so the `scopes` array applies to signed-in users and accepted service tokens. Move any per-connection capability toggles to server configuration.
- **Shared host protection.** Other routes on the same hostname inherit the Access policy automatically. Because `/health` still requires its own `healthToken`, an uptime monitor needs either an Access service token or a bypass policy on `/health`.
