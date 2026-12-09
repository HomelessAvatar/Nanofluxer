// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test } from 'bun:test';
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type JWK } from 'jose';
import { createHttpApp } from '../../src/app';
import { OidcService, type FetchLike } from '../../src/auth/OidcService';
import { loadConfig, type ConfigOverrides } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';

interface MockIdpState {
  issuer: string;
  keyPair: Awaited<ReturnType<typeof generateKeyPair>>;
  publicJwk: JWK;
  kid: string;
  discoveryHits: number;
  jwksHits: number;
  tokenHits: number;
  userinfoHits: number;
  lastTokenParams: URLSearchParams | null;
  lastTokenAuthHeader: string | null;
  nextTokenHandler: (params: URLSearchParams, authHeader: string | null) => Promise<Response>;
  nextUserinfoHandler: ((authHeader: string | null) => Promise<Response>) | null;
}

async function createMockIdp(issuer = 'https://idp.example.com'): Promise<MockIdpState> {
  const keyPair = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(keyPair.publicKey);
  const kid = 'test-key-1';
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const state: MockIdpState = {
    issuer,
    keyPair,
    publicJwk,
    kid,
    discoveryHits: 0,
    jwksHits: 0,
    tokenHits: 0,
    userinfoHits: 0,
    lastTokenParams: null,
    lastTokenAuthHeader: null,
    nextTokenHandler: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    nextUserinfoHandler: null,
  };

  return state;
}

async function signIdToken(
  idp: MockIdpState,
  claims: Record<string, unknown>,
  options: { issuer?: string; audience?: string; expiresIn?: string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: idp.kid, typ: 'JWT' })
    .setIssuedAt()
    .setIssuer(options.issuer ?? idp.issuer)
    .setAudience(options.audience ?? 'fluxer-client')
    .setExpirationTime(options.expiresIn ?? '5m')
    .sign(idp.keyPair.privateKey);
}

function createIdpFetch(idp: MockIdpState): FetchLike {
  const base = idp.issuer.replace(/\/+$/, '');
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === `${base}/.well-known/openid-configuration`) {
      idp.discoveryHits += 1;
      return new Response(
        JSON.stringify({
          issuer: idp.issuer,
          authorization_endpoint: `${base}/oauth2/authorize`,
          token_endpoint: `${base}/oauth2/token`,
          userinfo_endpoint: `${base}/oauth2/userinfo`,
          jwks_uri: `${base}/.well-known/jwks.json`,
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === `${base}/.well-known/jwks.json`) {
      idp.jwksHits += 1;
      const jwks: JSONWebKeySet = { keys: [idp.publicJwk] };
      return new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === `${base}/oauth2/token`) {
      idp.tokenHits += 1;
      const rawBody = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
      const params = new URLSearchParams(rawBody);
      idp.lastTokenParams = params;
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('authorization');
      idp.lastTokenAuthHeader = authHeader;
      return idp.nextTokenHandler(params, authHeader);
    }
    if (url === `${base}/oauth2/userinfo`) {
      idp.userinfoHits += 1;
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('authorization');
      if (idp.nextUserinfoHandler) {
        return idp.nextUserinfoHandler(authHeader);
      }
      return new Response(JSON.stringify({ error: 'not_configured' }), { status: 404 });
    }
    return new Response('Not Found', { status: 404 });
  };
}

interface Harness {
  db: AppDatabase;
  store: EphemeralStore;
  oidcService: OidcService;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: Harness[] = [];

function createOidcHarness(
  idp: MockIdpState,
  overrides: ConfigOverrides = {},
  now: () => number = () => Date.now(),
): Harness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    oidc: {
      enabled: true,
      providerName: 'Authelia',
      issuerUrl: idp.issuer,
      clientId: 'fluxer-client',
      clientSecret: 'fluxer-secret',
      autoRegister: true,
      allowVerifiedEmailLinking: false,
      allowedDomains: [],
    },
    ...overrides,
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0, now });
  const fetchFn = createIdpFetch(idp);
  const oidcService = new OidcService({
    db,
    config,
    snowflakes,
    store,
    fetch: fetchFn,
    now,
  });
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    emailDriver: config.email.driver === 'none' ? undefined : { kind: config.email.driver, async send() {} },
    oidcService,
  });
  const harness = { db, store, oidcService, app };
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
});

