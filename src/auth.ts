// Claude-facing OAuth 2.1 for a remote MCP server, built on the MCP SDK's auth server: the SDK's
// mcpAuthRouter and requireBearerAuth wrap a custom OAuthServerProvider that carries the three
// behaviors the kit owns — a password-gated approval page interposed at /authorize, a static-bearer
// fallback on /mcp, and a file-persisted opaque token store. Each createAuth call is self-contained:
// its token store, code store, and configuration are per-instance, with no module-level singleton
// state. Leaning on the SDK means the OAuth wire surface (discovery, endpoint paths, error shapes)
// is whatever the SDK emits; the kit adds only the interposed behaviors.
import type { RequestHandler, Response } from 'express';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
  mcpAuthRouter,
  requireBearerAuth,
} from '@modelcontextprotocol/server-legacy/auth';
import type {
  AuthInfo,
  AuthorizationParams,
  OAuthRegisteredClientsStore,
  OAuthServerProvider,
} from '@modelcontextprotocol/server-legacy/auth';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/server';
import type { CallerKind } from './caller.js';

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Client id reported for requests authenticated with the static bearer token. Distinct from the
// configured client's id, so logs and per-caller policy can tell the two apart.
export const STATIC_BEARER_CLIENT_ID = 'static-bearer';
const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Verified OAuth callback URIs for common MCP clients, used when a caller does not supply its own
// allowlist. Passing `allowedRedirectUris` replaces this list wholesale.
export const DEFAULT_ALLOWED_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback', // Claude.ai / Anthropic
  'https://chatgpt.com/connector_platform_oauth_redirect', // ChatGPT connectors (OpenAI)
  'cursor://anysphere.cursor-mcp/oauth/callback', // Cursor
  'https://poke.com/api/v1/mcp/callback', // Poke
];

export interface AuthConfig {
  // Public base URL of this server. Used as the SDK's issuer/base URL, so it is baked into the
  // discovery documents at construction (the SDK does not resolve it live per request).
  baseUrl: string;
  // The one pre-registered OAuth client_id this server accepts. Optional when
  // dynamicClientRegistration is set; at least one of the two is required.
  clientId?: string;
  // Shown in the approval page title and heading ("Authorize <displayName>").
  displayName: string;
  // File the issued tokens persist to, so they survive a restart. Read at construction (unless
  // testMode) and rewritten on every issuance and on saveTokens().
  tokenStorePath: string;
  // Optional secret for the pre-registered client. When set, the SDK's token endpoint enforces it (a
  // code alone cannot be exchanged). Requires clientId. See docs/auth.md on the discovery-metadata
  // mismatch this creates.
  clientSecret?: string;
  // Redirect URIs for the pre-registered client. Requires clientId. Defaults to
  // DEFAULT_ALLOWED_REDIRECT_URIS.
  allowedRedirectUris?: Array<string>;
  // Opt-in dynamic client registration: opens /register so clients that can't be pre-configured (e.g.
  // ChatGPT) can register themselves, no per-client server config. Trust rests on the approval gate,
  // PKCE, and the SDK's per-client exact redirect match at /authorize — so this requires
  // approvalPassword. Pass {} for standard open registration; set allowedRedirectUris only to
  // additionally restrict which redirects may register. Omit entirely to keep /register unavailable.
  dynamicClientRegistration?: DynamicClientRegistrationConfig;
  // Optional long-lived bearer accepted on /mcp in addition to issued tokens, for clients that send
  // a fixed Authorization header. Not part of the OAuth flow. Requests using it report the client id
  // STATIC_BEARER_CLIENT_ID.
  staticBearerToken?: string;
  // Enables the password gate: the approval page grows a password field and issues a code only when
  // the correct password is posted. Satisfies the approval guard.
  approvalPassword?: string;
  // Explicitly declares /authorize acceptably guarded by an external gateway. Satisfies the guard
  // without a password or client secret.
  approvalOpen?: boolean;
  // Body text on the approval page ("Allow this client to …?"). Defaults to a generic prompt.
  approvalPrompt?: string;
  // Permissions a person can grant or withhold for each connection they approve. Each offered scope
  // is a checkbox on the approval page, ticked by default. A connection holds only the scopes ticked
  // when it was approved, for its token's lifetime: a scope that was not offered then, or was
  // declared later, stays withheld until the person connects again. Tokens issued before any scopes
  // were declared hold every scope. Requests report the granted scopes in their caller.
  scopes?: Array<ScopeDefinition>;
  // Line above the checkboxes. Defaults to "Also allow this connection to:". Use it to say what
  // every connection can do regardless, so the boxes read as additions.
  scopesPrompt?: string;
  // Scopes granted to requests using staticBearerToken. Defaults to every declared scope. Each entry
  // must name a declared scope.
  staticBearerScopes?: Array<string>;
  // When true, skips loading the persisted token store at construction and enables seedTestToken.
  testMode?: boolean;
  // When true, disables the SDK's per-endpoint rate limiting (useful under test load).
  disableRateLimit?: boolean;
}

