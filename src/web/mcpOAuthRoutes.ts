import { Hono } from 'hono';
import type { Context } from 'hono';
import { currentUser } from '../auth.js';
import { CONSENT_STATE_TTL } from '../config.js';
import { signToken, verifyToken } from '../crypto.js';
import { now } from '../db/index.js';
import { audit, oauthClients } from '../db/repo.js';
import {
  authorizationServerMetadata,
  checkAuthorizationRequest,
  exchangeCode,
  issueCode,
  OAuthError,
  protectedResourceMetadata,
  redirectHost,
  redirectWith,
  refreshTokens,
  registerClient,
  revokeToken,
  type AuthorizationRequest,
} from '../oauth/mcpAuth.js';
import { accountName, listAccounts } from '../service.js';
import { consentPage, messagePage } from './views.js';

export const mcpOAuthRoutes = new Hono();

/**
 * Discovery and the token endpoints are called from other servers, and the
 * MCP Inspector calls them from a browser; none of them carries a cookie, so
 * an open CORS policy grants nothing a plain HTTP client does not have.
 */
function cors(c: Context): void {
  c.header('access-control-allow-origin', '*');
  c.header('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version');
  c.header('access-control-allow-methods', 'GET, POST, OPTIONS');
}

function oauthJsonError(c: Context, err: unknown): Response {
  cors(c);
  if (err instanceof OAuthError) {
    return c.json({ error: err.code, error_description: err.message }, err.status as 400);
  }
  console.error('[oauth] unexpected failure', err);
  return c.json({ error: 'server_error', error_description: 'Unexpected error.' }, 500);
}

/** Form or JSON, whichever the client sent. */
async function bodyOf(c: Context): Promise<Record<string, string | undefined>> {
  const type = c.req.header('content-type') ?? '';
  if (type.includes('application/json')) {
    const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(json).map(([k, v]) => [k, typeof v === 'string' ? v : undefined]),
    );
  }
  const form = await c.req.parseBody().catch(() => ({}));
  return Object.fromEntries(
    Object.entries(form).map(([k, v]) => [k, typeof v === 'string' ? v : undefined]),
  );
}

/* ------------------------------------------------------------------ *
 * Discovery
 * ------------------------------------------------------------------ */

