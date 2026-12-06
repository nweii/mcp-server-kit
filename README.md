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

Create a `server.ts` file that wires `createApp`, a static bearer check, one tool, and `startServer`:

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

Start the server and verify `GET /health`:

```console
$ TOKEN=dev-token HEALTH_TOKEN=health-token bun run server.ts
listening on port 3000
```

```console
$ curl -s -H "Authorization: Bearer health-token" http://127.0.0.1:3000/health
{"ok":true,"version":"1.0.0","uptime_seconds":2.14}
```

For a runnable server wired with the built-in OAuth module instead of a static bearer stub, see [fixture/server.ts](fixture/server.ts) and run `bun run fixture`.

## Guides

Read the module guides in `docs/` for setup examples, security boundaries, and full option tables:

| Guide | Exports | Covers |
| --- | --- | --- |
| [App, result, and process helpers](docs/app.md) | `createApp`, `withAnnotationDefaults`, `textResult`, `jsonResult`, `structuredResult`, `errorResult`, `startServer` | Express app setup, CORS, request logging, `/health`, stateless `/mcp`, read-only annotation defaults, tool-result builders, and signal-aware server startup. |
| [Authentication (OAuth 2.1)](docs/auth.md) | `createAuth`, `currentCaller`, `runAsCaller`, `DEFAULT_ALLOWED_REDIRECT_URIS`, `STATIC_BEARER_CLIENT_ID` | Built-in OAuth 2.1 authorization server with PKCE, approval page, dynamic client registration, per-connection scopes, static bearer fallback, SHA-256 token persistence, and caller identity. |
| [Cloudflare Access](docs/cloudflare-access.md) | `createAccessAuth`, `ACCESS_JWT_HEADER` | Middleware that verifies `Cf-Access-Jwt-Assertion` JWTs for servers behind Cloudflare Access with Managed OAuth. |
| [Audit logging](docs/audit-logging.md) | `createAuditLog` | Opt-in append-only JSONL trail for tool calls and feedback, with `summary` and `metadata` modes, recursive field redaction, and error sanitization. |

## Development

```bash
bun install
bun run typecheck
bun run lint
bun run test
bun run audit
bun run fixture
```

## Contributing

I maintain this kit for my own self-hosted MCP servers and keep it public in case the package or the patterns in `src/` (such as the OAuth 2.1 approval flow and Cloudflare Access JWT verification) are useful to others. Because it follows my stack and preferences, open an issue before putting work into a pull request.

## AI usage

I built this kit to consolidate repeated MCP server setup across my Bun and Express services. I used AI coding agents to help draft the code, tests, and documentation, and I reviewed and tested the results.

## License

MIT. See [LICENSE](LICENSE).