export interface ScopeDefinition {
  // The scope string granted in tokens, such as "notes:write".
  id: string;
  // Checkbox label: what the scope adds beyond what every connection can already do.
  label: string;
  // Optional line under the label with specifics.
  hint?: string;
  // Whether the checkbox appears, evaluated each time the approval page is shown or submitted.
  // Return false when the app has the capability switched off, so nobody is asked about it. A hidden
  // box is withheld from the connection, so base this on settings, not on conditions that come and go.
  // Defaults to always offered.
  offered?: () => boolean | Promise<boolean>;
}

export interface DynamicClientRegistrationConfig {
  // Optional operator hardening. Omit (or leave empty) for standard open registration: each client's
  // own declared redirect URIs are accepted, then matched exactly at /authorize by the SDK. When set,
  // registrations are additionally restricted to these entries — each is an exact redirect URI, a
  // loopback URI (any port may vary), or a host-scoped "https://host/*" pattern accepting any path on
  // that origin (useful when a provider's callback path is ephemeral, e.g. ChatGPT's connector id).
  allowedRedirectUris?: Array<string>;
}

// The instance returned by createAuth. `routes` is the SDK auth router (discovery + /authorize +
// /token); `authMiddleware` is the SDK bearer gate for /mcp; `saveTokens` is for shutdown persistence.
export interface Auth {
  authMiddleware: RequestHandler;
  routes: RequestHandler;
  saveTokens(): void;
  // Returns registered public DCR clients. This remains available while DCR is disabled so an
  // administrator can inspect or permanently revoke credentials that are temporarily rejected.
  listDynamicClients(): Array<OAuthClientInformationFull>;
  // Permanently removes one DCR registration and all access tokens issued to it. `removed` is
  // false when clientId does not name a dynamically registered client. Throws without changing
  // memory when the deletion cannot be persisted.
  revokeDynamicClient(clientId: string): { removed: boolean; revokedTokenCount: number };
  // Permanently removes every DCR registration and all access tokens issued to them. Throws
  // without changing memory when the deletion cannot be persisted.
  clearDynamicClients(): { removedClientCount: number; revokedTokenCount: number };
  // Inserts a valid opaque token for the pre-registered client and returns it. Throws unless testMode
  // is set and clientId is configured.
  seedTestToken(): string;
}

interface PendingCode {
  codeChallenge: string;
  clientId: string;
  redirectUri: string;
  expiresAt: number;
  grantedScopes: Array<string>;
}

interface TokenRecord {
  expiry: number;
  clientId?: string;
  // Scopes ticked when this connection was approved. Absent for tokens issued before scopes were
  // declared, which hold every scope.
  grantedScopes?: Array<string>;
}

interface PersistedAuthMetadata {
  clients?: Record<string, OAuthClientInformationFull>;
  tokenClientIds?: Record<string, string>;
  tokenGrantedScopes?: Record<string, Array<string>>;
  // Written by an earlier version that recorded unticked scopes. Tokens listed here are dropped on
  // load: their grants can't be reconstructed safely, so those connections approve again.
  tokenWithheldScopes?: Record<string, Array<string>>;
}

const PERSISTED_METADATA_KEY = '__mcp_server_kit_auth_metadata__';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

// Access tokens are long random UUIDs, so an unsalted SHA-256 digest suffices to keep copied store
// files from holding usable bearer credentials.
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isTokenHash(key: string): boolean {
  return SHA256_HEX_RE.test(key);
}

// Per-instance token and authorization-code store. Token hashes persist to disk; codes are
// in-memory only. Instantiated once per createAuth call — there is deliberately no module-level
// singleton, so tests (and multiple servers in one process) never share state through import side
// effects.
class TokenStore {
  private tokens = new Map<string, TokenRecord>(); // sha256(token) → expiry and issuing client
  private codes = new Map<string, PendingCode>(); // code → pending auth
  private clients = new Map<string, OAuthClientInformationFull>();

  constructor(
    private readonly storePath: string,
    load: boolean,
  ) {
    if (load) this.load();
  }

