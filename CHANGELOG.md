# Changelog

All notable changes to the kit are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

## 0.2.2 - 2026-12-23

### Added

- Servers can now accept specific Cloudflare Access service tokens on `/mcp` by listing their Client IDs in `createAccessAuth`'s `serviceTokens` option. By default, the server accepts no service tokens.

## 0.2.1 - 2026-12-22

### Added

- A `maxBytes` option on `createAuditLog` that caps each log file. A write that would pass the limit first moves the file to `<name>.1`, replacing the earlier one. Without it, logs keep growing as before.

## 0.2.0 - 2026-12-22

To move a server from 0.1.0, pin `#v0.2.0`. A server that depends on `@modelcontextprotocol/server` itself needs 2.5.0 or later there too. No kit options were removed or renamed.

### Added

- MIT license (`LICENSE`, `package.json`, and `README.md`).
- A `bus` option on `createApp` for `subscriptions/listen` change notices: publish `resource_updated` or list-change events on it and every open stream that opted in receives them. Supplying it also declares resource subscriptions.
- Servers can serve skills over MCP by calling a skills catalog's `attach(server)` in `registerTools`; the docs show how.

### Changed

- Requires `@modelcontextprotocol/server` and `@modelcontextprotocol/server-legacy` 2.5.0, which adds the skills extension.

## 0.1.0 - 2026-12-03

The first tagged release. Servers that pin the kit by commit can pin `#v0.1.0` instead.

### Added

- `createApp` serves modern and legacy stateless Streamable HTTP at `/mcp`, with CORS, request logging, origin checks, and a bearer-gated `/health` endpoint.
- `createAuth` lets a server issue and check its own OAuth tokens. It supports pre-registered and dynamically registered clients, an approval page that can grant scopes per connection, and a static bearer for clients without OAuth. It stores access tokens as SHA-256 hashes.
- `createAccessAuth` trusts a Cloudflare Access application to run sign-in, and checks who Access let through.
- Result helpers for text, JSON, structured, and error results. Read-only tools default `destructiveHint` to `false`, so clients that read only that hint treat them as safe.
- Audit logging, with a metadata-only mode and a hook to clean error messages before they are logged.
- Process helpers that start the server and shut it down cleanly.

