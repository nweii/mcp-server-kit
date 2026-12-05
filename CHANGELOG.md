# Changelog

All notable changes to the kit are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- MIT license (`LICENSE`, `package.json`, and `README.md`).

## 0.1.0 - 2026-12-03

The first tagged release. Servers that pin the kit by commit can pin `#v0.1.0` instead.

### Added

- `createApp` serves modern and legacy stateless Streamable HTTP at `/mcp`, with CORS, request logging, origin checks, and a bearer-gated `/health` endpoint.
- `createAuth` lets a server issue and check its own OAuth tokens. It supports pre-registered and dynamically registered clients, an approval page that can grant scopes per connection, and a static bearer for clients without OAuth. It stores access tokens as SHA-256 hashes.
- `createAccessAuth` trusts a Cloudflare Access application to run sign-in, and checks who Access let through.
- Result helpers for text, JSON, structured, and error results. Read-only tools default `destructiveHint` to `false`, so clients that read only that hint treat them as safe.
- Audit logging, with a metadata-only mode and a hook to clean error messages before they are logged.
- Process helpers that start the server and shut it down cleanly.

