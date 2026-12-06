# Cloudflare Access

`createAccessAuth(config)` returns Express middleware for `createApp`'s `authMiddleware` option when your server runs behind a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) application with [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) enabled. Cloudflare Access handles client registration, user sign-in, token issuance and refresh, and Access policies, so the MCP server keeps no token store, approval page, or approval password.

## How verification works

On every request that Cloudflare Access lets through, Access replaces the client's bearer token with a signed JWT in the `Cf-Access-Jwt-Assertion` header (exported as `ACCESS_JWT_HEADER`).

`createAccessAuth` checks five things before passing the request to `/mcp`:

1. The JWT header uses `RS256` and carries a `kid` matching one of your team's published keys.
2. The RSA-SHA256 signature verifies against that key.
3. `iss` matches your team domain and `aud` contains your Access application's audience tag.
4. `exp` and optional `nbf` are valid within a 60-second clock-skew tolerance.
5. `email` is a non-empty string identifying a signed-in user.

Verified requests run as an `'access'` caller (see [Know who is calling](auth.md#know-who-is-calling)). Requests with a missing or invalid JWT receive `403` with `{ error: 'forbidden', error_description: 'Request did not come through Cloudflare Access' }` and no OAuth challenge, because Cloudflare Access owns sign-in.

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
    scopes: ['notes:write'],           // granted to every signed-in user; defaults to none
  }),
  registerTools(server, caller) {
    // caller.email is the signed-in user; caller.clientId is their connection.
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

## Configure the Cloudflare Access application

Configure the Access application with these settings:

- Cover the entire hostname serving the MCP server.
- Turn on Managed OAuth and allow dynamic client registration for your clients' redirect URIs (for Claude.ai, allow `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`).
- Set a short access token lifetime and a longer grant session duration.
- Revoke individual client connections from the Cloudflare Access dashboard when needed.

## Behavior and limits

- **Server-wide scopes.** Cloudflare Access issues no per-connection OAuth scopes, so the `scopes` array applies to every signed-in user. Move any per-connection capability toggles to server configuration.
- **Shared host protection.** Other routes on the same hostname inherit the Access policy automatically. Because `/health` still requires its own `healthToken`, an uptime monitor needs either an Access service token or a bypass policy on `/health`.
- **Service tokens rejected on `/mcp`.** A JWT without an `email` claim represents a machine credential rather than a user, so `createAccessAuth` refuses it with `403`.