  private load(): void {
    try {
      // SAFETY: the store is this process's own 0600 file; every value read from it is type-checked
      // below (expiry, client id, scopes) or validated by isPersistedPublicClient.
      const data = JSON.parse(readFileSync(this.storePath, 'utf8')) as Record<string, unknown>;
      // SAFETY: as above; each metadata field is type-checked or validated where it is read.
      const metadata = data[PERSISTED_METADATA_KEY] as PersistedAuthMetadata | undefined;
      const tokenClientIds = metadata?.tokenClientIds ?? {};
      const tokenGrantedScopes = metadata?.tokenGrantedScopes ?? {};
      const legacyWithheld = metadata?.tokenWithheldScopes ?? {};
      const now = Date.now();
      let migrated = false;
      for (const [rawKey, expiry] of Object.entries(data)) {
        if (rawKey === PERSISTED_METADATA_KEY) continue;
        const alreadyHashed = isTokenHash(rawKey);
        if (!alreadyHashed) migrated = true;
        if (typeof expiry === 'number' && expiry > now && !(rawKey in legacyWithheld)) {
          const tokenHash = alreadyHashed ? rawKey : hashToken(rawKey);
          if (tokenHash in legacyWithheld) continue;
          if (!alreadyHashed && this.tokens.has(tokenHash)) continue;
          const granted = tokenGrantedScopes[rawKey];
          const clientId = tokenClientIds[rawKey];
          this.tokens.set(tokenHash, {
            expiry,
            clientId: typeof clientId === 'string' ? clientId : undefined,
            ...(Array.isArray(granted) ? { grantedScopes: granted.filter((s) => typeof s === 'string') } : {}),
          });
        }
      }
      if (metadata?.clients) {
        for (const [clientId, client] of Object.entries(metadata.clients)) {
          if (isPersistedPublicClient(clientId, client)) this.clients.set(clientId, client);
        }
      }
      if (
        !migrated &&
        [tokenClientIds, tokenGrantedScopes, legacyWithheld].some((map) =>
          Object.keys(map).some((key) => !isTokenHash(key)),
        )
      ) {
        migrated = true;
      }
      if (migrated) this.save();
      console.log(`[auth] loaded ${this.tokens.size} token(s) from ${this.storePath}`);
    } catch {
      // no store yet — start fresh
    }
  }

  save(): boolean {
    const temporaryPath = join(dirname(this.storePath), `.${basename(this.storePath)}.${randomUUID()}.tmp`);
    try {
      const data: Record<string, unknown> = {};
      const tokenClientIds: Record<string, string> = {};
      const tokenGrantedScopes: Record<string, Array<string>> = {};
      for (const [token, { expiry, clientId, grantedScopes }] of this.tokens) {
        data[token] = expiry;
        if (clientId) tokenClientIds[token] = clientId;
        if (grantedScopes) tokenGrantedScopes[token] = grantedScopes;
      }
      const hasClientIds = Object.keys(tokenClientIds).length > 0;
      const hasGrants = Object.keys(tokenGrantedScopes).length > 0;
      if (this.clients.size || hasClientIds || hasGrants) {
        data[PERSISTED_METADATA_KEY] = {
          ...(this.clients.size ? { clients: Object.fromEntries(this.clients) } : {}),
          ...(hasClientIds ? { tokenClientIds } : {}),
          ...(hasGrants ? { tokenGrantedScopes } : {}),
        } satisfies PersistedAuthMetadata;
      }
      writeFileSync(temporaryPath, JSON.stringify(data), { mode: 0o600 });
      renameSync(temporaryPath, this.storePath);
      return true;
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // The temporary file either was never created or cannot be removed after the write error.
      }
      console.error('[auth] failed to save token store:', error);
      return false;
    }
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.tokens) if (now > v.expiry) this.tokens.delete(k);
    for (const [k, v] of this.codes) if (now > v.expiresAt) this.codes.delete(k);
  }

  putCode(code: string, pending: PendingCode): void {
    this.codes.set(code, pending);
  }

  peekCode(code: string): PendingCode | undefined {
    this.prune();
    return this.codes.get(code);
  }

  takeCode(code: string): PendingCode | undefined {
    this.prune();
    const p = this.codes.get(code);
    if (p) this.codes.delete(code);
    return p;
  }

  // clientId is undefined for the pre-registered client and names the registration for a DCR client.
  // grantedScopes is undefined when the app declares no scopes.
  issueToken(clientId: string | undefined, grantedScopes: Array<string> | undefined): string {
    this.prune();
    const token = randomUUID();
    const tokenHash = hashToken(token);
    const previous = this.tokens.get(tokenHash);
    this.tokens.set(tokenHash, {
      expiry: Date.now() + TOKEN_TTL_MS,
      ...(clientId ? { clientId } : {}),
      ...(grantedScopes ? { grantedScopes } : {}),
    });
    if (!this.save()) {
      if (previous) this.tokens.set(tokenHash, previous);
      else this.tokens.delete(tokenHash);
      throw new Error('Failed to persist access token; token was not issued');
    }
    return token;
  }

  // Adds a token without persisting to disk; for test seeding only.
  seed(): string {
    this.prune();
    const token = randomUUID();
    this.tokens.set(hashToken(token), { expiry: Date.now() + TOKEN_TTL_MS });
    return token;
  }

  // Returns the token's record if valid, else undefined.
  tokenRecord(token: string): TokenRecord | undefined {
    this.prune();
    const record = this.tokens.get(hashToken(token));
    return record !== undefined && Date.now() <= record.expiry ? record : undefined;
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.clients.get(clientId);
  }

  registerClient(client: OAuthClientInformationFull): OAuthClientInformationFull {
    const previous = this.clients.get(client.client_id);
    this.clients.set(client.client_id, client);
    if (!this.save()) {
      if (previous) this.clients.set(client.client_id, previous);
      else this.clients.delete(client.client_id);
      throw new Error('Failed to persist dynamic client registration; registration was not created');
    }
    return client;
  }

  listClients(): Array<OAuthClientInformationFull> {
    return [...this.clients.values()].map((client) => structuredClone(client));
  }

  revokeClient(clientId: string): { removed: boolean; revokedTokenCount: number } {
    if (!this.clients.has(clientId)) return { removed: false, revokedTokenCount: 0 };
    const clients = new Map(this.clients);
    const tokens = new Map(this.tokens);
    this.clients.delete(clientId);
    let revokedTokenCount = 0;
    for (const [token, record] of this.tokens) {
      if (record.clientId === clientId) {
        this.tokens.delete(token);
        revokedTokenCount++;
      }
    }
    if (!this.save()) {
      this.clients = clients;
      this.tokens = tokens;
      throw new Error('Failed to persist dynamic client revocation; no client or token was removed');
    }
    return { removed: true, revokedTokenCount };
  }

  clearClients(): { removedClientCount: number; revokedTokenCount: number } {
    const clientIds = new Set(this.clients.keys());
    if (!clientIds.size) return { removedClientCount: 0, revokedTokenCount: 0 };
    const clients = new Map(this.clients);
    const tokens = new Map(this.tokens);
    let revokedTokenCount = 0;
    for (const [token, record] of this.tokens) {
      if (record.clientId && clientIds.has(record.clientId)) {
        this.tokens.delete(token);
        revokedTokenCount++;
      }
    }
    this.clients.clear();
    if (!this.save()) {
      this.clients = clients;
      this.tokens = tokens;
      throw new Error('Failed to persist dynamic client revocation; no client or token was removed');
    }
    return { removedClientCount: clientIds.size, revokedTokenCount };
  }
}