// Clients look in several places: the bare well-known path, one with the
// resource path appended (RFC 9728 §3.1), and the OpenID name. Answer all.
mcpOAuthRoutes.on(['GET', 'OPTIONS'], '/.well-known/oauth-protected-resource/*', (c) => {
  cors(c);
  return c.req.method === 'OPTIONS' ? c.body(null, 204) : c.json(protectedResourceMetadata());
});
mcpOAuthRoutes.on(['GET', 'OPTIONS'], '/.well-known/oauth-protected-resource', (c) => {
  cors(c);
  return c.req.method === 'OPTIONS' ? c.body(null, 204) : c.json(protectedResourceMetadata());
});
for (const path of [
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/*',
  '/.well-known/openid-configuration',
  '/.well-known/openid-configuration/*',
  '/mcp/.well-known/openid-configuration',
]) {
  mcpOAuthRoutes.on(['GET', 'OPTIONS'], path, (c) => {
    cors(c);
    return c.req.method === 'OPTIONS' ? c.body(null, 204) : c.json(authorizationServerMetadata());
  });
}

/* ------------------------------------------------------------------ *
 * Registration (RFC 7591)
 * ------------------------------------------------------------------ */

mcpOAuthRoutes.options('/oauth/register', (c) => {
  cors(c);
  return c.body(null, 204);
});

mcpOAuthRoutes.post('/oauth/register', async (c) => {
  try {
    const client = registerClient(await c.req.json().catch(() => ({})));
    cors(c);
    return c.json(
      {
        client_id: client.id,
        client_id_issued_at: client.created_at,
        client_name: client.name,
        redirect_uris: JSON.parse(client.redirect_uris),
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  } catch (err) {
    return oauthJsonError(c, err);
  }
});

/* ------------------------------------------------------------------ *
 * Authorisation: the consent page
 * ------------------------------------------------------------------ */

interface ConsentPayload extends Record<string, unknown> {
  k: 'mcp_consent';
  exp: number;
  uid: string;
  cid: string;
  ru: string;
  cc: string;
  st?: string;
}

mcpOAuthRoutes.get('/oauth/authorize', async (c) => {
  const checked = await checkAuthorizationRequest(c.req.query());
  if (!checked.ok) {
    if (checked.fatal || !checked.redirectUri) {
      return c.html(messagePage('Cannot connect', 'This connection request is not valid', checked.description, 'err'), 400);
    }
    return c.redirect(
      redirectWith(checked.redirectUri, {
        error: checked.error,
        error_description: checked.description,
        state: c.req.query('state'),
      }),
    );
  }

  const user = currentUser(c);
  if (!user) {
    // Sign in first, then come back to this exact request.
    const back = new URL(c.req.url);
    return c.redirect(`/login?returnTo=${encodeURIComponent(back.pathname + back.search)}`);
  }

  const { client, request } = checked;
  const token = signToken({
    k: 'mcp_consent',
    exp: now() + CONSENT_STATE_TTL,
    uid: user.id,
    cid: request.clientId,
    ru: request.redirectUri,
    cc: request.codeChallenge,
    ...(request.state !== undefined ? { st: request.state } : {}),
  } satisfies ConsentPayload);

  return c.html(
    consentPage({
      user,
      clientName: client.name,
      destination: redirectHost(request.redirectUri),
      accounts: listAccounts(user).map(accountName),
      token,
    }),
  );
});

mcpOAuthRoutes.post('/oauth/authorize', async (c) => {
  const form = await bodyOf(c);
  const payload = verifyToken<ConsentPayload>(form.token ?? '', 'mcp_consent');
  const user = currentUser(c);
  if (!payload || !user || user.id !== payload.uid) {
    return c.html(
      messagePage('Session expired', 'That request timed out', 'Go back to the application and connect again.', 'err'),
      400,
    );
  }
  // A metadata-document client was fetched and stored when the page was shown.
  const client = oauthClients.byId(payload.cid);
  if (!client) {
    return c.html(messagePage('Cannot connect', 'Unknown application', 'Remove the connector and add it again.', 'err'), 400);
  }

  if (form.decision !== 'allow') {
    return c.redirect(
      redirectWith(payload.ru, { error: 'access_denied', error_description: 'The user declined.', state: payload.st }),
    );
  }

  const request: AuthorizationRequest = {
    clientId: payload.cid,
    redirectUri: payload.ru,
    codeChallenge: payload.cc,
    state: payload.st,
  };
  const code = issueCode(user, request);
  audit('oauth.allowed', { userId: user.id, detail: `${client.name} (${client.id})` });
  return c.redirect(redirectWith(payload.ru, { code, state: payload.st }));
});

/* ------------------------------------------------------------------ *
 * Token and revocation
 * ------------------------------------------------------------------ */

mcpOAuthRoutes.options('/oauth/token', (c) => {
  cors(c);
  return c.body(null, 204);
});

mcpOAuthRoutes.post('/oauth/token', async (c) => {
  const body = await bodyOf(c);
  try {
    let tokens;
    if (body.grant_type === 'authorization_code') {
      tokens = exchangeCode({
        code: body.code,
        clientId: body.client_id,
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
      });
    } else if (body.grant_type === 'refresh_token') {
      tokens = refreshTokens({ refreshToken: body.refresh_token, clientId: body.client_id });
    } else {
      throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
    }
    cors(c);
    c.header('cache-control', 'no-store');
    return c.json(tokens);
  } catch (err) {
    return oauthJsonError(c, err);
  }
});

mcpOAuthRoutes.options('/oauth/revoke', (c) => {
  cors(c);
  return c.body(null, 204);
});

mcpOAuthRoutes.post('/oauth/revoke', async (c) => {
  revokeToken((await bodyOf(c)).token);
  cors(c);
  return c.body(null, 200);
});