describe('OidcService & SSO Routes', () => {
  test('exposes SSO public status on /.well-known/fluxer and /auth/sso/status and enforces sso_only mode', async () => {
    const idp = await createMockIdp();
    const disabledHarness = createOidcHarness(idp, {
      oidc: { enabled: false, issuerUrl: '', clientId: '' },
    });

    const disabledStatusRes = await disabledHarness.app.request('/v1/auth/sso/status');
    expect(disabledStatusRes.status).toBe(200);
    expect(await disabledStatusRes.json()).toEqual({
      enabled: false,
      enforced: false,
      username_from_provider: false,
      display_name: null,
      button_label: null,
      redirect_uri: 'https://chat.example.com/auth/sso/callback',
    });

    const enabledHarness = createOidcHarness(idp, {
      registration: { mode: 'sso_only' },
    });

    const statusRes = await enabledHarness.app.request('/v1/auth/sso/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      enabled: true,
      enforced: true,
      username_from_provider: false,
      display_name: 'Authelia',
      button_label: null,
      redirect_uri: 'https://chat.example.com/auth/sso/callback',
    });

    const wkRes = await enabledHarness.app.request('/.well-known/fluxer');
    expect(wkRes.status).toBe(200);
    const wkBody = (await wkRes.json()) as { sso: Record<string, unknown>; registration: Record<string, unknown> };
    expect(wkBody.sso).toEqual({
      enabled: true,
      enforced: true,
      username_from_provider: false,
      display_name: 'Authelia',
      button_label: null,
      redirect_uri: 'https://chat.example.com/auth/sso/callback',
    });
    expect(wkBody.registration.mode).toBe('closed');

    // Local auth is blocked in sso_only mode
    const localReg = await enabledHarness.app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'local@example.com', username: 'local', password: 'password1234' }),
    });
    expect(localReg.status).toBe(403);
    expect(((await localReg.json()) as { code: string }).code).toBe('SSO_REQUIRED');
  });

  test('performs OIDC discovery (cached), PKCE S256 + state validation, JWKS id_token verification, and provisions user', async () => {
    const idp = await createMockIdp();
    const { app, db } = createOidcHarness(idp, { registration: { mode: 'sso_only' } });

    const startRes = await app.request('/v1/auth/sso/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_to: '/channels/@me' }),
    });
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as {
      authorization_url: string;
      state: string;
      redirect_uri: string;
      client_binding: string;
    };
    expect(startBody.redirect_uri).toBe('https://chat.example.com/auth/sso/callback');
    expect(startBody.state.length).toBeGreaterThanOrEqual(16);
    expect(startBody.client_binding.length).toBeGreaterThanOrEqual(16);

    const authUrl = new URL(startBody.authorization_url);
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe('https://idp.example.com/oauth2/authorize');
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('client_id')).toBe('fluxer-client');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://chat.example.com/auth/sso/callback');
    expect(authUrl.searchParams.get('state')).toBe(startBody.state);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const codeChallenge = authUrl.searchParams.get('code_challenge');
    const nonce = authUrl.searchParams.get('nonce');
    expect(codeChallenge).toBeTruthy();
    expect(nonce).toBeTruthy();
    expect(idp.discoveryHits).toBe(1);

    // Second start uses cached discovery metadata without re-fetching /.well-known/openid-configuration
    const secondStart = await app.request('/v1/auth/sso/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(secondStart.status).toBe(200);
    expect(idp.discoveryHits).toBe(1);

    // Prepare token response validating PKCE code_verifier against code_challenge
    idp.nextTokenHandler = async (params) => {
      const verifier = params.get('code_verifier') ?? '';
      const computedChallenge = createHash('sha256').update(verifier).digest('base64url');
      expect(computedChallenge).toBe(codeChallenge!);
      expect(params.get('code')).toBe('auth-code-123');
      expect(params.get('grant_type')).toBe('authorization_code');
      const idToken = await signIdToken(idp, {
        sub: 'oidc-user-1',
        email: 'Bob@Example.com',
        email_verified: true,
        preferred_username: 'bob_sso',
        name: 'Bob Example',
        nonce,
      });
      return new Response(JSON.stringify({ id_token: idToken, access_token: 'access-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    idp.nextUserinfoHandler = async (authHeader) => {
      expect(authHeader).toBe('Bearer access-1');
      return new Response(
        JSON.stringify({
          sub: 'oidc-user-1',
          email: 'bob@example.com',
          email_verified: true,
          preferred_username: 'bob_sso',
          name: 'Bob Example',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    // Wrong client_binding is rejected without consuming valid state? Wait: state is single-use or checked; test wrong state first
    const badStateRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'auth-code-123', state: 'nonexistent-state', client_binding: startBody.client_binding }),
    });
    expect(badStateRes.status).toBe(400);

    const completeRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'auth-code-123',
        state: startBody.state,
        client_binding: startBody.client_binding,
      }),
    });
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as {
      token: string;
      user_id: string;
      redirect_to: string;
      user: { id: string; username: string; global_name: string | null };
    };
    expect(completeBody.token.startsWith('flx_')).toBe(true);
    expect(completeBody.redirect_to).toBe('/channels/@me');
    expect(completeBody.user.username).toBe('bob_sso');
    expect(idp.jwksHits).toBe(1);

    // State is single-use: replaying the same state must fail
    const replayRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'auth-code-123',
        state: startBody.state,
        client_binding: startBody.client_binding,
      }),
    });
    expect(replayRes.status).toBe(400);

    // Issued token authenticates /v1/users/@me
    const meRes = await app.request('/v1/users/@me', {
      headers: { Authorization: completeBody.token },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { id: string; email: string; verified: boolean; traits: string[] };
    expect(meBody.id).toBe(completeBody.user_id);
    expect(meBody.email).toBe('bob@example.com');
    expect(meBody.verified).toBe(true);
    expect(meBody.traits).toContain('sso');
    expect(meBody.traits).toContain('sso_identity:oidc');

    // user_oidc_links row was persisted
    const linkRow = db.sqlite
      .query('SELECT user_id, issuer, subject, email FROM user_oidc_links WHERE subject = ?')
      .get('oidc-user-1') as { user_id: string; issuer: string; subject: string; email: string } | null;
    expect(linkRow).toEqual({
      user_id: completeBody.user_id,
      issuer: 'https://idp.example.com',
      subject: 'oidc-user-1',
      email: 'bob@example.com',
    });

    // Subsequent login via GET /auth/callback with same (issuer, sub) requires client_binding and logs into the SAME user
    const thirdStart = (await (
      await app.request('/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { authorization_url: string; state: string; client_binding: string };
    const thirdNonce = new URL(thirdStart.authorization_url).searchParams.get('nonce');

    idp.nextTokenHandler = async () => {
      const idToken = await signIdToken(idp, {
        sub: 'oidc-user-1',
        email: 'bob@example.com',
        email_verified: true,
        nonce: thirdNonce,
      });
      return new Response(JSON.stringify({ id_token: idToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const callbackRes = await app.request(
      `/auth/callback?code=callback-code&state=${encodeURIComponent(thirdStart.state)}&client_binding=${encodeURIComponent(thirdStart.client_binding)}`,
    );
    expect(callbackRes.status).toBe(200);
    const callbackBody = (await callbackRes.json()) as { token: string; user_id: string };
    expect(callbackBody.user_id).toBe(completeBody.user_id);
    expect(callbackBody.token.startsWith('flx_')).toBe(true);
  });

  test('Review Focus #1: rejects OIDC login with 403 when email matches existing local user and email_verified is false or omitted', async () => {
    const idp = await createMockIdp();
    const { app, db } = createOidcHarness(idp, {
      registration: { mode: 'open' },
      oidc: {
        enabled: true,
        providerName: 'Authelia',
        issuerUrl: idp.issuer,
        clientId: 'fluxer-client',
        clientSecret: 'fluxer-secret',
        autoRegister: true,
        allowVerifiedEmailLinking: true, // Even with linking enabled, unverified email MUST NEVER link!
        allowedDomains: [],
      },
    });

    // Create existing local user alice@example.com
    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@example.com',
        username: 'alice',
        password: 'alice-strong-password',
      }),
    });
    expect(regRes.status).toBe(200);
    const aliceReg = (await regRes.json()) as { user_id: string };

    const sessionCountBefore = (
      db.sqlite.query('SELECT COUNT(*) as c FROM sessions WHERE user_id = ?').get(aliceReg.user_id) as { c: number }
    ).c;

    // Attempt 1: email_verified: false in id_token + userinfo
    const start1 = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { authorization_url: string; state: string; client_binding: string };
    const nonce1 = new URL(start1.authorization_url).searchParams.get('nonce');

    idp.nextTokenHandler = async () => {
      const idToken = await signIdToken(idp, {
        sub: 'oidc-999',
        email: 'alice@example.com',
        email_verified: false,
        nonce: nonce1,
      });
      return new Response(JSON.stringify({ id_token: idToken, access_token: 'tok-unverified' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    idp.nextUserinfoHandler = async () =>
      new Response(JSON.stringify({ sub: 'oidc-999', email: 'alice@example.com', email_verified: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const attack1Res = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'code-attack-1',
        state: start1.state,
        client_binding: start1.client_binding,
      }),
    });
    expect(attack1Res.status).toBe(403);

    // Attempt 2: email_verified omitted completely
    const start2 = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { authorization_url: string; state: string; client_binding: string };
    const nonce2 = new URL(start2.authorization_url).searchParams.get('nonce');

    idp.nextTokenHandler = async () => {
      const idToken = await signIdToken(idp, {
        sub: 'oidc-999',
        email: 'alice@example.com',
        nonce: nonce2,
      });
      return new Response(JSON.stringify({ id_token: idToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    idp.nextUserinfoHandler = null;

    const attack2Res = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'code-attack-2',
        state: start2.state,
        client_binding: start2.client_binding,
      }),
    });
    expect(attack2Res.status).toBe(403);

    // Verify zero new sessions for Alice and zero rows in user_oidc_links
    const sessionCountAfter = (
      db.sqlite.query('SELECT COUNT(*) as c FROM sessions WHERE user_id = ?').get(aliceReg.user_id) as { c: number }
    ).c;
    expect(sessionCountAfter).toBe(sessionCountBefore);

    const oidcLinks = db.sqlite.query('SELECT * FROM user_oidc_links').all();
    expect(oidcLinks).toEqual([]);
  });

  test('links existing user ONLY when email_verified === true and allowVerifiedEmailLinking === true; blocks when allowVerifiedEmailLinking === false', async () => {
    const idp = await createMockIdp();

    // Policy A: allowVerifiedEmailLinking = false (default) rejects even when email_verified: true
    const disallowHarness = createOidcHarness(idp, {
      registration: { mode: 'open' },
      oidc: {
        enabled: true,
        providerName: 'Authelia',
        issuerUrl: idp.issuer,
        clientId: 'fluxer-client',
        clientSecret: 'fluxer-secret',
        autoRegister: true,
        allowVerifiedEmailLinking: false,
        allowedDomains: [],
      },
    });
    await disallowHarness.app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'carol@example.com', username: 'carol', password: 'password1234' }),
    });
    const s1 = await disallowHarness.oidcService.startLogin();
    const n1 = new URL(s1.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-carol',
            email: 'carol@example.com',
            email_verified: true,
            nonce: n1,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    await expect(
      disallowHarness.oidcService.completeLogin('c1', s1.state, { clientBinding: s1.client_binding }),
    ).rejects.toMatchObject({ status: 403 });
    expect(disallowHarness.db.sqlite.query('SELECT * FROM user_oidc_links').all()).toEqual([]);

    // Policy B: allowVerifiedEmailLinking = true links cleanly when email_verified: true
    const allowHarness = createOidcHarness(idp, {
      registration: { mode: 'open' },
      oidc: {
        enabled: true,
        providerName: 'Authelia',
        issuerUrl: idp.issuer,
        clientId: 'fluxer-client',
        clientSecret: 'fluxer-secret',
        autoRegister: true,
        allowVerifiedEmailLinking: true,
        allowedDomains: [],
      },
    });
    const regCarol = (await (
      await allowHarness.app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'carol@example.com', username: 'carol', password: 'password1234' }),
      })
    ).json()) as { user_id: string };

    const s2 = await allowHarness.oidcService.startLogin();
    const n2 = new URL(s2.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-carol',
            email: 'carol@example.com',
            email_verified: true,
            nonce: n2,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const linkedSession = await allowHarness.oidcService.completeLogin('c2', s2.state, {
      clientBinding: s2.client_binding,
    });
    expect('token' in linkedSession).toBe(true);
    if (!('token' in linkedSession)) throw new Error('Expected session response');
    expect(linkedSession.user_id).toBe(regCarol.user_id);
    expect(linkedSession.token.startsWith('flx_')).toBe(true);
    const linkRow = allowHarness.db.sqlite
      .query('SELECT user_id, subject FROM user_oidc_links WHERE subject = ?')
      .get('oidc-carol') as { user_id: string; subject: string } | null;
    expect(linkRow).toEqual({ user_id: regCarol.user_id, subject: 'oidc-carol' });
  });

  test('enforces allowedDomains, autoRegister=false, id_token signature verification, and explicit authenticated linking', async () => {
    const idp = await createMockIdp();
    const { app, db, oidcService } = createOidcHarness(idp, {
      registration: { mode: 'open' },
      oidc: {
        enabled: true,
        providerName: 'Authelia',
        issuerUrl: idp.issuer,
        clientId: 'fluxer-client',
        clientSecret: 'fluxer-secret',
        autoRegister: false,
        allowVerifiedEmailLinking: false,
        allowedDomains: ['corp.example'],
      },
    });

    // 1. Disallowed email domain is rejected with 403
    const s1 = await oidcService.startLogin();
    const n1 = new URL(s1.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-ext',
            email: 'intruder@gmail.com',
            email_verified: true,
            nonce: n1,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    await expect(
      oidcService.completeLogin('c-domain', s1.state, { clientBinding: s1.client_binding }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Allowed domain with autoRegister=false and no existing user rejects with 403
    const s2 = await oidcService.startLogin();
    const n2 = new URL(s2.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-corp-new',
            email: 'newbie@corp.example',
            email_verified: true,
            nonce: n2,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    await expect(
      oidcService.completeLogin('c-autoreg', s2.state, { clientBinding: s2.client_binding }),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Invalid JWT signature (signed with wrong key) is rejected
    const rogueKeyPair = await generateKeyPair('RS256');
    const s3 = await oidcService.startLogin();
    const n3 = new URL(s3.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () => {
      const badJwt = await new SignJWT({
        sub: 'oidc-forged',
        email: 'admin@corp.example',
        email_verified: true,
        nonce: n3,
      })
        .setProtectedHeader({ alg: 'RS256', kid: idp.kid, typ: 'JWT' })
        .setIssuedAt()
        .setIssuer(idp.issuer)
        .setAudience('fluxer-client')
        .setExpirationTime('5m')
        .sign(rogueKeyPair.privateKey);
      return new Response(JSON.stringify({ id_token: badJwt }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    await expect(
      oidcService.completeLogin('c-bad-sig', s3.state, { clientBinding: s3.client_binding }),
    ).rejects.toMatchObject({ status: 400 });

    // 4. Explicit authenticated linking attaches (issuer, sub) to the logged-in user
    const regUser = (await (
      await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'dave@corp.example', username: 'dave', password: 'password1234' }),
      })
    ).json()) as { user_id: string };

    const linkStart = await oidcService.startLogin('/settings', { userId: regUser.user_id });
    const linkNonce = new URL(linkStart.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-dave-sub',
            email: 'dave@corp.example',
            email_verified: true,
            nonce: linkNonce,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const linkResult = await oidcService.completeLogin('c-link', linkStart.state, {
      clientBinding: linkStart.client_binding,
    });
    expect(linkResult).toEqual({ linked: true, redirect_to: '/settings' });

    const storedLink = db.sqlite
      .query('SELECT user_id FROM user_oidc_links WHERE subject = ?')
      .get('oidc-dave-sub') as { user_id: string } | null;
    expect(storedLink?.user_id).toBe(regUser.user_id);

    // 5. Wrong client_binding and nonce mismatch are rejected
    const s4 = await oidcService.startLogin();
    await expect(
      oidcService.completeLogin('c-bind', s4.state, { clientBinding: 'wrong-client-binding' }),
    ).rejects.toMatchObject({ status: 400 });

    const s5 = await oidcService.startLogin();
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-dave-sub',
            email: 'dave@corp.example',
            email_verified: true,
            nonce: 'wrong-nonce',
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    await expect(
      oidcService.completeLogin('c-nonce', s5.state, { clientBinding: s5.client_binding }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('Round 1 security fixes: requires client_binding (except mobile callback), requires id_token + nonce + jwks_uri, and blocks unverified-local pre-hijacking', async () => {
    const idp = await createMockIdp();
    const { app, db } = createOidcHarness(idp, {
      email: { driver: 'resend', resendApiKey: 're_test' },
      registration: { mode: 'open' },
      oidc: {
        enabled: true,
        providerName: 'Authelia',
        issuerUrl: idp.issuer,
        clientId: 'fluxer-client',
        clientSecret: 'fluxer-secret',
        autoRegister: true,
        allowVerifiedEmailLinking: true,
        allowedDomains: [],
      },
    });

    // 1. Omitted and null client_binding on POST /v1/auth/sso/complete are rejected; GET /auth/callback cannot bypass client_binding
    const startOmitted = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { state: string };

    const omittedRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'c1', state: startOmitted.state }),
    });
    expect(omittedRes.status).toBe(400);

    const startNull = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { state: string };

    const nullRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'c2', state: startNull.state, client_binding: null }),
    });
    expect(nullRes.status).toBe(400);

    const startCallback = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { state: string };

    const callbackBypassRes = await app.request(
      `/auth/callback?code=c3&state=${encodeURIComponent(startCallback.state)}`,
    );
    expect(callbackBypassRes.status).toBe(400);
    expect(idp.tokenHits).toBe(0);

    // Mobile callback redirect_uri ('fluxer://auth/sso/callback') permits omitting client_binding
    const mobileStart = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uri: 'fluxer://auth/sso/callback' }),
      })
    ).json()) as { authorization_url: string; state: string };
    const mobileNonce = new URL(mobileStart.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'mobile-user-1',
            email: 'mobile@example.com',
            email_verified: true,
            nonce: mobileNonce,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const mobileComplete = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'c-mobile', state: mobileStart.state }),
    });
    expect(mobileComplete.status).toBe(200);

    // 2. Omitted nonce in id_token is rejected; missing id_token (access_token only) is rejected
    const startNoNonce = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { state: string; client_binding: string };
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'no-nonce-user',
            email: 'nononce@example.com',
            email_verified: true,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const noNonceRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'c-no-nonce',
        state: startNoNonce.state,
        client_binding: startNoNonce.client_binding,
      }),
    });
    expect(noNonceRes.status).toBe(400);

    const startNoIdToken = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { state: string; client_binding: string };
    idp.nextTokenHandler = async () =>
      new Response(JSON.stringify({ access_token: 'only-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    idp.nextUserinfoHandler = async () =>
      new Response(
        JSON.stringify({ sub: 'userinfo-only', email: 'u@example.com', email_verified: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const noIdTokenRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'c-no-id-token',
        state: startNoIdToken.state,
        client_binding: startNoIdToken.client_binding,
      }),
    });
    expect(noIdTokenRes.status).toBe(400);

    // 3. Discovery without jwks_uri is rejected with 503
    const noJwksConfig = loadConfig({
      server: { publicUrl: 'https://chat.example.com' },
      oidc: {
        enabled: true,
        providerName: 'NoJWKS',
        issuerUrl: 'https://no-jwks.example.com',
        clientId: 'c1',
      },
    });
    const noJwksOidc = new OidcService({
      db,
      config: noJwksConfig,
      snowflakes: new SnowflakeGenerator({ workerId: 2 }),
      store: new EphemeralStore({ cleanupIntervalMs: 0 }),
      fetch: async () =>
        new Response(
          JSON.stringify({
            issuer: 'https://no-jwks.example.com',
            authorization_endpoint: 'https://no-jwks.example.com/auth',
            token_endpoint: 'https://no-jwks.example.com/token',
            userinfo_endpoint: 'https://no-jwks.example.com/userinfo',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await expect(noJwksOidc.startLogin()).rejects.toMatchObject({ status: 503 });

    // 4. Pre-hijacking risk: attacker registers victim@example.com locally (email_verified = 0 when email.driver !== 'none')
    const squatterRegRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'victim@example.com',
        username: 'victim_squatter',
        password: 'attacker-password-123',
      }),
    });
    expect(squatterRegRes.status).toBe(200);
    const squatterReg = (await squatterRegRes.json()) as { user_id: string };

    const squatterRow = db.sqlite
      .query('SELECT email_verified FROM users WHERE id = ?')
      .get(squatterReg.user_id) as { email_verified: number };
    expect(squatterRow.email_verified).toBe(0);

    const victimStart = (await (
      await app.request('/v1/auth/sso/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { authorization_url: string; state: string; client_binding: string };
    const victimNonce = new URL(victimStart.authorization_url).searchParams.get('nonce');
    idp.nextTokenHandler = async () =>
      new Response(
        JSON.stringify({
          id_token: await signIdToken(idp, {
            sub: 'oidc-victim-real',
            email: 'victim@example.com',
            email_verified: true,
            nonce: victimNonce,
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const preHijackRes = await app.request('/v1/auth/sso/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'c-victim',
        state: victimStart.state,
        client_binding: victimStart.client_binding,
      }),
    });
    expect(preHijackRes.status).toBe(403);
    const victimLink = db.sqlite
      .query('SELECT * FROM user_oidc_links WHERE subject = ?')
      .get('oidc-victim-real');
    expect(victimLink).toBeNull();
  });
});
