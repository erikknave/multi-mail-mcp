import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { hashApiKey, safeEqual } from '../crypto.js';
import { now } from '../db/index.js';
import {
  audit,
  oauthClients,
  oauthGrants,
  oauthTokens,
  users,
  type OAuthClient,
  type User,
} from '../db/repo.js';

/**
 * OAuth 2.1 for this server's own /mcp endpoint, so an MCP client that cannot
 * be handed an API key — claude.ai, the Claude apps, Cowork, ChatGPT — can be
 * connected with a sign-in instead.
 *
 * This server is both the protected resource and its authorisation server.
 * Clients register themselves (RFC 7591), are public (no secret) and must use
 * PKCE with S256. Signing in on the consent page is the existing Google
 * sign-in, so the same people who can use the dashboard can connect an app,
 * and nobody else.
 *
 * An access token reaches exactly what an API key does: every account of the
 * person who allowed it. It is short-lived; the refresh token rotates on every
 * use; deleting the grant (Disconnect on the dashboard) kills both at once.
 */

export const ACCESS_TOKEN_TTL = 60 * 60;
export const REFRESH_TOKEN_TTL = 30 * 24 * 3600;
const CODE_TTL = 10 * 60;

const ACCESS_PREFIX = 'mmo_';
const REFRESH_PREFIX = 'mmr_';

export function mcpResourceUrl(): string {
  return `${config.publicBaseUrl}/mcp`;
}

export function protectedResourceMetadataUrl(): string {
  return `${config.publicBaseUrl}/.well-known/oauth-protected-resource/mcp`;
}

/* ------------------------------------------------------------------ *
 * Which applications may register
 * ------------------------------------------------------------------ */

/**
 * The callbacks of the applications this server is meant for, plus anything on
 * the person's own computer. A registration naming any other address is
 * refused, so nobody can register a look-alike client and have codes sent to
 * a host they control: the consent page would otherwise be one convincing
 * click away from handing over every mailbox.
 */
const ALLOWED_HTTPS_CALLBACKS: ReadonlyArray<{ host: string; path: RegExp }> = [
  // Claude: the web app, desktop, mobile and Cowork all come back here.
  { host: 'claude.ai', path: /^\/api\/mcp\/auth_callback$/ },
  { host: 'claude.com', path: /^\/api\/mcp\/auth_callback$/ },
  // ChatGPT: the stable callback, and the per-connector form it uses for
  // servers it does not consider issuer-safe.
  { host: 'chatgpt.com', path: /^\/connector_platform_oauth_redirect$/ },
  { host: 'chatgpt.com', path: /^\/connector\/oauth\/[A-Za-z0-9_-]+$/ },
];

/**
 * Where a Client ID Metadata Document may live. The server fetches the
 * client_id URL, so only the hosts of the applications above are fetched —
 * anything else would let a caller make this server request arbitrary URLs.
 */
const CIMD_HOSTS = ['claude.ai', 'claude.com', 'chatgpt.com'];

export function allowedRedirect(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === 'https:') {
    return ALLOWED_HTTPS_CALLBACKS.some((a) => u.hostname === a.host && a.path.test(u.pathname) && !u.port);
  }
  if (u.protocol === 'http:') {
    return isLoopback(u.hostname);
  }
  return false;
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** Who the consent page says the application sends you back to. */
export function redirectHost(uri: string): string {
  try {
    const u = new URL(uri);
    return isLoopback(u.hostname) ? 'an application on this computer' : u.hostname;
  } catch {
    return uri;
  }
}

/**
 * Whether a redirect at authorisation matches one registered. Exact, except
 * that a loopback redirect may use any port (RFC 8252 §7.3): a native app picks
 * a free port each time.
 */
export function redirectMatches(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  let a: URL;
  try {
    a = new URL(asked);
  } catch {
    return false;
  }
  if (a.protocol !== 'http:' || !isLoopback(a.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return (
        u.protocol === 'http:' &&
        isLoopback(u.hostname) &&
        u.hostname === a.hostname &&
        u.pathname === a.pathname
      );
    } catch {
      return false;
    }
  });
}

/* ------------------------------------------------------------------ *
 * Registration
 * ------------------------------------------------------------------ */

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

export function registerClient(body: unknown): OAuthClient {
  const b = (body ?? {}) as { client_name?: unknown; redirect_uris?: unknown };
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u) => typeof u === 'string') : [];
  if (uris.length === 0) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required.');
  }
  for (const uri of uris as string[]) {
    if (!allowedRedirect(uri)) {
      throw new OAuthError(
        'invalid_redirect_uri',
        `Redirect URI not allowed: ${uri}. Only Claude, ChatGPT and applications on localhost can connect.`,
      );
    }
  }
  const name =
    typeof b.client_name === 'string' && b.client_name.trim()
      ? b.client_name.trim().slice(0, 80)
      : 'An application';
  return oauthClients.create(name, uris as string[]);
}