function isPersistedPublicClient(clientId: string, client: unknown): client is OAuthClientInformationFull {
  if (!client || typeof client !== 'object') return false;
  // SAFETY: client is a non-null object, and every field read below is type-checked.
  const record = client as Partial<OAuthClientInformationFull>;
  return record.client_id === clientId && Array.isArray(record.redirect_uris) && record.redirect_uris.every((uri) => typeof uri === 'string');
}

function isLoopbackRedirectMatch(requested: string, allowed: string): boolean {
  try {
    const requestUrl = new URL(requested);
    const allowedUrl = new URL(allowed);
    return (
      LOOPBACK_HOSTS.has(requestUrl.hostname) &&
      LOOPBACK_HOSTS.has(allowedUrl.hostname) &&
      requestUrl.protocol === allowedUrl.protocol &&
      requestUrl.hostname === allowedUrl.hostname &&
      requestUrl.pathname === allowedUrl.pathname &&
      requestUrl.search === allowedUrl.search
    );
  } catch {
    return false;
  }
}

// Matches a requested redirect against one operator-allowlist entry: exact string, a loopback URI on
// any port, or a host-scoped "https://host/*" (or "https://host/prefix/*") pattern that accepts any
// path under that exact origin. The wildcard exists because some providers mint an ephemeral last path
// segment per connector, so an exact path can't be pinned ahead of time.
function redirectMatchesAllowed(requested: string, allowed: string): boolean {
  if (requested === allowed) return true;
  if (isLoopbackRedirectMatch(requested, allowed)) return true;
  return isHostScopedMatch(requested, allowed);
}

function isHostScopedMatch(requested: string, allowed: string): boolean {
  if (!allowed.endsWith('/*')) return false;
  try {
    const allowedUrl = new URL(allowed.slice(0, -1)); // drop the '*', keep the path prefix
    const requestUrl = new URL(requested);
    return (
      requestUrl.protocol === allowedUrl.protocol &&
      requestUrl.host === allowedUrl.host &&
      requestUrl.pathname.startsWith(allowedUrl.pathname)
    );
  } catch {
    return false;
  }
}

// True only for plaintext http on a non-loopback host — the one redirect shape open registration
// declines. https, loopback http, and native custom-scheme redirects (e.g. com.example:/cb) are fine.
function isInsecureHttpRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

// Human-readable label for the consent page: the client's declared name and/or the host it will send
// the user back to, so an unexpected approval is visible. Undefined when neither is available.
function describeRequester(client: OAuthClientInformationFull, redirectUri: string | undefined): string | undefined {
  let host: string | undefined;
  try {
    host = redirectUri ? new URL(redirectUri).host || undefined : undefined;
  } catch {
    host = undefined;
  }
  const name = client.client_name?.trim() || undefined;
  if (name && host) return `${name} (${host})`;
  return name ?? host;
}