/** Whether a client_id is a metadata-document URL rather than a registered id. */
export function isMetadataClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    return u.protocol === 'https:' && CIMD_HOSTS.includes(u.hostname) && u.pathname.length > 1;
  } catch {
    return false;
  }
}

/** How long a fetched metadata document is trusted before it is fetched again. */
const CIMD_TTL = 24 * 3600;

/**
 * Resolves a Client ID Metadata Document client: fetched from its own URL,
 * checked like a registration, and kept as a client row under that URL so
 * grants and tokens refer to it like any other client.
 */
export async function resolveMetadataClient(
  clientId: string,
  fetcher: typeof fetch = fetch,
): Promise<OAuthClient> {
  const cached = oauthClients.byId(clientId);
  if (cached && cached.created_at > now() - CIMD_TTL) return cached;

  let doc: { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown };
  try {
    const res = await fetcher(clientId, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > 64 * 1024) throw new Error('document too large');
    doc = JSON.parse(text);
  } catch (err) {
    if (cached) return cached;
    throw new OAuthError('invalid_client', `Could not read the client metadata document: ${(err as Error).message}`);
  }
  if (doc.client_id !== clientId) {
    throw new OAuthError('invalid_client', 'The client metadata document names a different client_id.');
  }
  const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
  if (uris.length === 0 || !uris.every(allowedRedirect)) {
    throw new OAuthError('invalid_client', 'The client metadata document lists a redirect URI that is not allowed.');
  }
  const name =
    typeof doc.client_name === 'string' && doc.client_name.trim() ? doc.client_name.trim().slice(0, 80) : new URL(clientId).hostname;
  return oauthClients.put(clientId, name, uris);
}

export function clientRedirects(client: OAuthClient): string[] {
  try {
    return JSON.parse(client.redirect_uris) as string[];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * Authorisation request
 * ------------------------------------------------------------------ */

export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
}

/**
 * Checks an authorisation request. Errors that make the redirect itself
 * untrustworthy (unknown client, unregistered redirect) are thrown as
 * `fatal`: those must be shown on our own page, never sent to the redirect.
 */
export async function checkAuthorizationRequest(q: Record<string, string | undefined>): Promise<
  | { ok: true; client: OAuthClient; request: AuthorizationRequest }
  | { ok: false; fatal: boolean; error: string; description: string; redirectUri?: string }
> {
  const clientId = q.client_id ?? '';
  const redirectUri = q.redirect_uri ?? '';
  let client: OAuthClient | undefined;
  if (isMetadataClientId(clientId)) {
    try {
      client = await resolveMetadataClient(clientId);
    } catch (err) {
      return { ok: false, fatal: true, error: 'invalid_client', description: (err as Error).message };
    }
  } else if (clientId) {
    client = oauthClients.byId(clientId);
  }
  if (!client) {
    return { ok: false, fatal: true, error: 'invalid_client', description: 'Unknown application. Remove the connector and add it again.' };
  }
  if (!redirectUri || !redirectMatches(clientRedirects(client), redirectUri)) {
    return { ok: false, fatal: true, error: 'invalid_request', description: 'The return address does not match what the application registered.' };
  }
  if (q.response_type !== 'code') {
    return { ok: false, fatal: false, error: 'unsupported_response_type', description: 'Only response_type=code is supported.', redirectUri };
  }
  if (!q.code_challenge || q.code_challenge_method !== 'S256') {
    return { ok: false, fatal: false, error: 'invalid_request', description: 'PKCE with code_challenge_method=S256 is required.', redirectUri };
  }
  // A resource indicator, when sent, must name this server's MCP endpoint
  // (RFC 8707): a token minted here is good for nothing else.
  if (q.resource && q.resource.replace(/\/+$/, '') !== mcpResourceUrl()) {
    return { ok: false, fatal: false, error: 'invalid_target', description: `This server issues tokens for ${mcpResourceUrl()} only.`, redirectUri };
  }
  return {
    ok: true,
    client,
    request: { clientId, redirectUri, codeChallenge: q.code_challenge, state: q.state },
  };
}

/**
 * The address to send the browser to, with the given parameters added — and
 * always `iss`, on errors too (RFC 9207), so a client can tell which server
 * answered.
 */
export function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  u.searchParams.set('iss', config.publicBaseUrl);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/** Issues a single-use code for an allowed request. */
export function issueCode(user: User, request: AuthorizationRequest): string {
  const grant = oauthGrants.ensure(user.id, request.clientId);
  const code = randomBytes(24).toString('base64url');
  oauthTokens.create({
    hash: hashApiKey(code),
    kind: 'code',
    grant_id: grant.id,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    expires_at: now() + CODE_TTL,
  });
  return code;
}

/* ------------------------------------------------------------------ *
 * Token endpoint
 * ------------------------------------------------------------------ */

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
}