// Constant-time string comparison. A length mismatch returns early (so length can be inferred from
// timing), but equal-length inputs are compared without a content-dependent timing signal.
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// AuthInfo.extra as callerFromAuthInfo reads it.
function callerExtra(kind: CallerKind, clientName?: string): Record<string, unknown> {
  return clientName ? { kind, clientName } : { kind };
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function createAuth(config: AuthConfig): Auth {
  const clientId = config.clientId || undefined;
  const allowedRedirectUris = config.allowedRedirectUris ?? DEFAULT_ALLOWED_REDIRECT_URIS;
  const dynamicRegistration = config.dynamicClientRegistration;
  const dynamicRedirectUris = dynamicRegistration?.allowedRedirectUris;
  const clientSecret = config.clientSecret?.trim() || undefined;
  const staticBearer = config.staticBearerToken?.trim() || undefined;
  const approvalPassword = config.approvalPassword || undefined;
  const passwordGate = approvalPassword !== undefined;
  const approvalPrompt = config.approvalPrompt ?? 'Allow this client to access the MCP server?';
  const testMode = config.testMode === true;
  const scopes = config.scopes ?? [];
  const scopeIds = scopes.map((s) => s.id);
  const scopesPrompt = config.scopesPrompt ?? 'Also allow this connection to:';

  // Scope ids travel in space-separated OAuth scope strings and persist in the token store, so a
  // malformed or duplicate id is a config error caught at startup.
  for (const id of scopeIds) {
    if (!/^[\u0021\u0023-\u005b\u005d-\u007e]+$/.test(id)) throw new Error(`scope id "${id}" must be a non-empty OAuth scope token (no spaces, quotes or backslashes)`);
  }
  if (new Set(scopeIds).size !== scopeIds.length) throw new Error('scope ids must be unique');
  const unknownBearerScope = config.staticBearerScopes?.find((id) => !scopeIds.includes(id));
  if (unknownBearerScope !== undefined) throw new Error(`staticBearerScopes names "${unknownBearerScope}", which is not a declared scope`);
  const requestedBearerScopes = config.staticBearerScopes;
  const staticBearerScopes = requestedBearerScopes ? scopeIds.filter((id) => requestedBearerScopes.includes(id)) : scopeIds;

  // Refuse to construct with /authorize unguarded: a stranger who reached it could otherwise approve
  // their own client and gain access. Any one guard satisfies it — an approval password, a client
  // secret (which blocks token exchange), or the explicit open flag for a gateway-fronted deployment.
  if (!approvalPassword && !clientSecret && config.approvalOpen !== true) {
    throw new Error(
      'Refusing to start: the OAuth approval page has no guard, so anyone who reaches /authorize could ' +
        'approve their own client and gain access. Set an approval password, set a client secret, or set ' +
        'approvalOpen to true if a reverse proxy or zero-trust gateway already guards /authorize.',
    );
  }

  // Loud warning when the app itself is not gating /authorize. approvalOpen delegates the gate to an
  // external proxy this process cannot see or verify; if that proxy is missing, misconfigured, or
  // scoped to the wrong path, anyone who reaches /authorize can approve a client and gain access. The
  // boot guard above is satisfied, so this can only warn — but it makes the reliance impossible to
  // forget. (DCR cannot reach this state: it requires approvalPassword.)
  if (config.approvalOpen === true && !approvalPassword) {
    console.warn(
      '[mcp-server-kit] SECURITY: approvalOpen=true with no approvalPassword — this server does NOT ' +
        'guard /authorize itself. Confirm an external gateway (e.g. Cloudflare Access) actually fronts ' +
        '/authorize; otherwise anyone who reaches it can approve a client and gain access. Set an ' +
        'approvalPassword to gate it in the app instead.',
    );
  }

  // Without a pre-registered client, DCR is the only way to obtain a token, and the static client's
  // own settings would describe nothing. A secret with no client to hold it would also satisfy the
  // /authorize guard above while guarding nothing.
  if (!clientId && !dynamicRegistration) {
    throw new Error('Refusing to start: set clientId for a pre-registered OAuth client, dynamicClientRegistration to let clients register themselves, or both');
  }
  if (!clientId && clientSecret) {
    throw new Error('clientSecret belongs to the pre-registered client: set clientId, or remove clientSecret');
  }
  if (!clientId && config.allowedRedirectUris) {
    throw new Error('allowedRedirectUris belongs to the pre-registered client: set clientId, or use dynamicClientRegistration.allowedRedirectUris to restrict registered clients');
  }

  // An operator allowlist is optional — open registration is the default. If one is provided, every
  // entry must be a valid URL (a "https://host/*" host-scoped pattern parses too); a malformed
  // allowlist is a config error, not a silent no-op that would quietly reject every real client.
  if (dynamicRegistration && dynamicRedirectUris?.some((uri) => !URL.canParse(uri))) {
    throw new Error('dynamicClientRegistration.allowedRedirectUris entries must all be valid URLs');
  }
  // DCR still requires the approval password: with open registration, that password is the gate that
  // stops a self-registered client from gaining access. A client secret can't substitute — public
  // clients don't present it — and neither can approvalOpen, since it delegates the gate to a proxy
  // that a self-registering client may not actually pass through.
  if (dynamicRegistration && !approvalPassword) {
    throw new Error('dynamicClientRegistration requires approvalPassword: it is the gate that stops a self-registered public client from gaining access');
  }

  // Always retain persisted DCR registrations, even while DCR is disabled. The provider still
  // rejects them in that mode, but loading them prevents a routine save from erasing registrations
  // and lets a server owner revoke them deliberately through the Auth API.
  const store = new TokenStore(config.tokenStorePath, !testMode);
  const staticClient: OAuthClientInformationFull | undefined = clientId
    ? ({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uris: allowedRedirectUris,
        token_endpoint_auth_method: clientSecret ? 'client_secret_post' : 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      })
    : undefined;

  function unsafeDynamicClientReason(client: OAuthClientInformationFull): string | undefined {
    if (!dynamicRegistration) return 'Dynamic registration is disabled';
    if (!client.client_id) return 'Dynamic registration requires a generated client_id';
    if (client.client_secret || client.token_endpoint_auth_method !== 'none') {
      return 'Dynamic registration only accepts public clients using token_endpoint_auth_method "none"';
    }
    if (!client.redirect_uris.length) {
      return 'Dynamic registration requires at least one redirect_uri';
    }
    const hardened = !!dynamicRedirectUris?.length;
    if (hardened) {
      if (!client.redirect_uris.every((uri) => dynamicRedirectUris.some((allowed) => redirectMatchesAllowed(uri, allowed)))) {
        return 'Every redirect_uri must be allowed by dynamicClientRegistration.allowedRedirectUris';
      }
    } else if (client.redirect_uris.some(isInsecureHttpRedirect)) {
      // Open registration accepts the client's own declared redirects (the SDK still matches them
      // exactly at /authorize, and the approval password gates the flow), but declines plaintext http
      // on a non-loopback host: a code delivered over http could be intercepted. Transport hygiene,
      // not a trust decision — https and native custom-scheme redirects are fine.
      return 'Dynamic registration requires https redirect URIs (http is allowed only for loopback)';
    }
    // Require the authorization-code grant and accept the optional refresh_token grant alongside it
    // (real clients, e.g. ChatGPT, register both — refresh_token is advertised in discovery). Reject
    // any other grant type.
    if (client.grant_types && (!client.grant_types.includes('authorization_code') ||
        client.grant_types.some((grant) => grant !== 'authorization_code' && grant !== 'refresh_token'))) {
      return 'Dynamic registration accepts only the authorization_code and refresh_token grants';
    }
    if (client.response_types && (!client.response_types.includes('code') ||
        client.response_types.some((type) => type !== 'code'))) {
      return 'Dynamic registration only accepts the code response type';
    }
    return undefined;
  }

  const clientsStore: OAuthRegisteredClientsStore = {
    getClient: (id: string): OAuthClientInformationFull | undefined => {
      if (staticClient && id === staticClient.client_id) return staticClient;
      const client = store.getClient(id);
      return client && !unsafeDynamicClientReason(client) ? client : undefined;
    },
  };
  if (dynamicRegistration) {
    clientsStore.registerClient = (metadata) => {
      // SAFETY: the SDK's registration handler has already parsed the metadata and assigned client_id;
      // unsafeDynamicClientReason checks the fields this server relies on.
      const client = metadata as OAuthClientInformationFull;
      const reason = unsafeDynamicClientReason(client);
      if (reason) throw new InvalidClientMetadataError(reason);
      return store.registerClient(client);
    };
  }

  // The declared scopes a token holds, in declaration order. Granted ids that are no longer declared
  // are ignored; a token with no recorded grants predates scopes and holds every one.
  function heldScopes(granted: ReadonlyArray<string> | undefined): Array<string> {
    return granted ? scopeIds.filter((id) => granted.includes(id)) : scopeIds;
  }

  function passwordValid(password: string): boolean {
    return constantTimeEqual(password, approvalPassword ?? '');
  }

  // The scopes offered right now, in declaration order.
  async function offeredScopes(): Promise<Array<ScopeDefinition>> {
    const offered = await Promise.all(scopes.map(async (s) => (s.offered ? s.offered() : true)));
    return scopes.filter((_, i) => offered[i]);
  }

  function renderScopes(offered: Array<ScopeDefinition>, ticked: ReadonlySet<string>): string {
    if (!offered.length) return '';
    const rows = offered
      .map((s) => {
        const hint = s.hint ? `<small>${escapeHtml(s.hint)}</small>` : '';
        const checked = ticked.has(s.id) ? ' checked' : '';
        return `<label class="scope"><input type="checkbox" name="grant" value="${escapeHtml(s.id)}"${checked}><span>${escapeHtml(s.label)}${hint}</span></label>`;
      })
      .join('\n      ');
    return `<fieldset class="access">
      <legend>${escapeHtml(scopesPrompt)}</legend>
      ${rows}
      <p class="note">To change these later, connect again.</p>
    </fieldset>`;
  }

  function renderApprovalPage(
    inputsHtml: string,
    opts: { error?: string; requester?: string; scopesHtml?: string } = {},
  ): string {
    const requesterHtml = opts.requester
      ? `<p class="requester">Request from <strong>${escapeHtml(opts.requester)}</strong></p>`
      : '';
    // A wrong password is reported under the field it concerns, tied to it for screen readers, with
    // focus returned to the field so the next attempt starts there.
    const errorHtml = opts.error ? `<p class="error" id="password-error">${escapeHtml(opts.error)}</p>` : '';
    const errorAttrs = opts.error ? ' aria-invalid="true" aria-describedby="password-error" autofocus' : '';
    const credentialFields = passwordGate
      ? `<div class="field">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password"${errorAttrs}>
      ${errorHtml}
    </div>`
      : '';
    const name = escapeHtml(config.displayName);
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize ${name}</title>
  <style>
    body   { font-family: system-ui, sans-serif; line-height: 1.5; max-width: 400px; margin: 80px auto; padding: 0 1rem; color: #111; }
    h1     { font-size: 1.25rem; margin-bottom: 0.5rem; }
    p      { color: #555; margin-bottom: 1.5rem; }
    label  { color: #111; }
    .requester { color: #111; margin-bottom: 1rem; }
    .field { margin: 0 0 1.25rem; }
    .field label { display: block; margin-bottom: 0.25rem; }
    input[type=password] { width: 100%; padding: 0.4rem; font-size: 1rem; box-sizing: border-box; }
    .error { color: #b00; font-size: 0.875rem; margin: 0.35rem 0 0; }
    button { padding: 0.5rem 1.5rem; font-size: 1rem; cursor: pointer; }
    .access { border: 0; padding: 0; margin: 0 0 1.25rem; }
    .access legend { padding: 0; margin-bottom: 0.5rem; color: #111; }
    .scope { display: flex; gap: 0.6rem; align-items: flex-start; margin: 0.6rem 0; cursor: pointer; }
    .scope input { margin: 0.2rem 0 0; flex: none; }
    .scope small { display: block; color: #555; margin-top: 0.15rem; font-size: 0.875rem; line-height: 1.4; }
    .access .note { font-size: 0.875rem; margin: 0.75rem 0 0; }
  </style>
</head>
<body>
  <h1>Authorize ${name}</h1>
  <p>${escapeHtml(approvalPrompt)}</p>
  ${requesterHtml}
  <form method="POST" action="/authorize">
    ${inputsHtml}
    ${opts.scopesHtml ?? ''}
    ${credentialFields}
    <button type="submit">Allow access</button>
  </form>
</body>
</html>`;
  }

  // The provider carries the kit's three behaviors; the SDK router drives everything around it.
  const provider: OAuthServerProvider = {
    get clientsStore(): OAuthRegisteredClientsStore {
      return clientsStore;
    },

    // Reached after the SDK validates client_id/redirect_uri (phase 1) and
    // response_type/code_challenge/S256 (phase 2). We interpose the approval page on GET and the
    // password-gated form on POST via res.req.
    async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
      const req = res.req;
      // SAFETY: urlencoded fields may be arrays; password is stringified and grant is filtered to
      // strings where they are read.
      const body = (req.body ?? {}) as Record<string, string>;

      const hidden = [
        ['response_type', 'code'],
        ['client_id', client.client_id],
        ['redirect_uri', params.redirectUri],
        ['code_challenge', params.codeChallenge],
        ['code_challenge_method', 'S256'],
        ['state', params.state],
        // The client's own scope request rides along so a re-rendered page starts from it again.
        ['scope', params.scopes?.length ? params.scopes.join(' ') : undefined],
      ]
        .flatMap(([n, v]) => (v === undefined ? [] : [`<input type="hidden" name="${n}" value="${escapeHtml(v)}">`]))
        .join('\n    ');

      // Shown on the approval page so the operator can see which client and callback host they are
      // approving — the visible check that matters most once /register is open to public clients.
      const requester = describeRequester(client, params.redirectUri);
      const offered = await offeredScopes();

      if (req.method === 'GET') {
        // Every offered box starts ticked, unless the client asked for specific declared scopes, in
        // which case the page starts from that request. The person approving has the final say.
        const requested = (params.scopes ?? []).filter((id) => scopeIds.includes(id));
        const ticked = new Set(requested.length ? requested : offered.map((s) => s.id));
        res.type('html').send(renderApprovalPage(hidden, { requester, scopesHtml: renderScopes(offered, ticked) }));
        return;
      }

      // POST — the approval form was submitted. Checkboxes post only when ticked.
      // SAFETY: widening to unknown; the value is filtered to strings on the next line.
      const grantField = (body as Record<string, unknown>).grant;
      const granted = new Set((Array.isArray(grantField) ? grantField : [grantField]).filter((v): v is string => typeof v === 'string'));
      if (passwordGate && !passwordValid((body.password ?? '').toString())) {
        res.status(401).type('html').send(
          renderApprovalPage(hidden, { error: 'Incorrect password. Try again.', requester, scopesHtml: renderScopes(offered, granted) }),
        );
        return;
      }
      // Only boxes on this page can be granted, so a posted scope that was not offered is ignored.
      const grantedScopes = offered.map((s) => s.id).filter((id) => granted.has(id));

      const code = randomUUID();
      store.putCode(code, {
        codeChallenge: params.codeChallenge,
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        expiresAt: Date.now() + CODE_TTL_MS,
        grantedScopes,
      });
      const url = new URL(params.redirectUri);
      url.searchParams.set('code', code);
      if (params.state) url.searchParams.set('state', params.state);
      res.redirect(url.toString());
    },

    async challengeForAuthorizationCode(
      _client: OAuthClientInformationFull,
      authorizationCode: string,
    ): Promise<string> {
      const pending = store.peekCode(authorizationCode);
      if (!pending) throw new InvalidGrantError('Unknown or expired authorization code');
      return pending.codeChallenge;
    },

    async exchangeAuthorizationCode(
      client: OAuthClientInformationFull,
      authorizationCode: string,
      _codeVerifier?: string,
      redirectUri?: string,
    ): Promise<OAuthTokens> {
      const pending = store.takeCode(authorizationCode); // single-use
      if (!pending) throw new InvalidGrantError('Unknown or expired authorization code');
      if (client.client_id !== pending.clientId || redirectUri !== pending.redirectUri) {
        throw new InvalidGrantError('client_id or redirect_uri mismatch');
      }
      const registrationId = client.client_id === staticClient?.client_id ? undefined : client.client_id;
      const token = store.issueToken(registrationId, scopeIds.length ? pending.grantedScopes : undefined);
      const granted = heldScopes(pending.grantedScopes);
      return {
        access_token: token,
        token_type: 'bearer',
        expires_in: TOKEN_TTL_MS / 1000,
        ...(scopeIds.length ? { scope: granted.join(' ') } : {}),
      };
    },

    // Refresh tokens are intentionally not issued or accepted: tokens live 30 days and clients
    // re-authorize. The SDK's discovery still advertises the refresh_token grant (it is not
    // configurable), so this reachable path rejects cleanly rather than 500-ing. See docs/auth.md.
    async exchangeRefreshToken(): Promise<OAuthTokens> {
      throw new InvalidGrantError('refresh tokens are not supported');
    },

    async verifyAccessToken(token: string): Promise<AuthInfo> {
      if (staticBearer && constantTimeEqual(token, staticBearer)) {
        return {
          token,
          clientId: STATIC_BEARER_CLIENT_ID,
          scopes: [...staticBearerScopes],
          expiresAt: Math.floor((Date.now() + TOKEN_TTL_MS) / 1000),
          extra: callerExtra('bearer'),
        };
      }
      const record = store.tokenRecord(token);
      if (record !== undefined) {
        const expiresAt = Math.floor(record.expiry / 1000);
        const scopes = heldScopes(record.grantedScopes);
        if (record.clientId) {
          const dynamicClient = store.getClient(record.clientId);
          if (!dynamicClient || unsafeDynamicClientReason(dynamicClient)) {
            throw new InvalidTokenError('invalid or expired access token');
          }
          const clientName = dynamicClient.client_name?.trim() || undefined;
          return { token, clientId: record.clientId, scopes, expiresAt, extra: callerExtra('dynamic', clientName) };
        }
        // A token with no registration belongs to the pre-registered client. Without one configured,
        // it was issued under an earlier configuration and grants nothing while none is configured.
        if (!staticClient) throw new InvalidTokenError('invalid or expired access token');
        return { token, clientId: staticClient.client_id, scopes, expiresAt, extra: callerExtra('static') };
      }
      // Must be an InvalidTokenError (not a plain Error) so the SDK bearer middleware answers 401.
      throw new InvalidTokenError('invalid or expired access token');
    },
  };

  const issuer = new URL(config.baseUrl);
  const rate = config.disableRateLimit ? { rateLimit: false as const } : undefined;
  const routes = mcpAuthRouter({
    provider,
    issuerUrl: issuer,
    baseUrl: issuer,
    resourceName: config.displayName,
    ...(scopeIds.length ? { scopesSupported: scopeIds } : {}),
    ...(rate ? { authorizationOptions: rate, tokenOptions: rate, clientRegistrationOptions: rate } : {}),
  });

  const authMiddleware = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: `${config.baseUrl}/.well-known/oauth-protected-resource`,
  });

  return {
    authMiddleware,
    routes,
    saveTokens: () => store.save(),
    listDynamicClients: () => store.listClients(),
    revokeDynamicClient: (clientId) => store.revokeClient(clientId),
    clearDynamicClients: () => store.clearClients(),
    seedTestToken: () => {
      if (!testMode) throw new Error('seedTestToken is only available when testMode is set');
      if (!staticClient) throw new Error('seedTestToken issues a pre-registered client token, so it needs clientId');
      return store.seed();
    },
  };
}