function issueTokens(grantId: string): TokenResponse {
  const access = ACCESS_PREFIX + randomBytes(24).toString('base64url');
  const refresh = REFRESH_PREFIX + randomBytes(24).toString('base64url');
  oauthTokens.create({
    hash: hashApiKey(access),
    kind: 'access',
    grant_id: grantId,
    redirect_uri: null,
    code_challenge: null,
    expires_at: now() + ACCESS_TOKEN_TTL,
  });
  oauthTokens.create({
    hash: hashApiKey(refresh),
    kind: 'refresh',
    grant_id: grantId,
    redirect_uri: null,
    code_challenge: null,
    expires_at: now() + REFRESH_TOKEN_TTL,
  });
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL, refresh_token: refresh };
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function exchangeCode(params: {
  code?: string;
  clientId?: string;
  redirectUri?: string;
  codeVerifier?: string;
}): TokenResponse {
  const { code, clientId, redirectUri, codeVerifier } = params;
  if (!code || !clientId || !codeVerifier) {
    throw new OAuthError('invalid_request', 'code, client_id and code_verifier are required.');
  }
  const hash = hashApiKey(code);
  const row = oauthTokens.get(hash, 'code');
  // Single use, whatever happens next: a replayed code must never work twice.
  oauthTokens.delete(hash);
  const grant = row ? oauthGrants.byId(row.grant_id) : undefined;
  if (!row || !grant || grant.client_id !== clientId) {
    throw new OAuthError('invalid_grant', 'The code is unknown, used or expired.');
  }
  if (redirectUri !== undefined && redirectUri !== row.redirect_uri) {
    throw new OAuthError('invalid_grant', 'redirect_uri does not match the authorisation request.');
  }
  if (!safeEqual(pkceChallenge(codeVerifier), row.code_challenge ?? '')) {
    throw new OAuthError('invalid_grant', 'code_verifier does not match the code_challenge.');
  }
  const user = users.byId(grant.user_id);
  audit('oauth.connected', { userId: grant.user_id, detail: `${clientId} (${user?.email ?? '?'})` });
  return issueTokens(grant.id);
}

export function refreshTokens(params: { refreshToken?: string; clientId?: string }): TokenResponse {
  const { refreshToken, clientId } = params;
  if (!refreshToken) throw new OAuthError('invalid_request', 'refresh_token is required.');
  const hash = hashApiKey(refreshToken);
  const row = oauthTokens.get(hash, 'refresh');
  const grant = row ? oauthGrants.byId(row.grant_id) : undefined;
  if (!row || !grant || (clientId && grant.client_id !== clientId)) {
    throw new OAuthError('invalid_grant', 'The refresh token is unknown, revoked or expired.');
  }
  // Rotation: the old refresh token stops working the moment a new one exists.
  oauthTokens.delete(hash);
  return issueTokens(grant.id);
}

/* ------------------------------------------------------------------ *
 * Resource side
 * ------------------------------------------------------------------ */

/** The person behind an OAuth access token, or null. */
export function authenticateAccessToken(presented: string): User | null {
  if (!presented.startsWith(ACCESS_PREFIX)) return null;
  const row = oauthTokens.get(hashApiKey(presented), 'access');
  if (!row) return null;
  const grant = oauthGrants.byId(row.grant_id);
  if (!grant) return null;
  oauthGrants.touch(grant.id);
  return users.byId(grant.user_id) ?? null;
}

export function isOAuthAccessToken(presented: string): boolean {
  return presented.startsWith(ACCESS_PREFIX);
}

/* ------------------------------------------------------------------ *
 * Discovery documents
 * ------------------------------------------------------------------ */

export function protectedResourceMetadata(): Record<string, unknown> {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [config.publicBaseUrl],
    bearer_methods_supported: ['header'],
    scopes_supported: ['offline_access'],
    resource_name: 'multi-mail-mcp',
    resource_documentation: `${config.publicBaseUrl}/`,
  };
}

export function authorizationServerMetadata(): Record<string, unknown> {
  const base = config.publicBaseUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    // Claude and ChatGPT both prefer a Client ID Metadata Document over
    // registering, and use it only when this is advertised with `none` above.
    client_id_metadata_document_supported: true,
    // Every authorisation response carries `iss` (RFC 9207), which is what
    // lets ChatGPT use its stable callback.
    authorization_response_iss_parameter_supported: true,
    scopes_supported: ['offline_access'],
  };
}

/** RFC 7009: revoke a token; unknown tokens are not an error. */
export function revokeToken(token: string | undefined): void {
  if (!token) return;
  const hash = hashApiKey(token);
  for (const kind of ['refresh', 'access'] as const) {
    const row = oauthTokens.get(hash, kind);
    if (row) {
      // Revoking a refresh token ends the connection; an access token, just itself.
      if (kind === 'refresh') oauthTokens.deleteForGrant(row.grant_id);
      else oauthTokens.delete(hash);
    }
  }
}
