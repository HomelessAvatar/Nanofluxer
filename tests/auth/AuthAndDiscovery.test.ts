// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { AuthService } from '../../src/auth/AuthService';
import { OidcService } from '../../src/auth/OidcService';
import { loadConfig, type ConfigOverrides } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { NoopEmailDriver, type EmailDriver, type EmailMessage } from '../../src/email/EmailDriver';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus, type DomainEvent } from '../../src/runtime/EventBus';

class MemoryEmailDriver implements EmailDriver {
  readonly kind = 'resend' as const;
  readonly sent: EmailMessage[] = [];

  async send(msg: EmailMessage): Promise<void> {
    this.sent.push(msg);
  }
}

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  email: MemoryEmailDriver;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];

function createHarness(
  overrides: ConfigOverrides = {},
  emailDriver?: EmailDriver,
  extra?: {
    ssoProvider?: Parameters<typeof createHttpApp>[0]['ssoProvider'];
    pushConfigProvider?: Parameters<typeof createHttpApp>[0]['pushConfigProvider'];
  },
): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    ...overrides,
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const email = new MemoryEmailDriver();
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    emailDriver: emailDriver ?? (config.email.driver === 'none' ? undefined : email),
    ssoProvider: extra?.ssoProvider,
    pushConfigProvider: extra?.pushConfigProvider,
  });
  const harness = { db, store, email, app };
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

describe('Instance Discovery (/.well-known/fluxer)', () => {
  test('returns Fluxer-compatible discovery payload at /.well-known/fluxer and /v1/.well-known/fluxer', async () => {
    const { app } = createHarness();

    const res = await app.request('/.well-known/fluxer');
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const body = (await res.json()) as Record<string, any>;
    expect(body.codename).toBe('tungsten');
    expect(body.api_code_version).toBe(1);
    expect(body.endpoints).toMatchObject({
      api: 'https://chat.example.com/v1',
      api_client: 'https://chat.example.com/v1',
      api_public: 'https://chat.example.com/v1',
      gateway: 'wss://chat.example.com/gateway',
      media: 'https://chat.example.com/media',
      static_cdn: 'https://chat.example.com/brand/static',
    });
    expect(body.features).toMatchObject({
      proxy_attachments_through_api: true,
      voice_enabled: true,
      self_hosted: true,
      emails_enabled: false,
    });
    expect(body.sso).toMatchObject({
      enabled: false,
      enforced: false,
    });
    expect(body.registration).toMatchObject({
      mode: 'open',
      admin_registration_urls_enabled: false,
    });
    expect(typeof body.push.public_vapid_key).toBe('string');
    expect(body.push.public_vapid_key.length).toBeGreaterThan(0);
    expect(body.push.delivery_mode).toBe('direct');

    const v1Res = await app.request('/v1/.well-known/fluxer');
    expect(v1Res.status).toBe(200);
    expect(((await v1Res.json()) as Record<string, any>).api_code_version).toBe(1);
  });

  test('serves default avatars and hands emojis and badges to the Fluxer CDN', async () => {
    const { app } = createHarness();
    const avatars = new Set<string>();
    for (let index = 0; index < 6; index += 1) {
      const res = await app.request(`/brand/static/avatars/${index}.png`);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/png');
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.subarray(1, 4).toString()).toBe('PNG');
      avatars.add(bytes.toString('base64'));
    }
    expect(avatars.size).toBe(6);
    expect((await app.request('/brand/static/avatars/6.png')).status).toBe(404);

    const emoji = await app.request('/brand/static/emoji/1f600.svg?v=2');
    expect(emoji.status).toBe(302);
    expect(emoji.headers.get('Location')).toBe('https://fluxerstatic.com/emoji/1f600.svg?v=2');
    const badge = await app.request('/brand/static/badges/abc123.webp');
    expect(badge.headers.get('Location')).toBe('https://fluxerstatic.com/badges/abc123.webp');
    for (const path of ['other/a.png', 'emoji/%2e%2e%2fa.svg', 'emoji/a.html']) {
      expect((await app.request(`/brand/static/${path}`)).status).toBe(404);
    }
  });

  test('announces a configured static CDN', async () => {
    const { app } = createHarness({ server: { publicUrl: 'https://chat.example.com', staticCdnUrl: 'https://static.example.com/' } });
    const body = (await (await app.request('/.well-known/fluxer')).json()) as Record<string, any>;
    expect(body.endpoints.static_cdn).toBe('https://static.example.com');
  });

  test('supports optional ssoProvider and pushConfigProvider hooks', async () => {
    const { app } = createHarness(
      { email: { driver: 'resend', resendApiKey: 're_123' }, registration: { mode: 'sso_only' } },
      undefined,
      {
        ssoProvider: () => ({
          enabled: true,
          enforced: true,
          username_from_provider: true,
          display_name: 'Authelia',
          button_label: 'Continue with Authelia',
          redirect_uri: 'https://chat.example.com/auth/sso/callback',
        }),
        pushConfigProvider: () => ({
          public_vapid_key: 'BTestVapidPublicKey',
          delivery_mode: 'direct',
        }),
      },
    );

    const res = await app.request('/.well-known/fluxer');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.features.emails_enabled).toBe(true);
    expect(body.sso).toEqual({
      enabled: true,
      enforced: true,
      username_from_provider: true,
      display_name: 'Authelia',
      button_label: 'Continue with Authelia',
      redirect_uri: 'https://chat.example.com/auth/sso/callback',
    });
    expect(body.push).toEqual({
      public_vapid_key: 'BTestVapidPublicKey',
      delivery_mode: 'direct',
    });
    expect(body.registration.mode).toBe('closed');
  });
});

describe('Local Auth & /users/@me', () => {
  test('open registration hashes password with argon2id, returns session, serves /v1/users/@me and /users/@me, and supports login/logout', async () => {
    const { app, db } = createHarness();

    // Unauthenticated /users/@me returns 401
    const unauthRes = await app.request('/v1/users/@me');
    expect(unauthRes.status).toBe(401);

    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'Alice@Example.com',
        username: 'alice',
        global_name: 'Alice',
        password: 'correct-horse-battery-staple',
        consent: true,
      }),
    });
    expect(regRes.status).toBe(200);
    const regBody = (await regRes.json()) as {
      token: string;
      user_id: string;
      user: { id: string; username: string; discriminator: string; global_name: string | null };
    };
    expect(regBody.token.startsWith('flx_')).toBe(true);
    expect(regBody.user_id).toBe(regBody.user.id);
    expect(regBody.user.username).toBe('alice');

    // Stored password hash must be argon2id and never plaintext; email auto-verified when email.driver === 'none'
    const storedUser = db.sqlite
      .query('SELECT email, email_verified, password_hash FROM users WHERE id = ?')
      .get(regBody.user_id) as { email: string; email_verified: number; password_hash: string };
    expect(storedUser.email).toBe('alice@example.com');
    expect(storedUser.email_verified).toBe(1);
    expect(storedUser.password_hash.startsWith('$argon2id$')).toBe(true);

    // /v1/users/@me works with raw session token or Bearer prefix
    const meRes = await app.request('/v1/users/@me', {
      headers: { Authorization: regBody.token },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as Record<string, any>;
    expect(meBody.id).toBe(regBody.user_id);
    expect(meBody.email).toBe('alice@example.com');
    expect(meBody.verified).toBe(true);
    expect(meBody.mfa_enabled).toBe(false);

    // Mounted on / as well as /v1
    const rootMeRes = await app.request('/users/@me', {
      headers: { Authorization: `Bearer ${regBody.token}` },
    });
    expect(rootMeRes.status).toBe(200);

    // Wrong password fails with 400 VALIDATION_ERROR
    const badLoginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'wrong-password' }),
    });
    expect(badLoginRes.status).toBe(400);

    // Valid login issues new token
    const loginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice@example.com', password: 'correct-horse-battery-staple' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { token: string; user_id: string };
    expect(loginBody.token).not.toBe(regBody.token);
    expect(loginBody.user_id).toBe(regBody.user_id);

    // Logout revokes the token
    const logoutRes = await app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { Authorization: loginBody.token },
    });
    expect(logoutRes.status).toBe(204);

    const afterLogoutRes = await app.request('/v1/users/@me', {
      headers: { Authorization: loginBody.token },
    });
    expect(afterLogoutRes.status).toBe(401);
  });

  test('invite_only mode requires valid invite code and increments invite uses', async () => {
    const { app, db } = createHarness({ registration: { mode: 'invite_only' } });

    const missingInviteRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'bob@example.com',
        username: 'bob',
        password: 'password1234',
      }),
    });
    expect(missingInviteRes.status).toBe(403);
    expect(((await missingInviteRes.json()) as { code: string }).code).toBe('REGISTRATION_CLOSED');

    const badInviteRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'bob@example.com',
        username: 'bob',
        password: 'password1234',
        invite_code: 'NOPE',
      }),
    });
    expect(badInviteRes.status).toBe(400);
    expect(((await badInviteRes.json()) as { code: string }).code).toBe('UNKNOWN_INVITE');

    db.sqlite
      .query('INSERT INTO invites (code, type, max_uses, uses) VALUES (?, 0, 1, 0)')
      .run('INVITE1');

    const okRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'bob@example.com',
        username: 'bob',
        password: 'password1234',
        invite_code: 'INVITE1',
      }),
    });
    expect(okRes.status).toBe(200);

    // Invite is now exhausted (max_uses = 1)
    const secondRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'carol@example.com',
        username: 'carol',
        password: 'password1234',
        invite_code: 'INVITE1',
      }),
    });
    expect(secondRes.status).toBe(400);
    expect(((await secondRes.json()) as { code: string }).code).toBe('UNKNOWN_INVITE');
  });

  test('sso_only mode rejects local registration and local password login with SSO_REQUIRED', async () => {
    const { app } = createHarness({ registration: { mode: 'sso_only' } });

    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'dave@example.com',
        username: 'dave',
        password: 'password1234',
      }),
    });
    expect(regRes.status).toBe(403);
    expect(((await regRes.json()) as { code: string }).code).toBe('SSO_REQUIRED');

    const loginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'dave@example.com',
        password: 'password1234',
      }),
    });
    expect(loginRes.status).toBe(403);
    expect(((await loginRes.json()) as { code: string }).code).toBe('SSO_REQUIRED');
  });

  test('email verification & password reset flow works when email.driver !== none', async () => {
    const { app, email } = createHarness({
      email: { driver: 'resend', resendApiKey: 're_test' },
      registration: { mode: 'open', requireEmailVerification: true },
    });

    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'eve@example.com',
        username: 'eve',
        password: 'initial-password-123',
      }),
    });
    expect(regRes.status).toBe(200);
    const regBody = (await regRes.json()) as { token: string; user_id: string };
    expect(email.sent.length).toBe(1);
    expect(email.sent[0]?.to).toBe('eve@example.com');

    // Extract 64-hex verification token from email text
    const verifyTokenMatch = email.sent[0]?.text.match(/[a-f0-9]{64}/);
    expect(verifyTokenMatch).not.toBeNull();
    const verifyToken = verifyTokenMatch![0];

    // Before verification, /users/@me shows verified: false and login is blocked by requireEmailVerification
    const meBefore = (await (
      await app.request('/v1/users/@me', { headers: { Authorization: regBody.token } })
    ).json()) as { verified: boolean };
    expect(meBefore.verified).toBe(false);

    const unverifiedLoginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'eve@example.com', password: 'initial-password-123' }),
    });
    expect(unverifiedLoginRes.status).toBe(403);
    expect(((await unverifiedLoginRes.json()) as { code: string }).code).toBe('EMAIL_VERIFICATION_REQUIRED');

    // Resend verification email issues a fresh token and supersedes the old one
    const resendRes = await app.request('/v1/auth/verify/resend', {
      method: 'POST',
      headers: { Authorization: regBody.token },
    });
    expect(resendRes.status).toBe(204);
    expect(email.sent.length).toBe(2);

    const resentTokenMatch = email.sent[1]?.text.match(/[a-f0-9]{64}/);
    expect(resentTokenMatch).not.toBeNull();
    const resentVerifyToken = resentTokenMatch![0];

    const staleVerifyRes = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: verifyToken }),
    });
    expect(staleVerifyRes.status).toBe(400);

    // Verify with resent token succeeds and is single-use
    const verifyRes = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resentVerifyToken }),
    });
    expect(verifyRes.status).toBe(204);

    const reuseVerifyRes = await app.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resentVerifyToken }),
    });
    expect(reuseVerifyRes.status).toBe(400);

    const meAfter = (await (
      await app.request('/v1/users/@me', { headers: { Authorization: regBody.token } })
    ).json()) as { verified: boolean };
    expect(meAfter.verified).toBe(true);

    // Forgot password sends reset token
    const forgotRes = await app.request('/v1/auth/forgot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'eve@example.com' }),
    });
    expect(forgotRes.status).toBe(204);
    expect(email.sent.length).toBe(3);

    const resetTokenMatch = email.sent[2]?.text.match(/[a-f0-9]{64}/);
    expect(resetTokenMatch).not.toBeNull();
    const resetToken = resetTokenMatch![0];

    const checkValidRes = await app.request(`/v1/auth/reset/${resetToken}`);
    expect(checkValidRes.status).toBe(200);
    expect(await checkValidRes.json()).toEqual({ valid: true });

    const resetRes = await app.request('/v1/auth/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resetToken, password: 'new-strong-password-456' }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as { token: string; user_id: string };
    expect(resetBody.user_id).toBe(regBody.user_id);

    // Old session token is revoked after password reset
    const oldSessionRes = await app.request('/v1/users/@me', {
      headers: { Authorization: regBody.token },
    });
    expect(oldSessionRes.status).toBe(401);

    // Reset token cannot be reused
    const checkAfterRes = await app.request(`/v1/auth/reset/${resetToken}`);
    expect(await checkAfterRes.json()).toEqual({ valid: false });

    // Login works with new password and fails with old password
    const oldPassLogin = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'eve@example.com', password: 'initial-password-123' }),
    });
    expect(oldPassLogin.status).toBe(400);

    const newPassLogin = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'eve@example.com', password: 'new-strong-password-456' }),
    });
    expect(newPassLogin.status).toBe(200);
  });

  test('rejects duplicate email/username, enforces email.driver=none guard on reset/verify, and returns 404 JSON on unknown routes', async () => {
    const { app } = createHarness();

    const first = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'frank@example.com',
        username: 'frank',
        password: 'password1234',
      }),
    });
    expect(first.status).toBe(200);

    const dupEmail = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'FRANK@example.com',
        username: 'frank2',
        password: 'password1234',
      }),
    });
    expect(dupEmail.status).toBe(400);
    expect(((await dupEmail.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

    const dupUsername = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'frank2@example.com',
        username: 'FRANK',
        password: 'password1234',
      }),
    });
    expect(dupUsername.status).toBe(400);
    expect(((await dupUsername.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

    const forgotWhenDisabled = await app.request('/v1/auth/forgot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'frank@example.com' }),
    });
    expect(forgotWhenDisabled.status).toBe(400);
    expect(((await forgotWhenDisabled.json()) as { code: string }).code).toBe('EMAIL_DELIVERY_OFF');

    const missingRoute = await app.request('/v1/does-not-exist');
    expect(missingRoute.status).toBe(404);
    expect(await missingRoute.json()).toEqual({ code: 'NOT_FOUND', message: 'Not Found' });
  });

  test('triggers HTTP 429 RateLimitError with Retry-After after repeated failed logins and does not penalize first-try success', async () => {
    const config = loadConfig({ server: { publicUrl: 'https://chat.example.com', trustProxy: true } });
    const db = openDatabase(':memory:');
    const snowflakes = new SnowflakeGenerator({ workerId: 1 });
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    const email = new NoopEmailDriver();
    const authService = new AuthService({
      db,
      config,
      snowflakes,
      store,
      email,
      loginFailureLimit: 3,
      loginFailureWindowMs: 60_000,
    });
    const app = createHttpApp({ config, db, snowflakes, store, emailDriver: email, authService });
    harnesses.push({ db, store, email: new MemoryEmailDriver(), app });

    await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ratelimit@example.com',
        username: 'ratelimit',
        password: 'correct-password-123',
      }),
    });

    // Successful first-try login succeeds without triggering or blocking on rate limits
    const okLogin = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.1' },
      body: JSON.stringify({ email: 'ratelimit@example.com', password: 'correct-password-123' }),
    });
    expect(okLogin.status).toBe(200);
    expect(store.peekRateLimit('login:ip:198.51.100.1', 3, 60_000, 1).remaining).toBe(2);

    // Exhaust the 3-failure budget from the same IP
    for (let i = 0; i < 3; i++) {
      const failRes = await app.request('/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.1' },
        body: JSON.stringify({ email: 'ratelimit@example.com', password: 'wrong-password' }),
      });
      expect(failRes.status).toBe(400);
    }

    // 4th attempt (even with correct password) must be rejected with 429 RATE_LIMITED and Retry-After
    const blockedRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.1' },
      body: JSON.stringify({ email: 'ratelimit@example.com', password: 'correct-password-123' }),
    });
    expect(blockedRes.status).toBe(429);
    expect(Number(blockedRes.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    const blockedBody = (await blockedRes.json()) as { code: string; retry_after: number };
    expect(blockedBody.code).toBe('RATE_LIMITED');
    expect(blockedBody.retry_after).toBeGreaterThan(0);
  });

  test('ignores X-Forwarded-For and X-Real-IP when server.trustProxy is false', async () => {
    const config = loadConfig({ server: { publicUrl: 'https://chat.example.com', trustProxy: false } });
    const db = openDatabase(':memory:');
    const snowflakes = new SnowflakeGenerator({ workerId: 1 });
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    const email = new NoopEmailDriver();
    const authService = new AuthService({
      db,
      config,
      snowflakes,
      store,
      email,
      loginFailureLimit: 2,
      loginFailureWindowMs: 60_000,
    });
    const app = createHttpApp({ config, db, snowflakes, store, emailDriver: email, authService });
    harnesses.push({ db, store, email: new MemoryEmailDriver(), app });

    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.50',
        'X-Real-IP': '203.0.113.51',
      },
      body: JSON.stringify({
        email: 'noproxy@example.com',
        username: 'noproxy',
        password: 'correct-password-123',
      }),
    });
    expect(regRes.status).toBe(200);

    const sessionRow = db.sqlite
      .query('SELECT ip_address FROM sessions ORDER BY created_at DESC LIMIT 1')
      .get() as { ip_address: string | null };
    expect(sessionRow.ip_address).toBeNull();

    // Rotating spoofed X-Forwarded-For headers must NOT bypass login rate limit when trustProxy is false
    for (let i = 0; i < 2; i++) {
      const res = await app.request('/v1/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `203.0.113.${100 + i}`,
        },
        body: JSON.stringify({ email: 'noproxy@example.com', password: 'wrong-password' }),
      });
      expect(res.status).toBe(400);
    }

    const blocked = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.200',
      },
      body: JSON.stringify({ email: 'noproxy@example.com', password: 'correct-password-123' }),
    });
    expect(blocked.status).toBe(429);
  });

  test('invite registration rejects Group DM invites and emits GUILD_MEMBER_ADD for guild invites', async () => {
    const db = openDatabase(':memory:');
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    const bus = new EventBus();
    const events: DomainEvent[] = [];
    bus.subscribe((e) => {
      events.push(e);
    });
    const config = loadConfig({ registration: { mode: 'invite_only' } });
    const snowflakes = new SnowflakeGenerator({ workerId: 1 });
    const app = createHttpApp({ config, db, snowflakes, store, bus });

    try {
      const ownerId = snowflakes.generateString();
      const guildId = snowflakes.generateString();
      const chId = snowflakes.generateString();
      const dmChId = snowflakes.generateString();
      db.sqlite
        .query("INSERT INTO users (id, username, discriminator) VALUES (?, 'owner', '0000')")
        .run(ownerId);
      db.sqlite
        .query('INSERT INTO guilds (id, name, owner_id) VALUES (?, ?, ?)')
        .run(guildId, 'Invite Guild', ownerId);
      db.sqlite
        .query('INSERT INTO channels (id, guild_id, type, name) VALUES (?, ?, 0, ?)')
        .run(chId, guildId, 'general');
      db.sqlite
        .query('INSERT INTO channels (id, guild_id, type, name) VALUES (?, NULL, 3, ?)')
        .run(dmChId, 'group-dm');

      // Group DM invite (type = 1, guild_id = NULL) must NOT be accepted as a guild registration invite
      db.sqlite
        .query('INSERT INTO invites (code, type, guild_id, channel_id, max_uses, uses) VALUES (?, 1, NULL, ?, 5, 0)')
        .run('GDM_INV', dmChId);

      const badRes = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'gdm@example.com',
          username: 'gdmuser',
          password: 'password1234',
          invite_code: 'GDM_INV',
        }),
      });
      expect(badRes.status).toBe(400);
      expect(((await badRes.json()) as { code: string }).code).toBe('UNKNOWN_INVITE');

      // Guild invite (type = 0, guild_id = guildId) succeeds and emits GUILD_MEMBER_ADD
      db.sqlite
        .query('INSERT INTO invites (code, type, guild_id, channel_id, max_uses, uses) VALUES (?, 0, ?, ?, 5, 0)')
        .run('GUILD_INV', guildId, chId);

      const okRes = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'joined@example.com',
          username: 'joineduser',
          password: 'password1234',
          invite_code: 'GUILD_INV',
        }),
      });
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { user_id: string };

      const memberAddEvent = events.find(
        (e) => e.type === 'GUILD_MEMBER_ADD' && e.payload.guild_id === guildId,
      );
      expect(memberAddEvent).toBeDefined();
      expect((memberAddEvent!.payload.user as { id: string }).id).toBe(okBody.user_id);
    } finally {
      db.close();
    }
  });

  test('GET and PATCH /v1/users/@me/settings persist regional_format, time_format, timestamp_format, and emit USER_SETTINGS_UPDATE', async () => {
    const db = openDatabase(':memory:');
    try {
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      const bus = new EventBus();
      const events: DomainEvent[] = [];
      bus.subscribe((event) => {
        events.push(event);
      });
      const config = loadConfig({ registration: { mode: 'open' } });
      const snowflakes = new SnowflakeGenerator({ workerId: 1 });
      const app = createHttpApp({ config, db, snowflakes, store, bus });

      const reg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'settings@example.com',
          username: 'settings_user',
          password: 'password1234',
        }),
      });
      expect(reg.status).toBe(200);
      const { token, user_id } = (await reg.json()) as { token: string; user_id: string };

      const getInitial = await app.request('/v1/users/@me/settings', {
        headers: { Authorization: token },
      });
      expect(getInitial.status).toBe(200);
      const initialBody = (await getInitial.json()) as Record<string, unknown>;
      expect(initialBody.regional_format).toBeNull();
      expect(initialBody.time_format).toBe(0);
      expect(initialBody.timestamp_format).toBe(0);
      expect(initialBody.locale).toBe('en-US');
      expect(initialBody.theme).toBe('dark');

      const patchRes = await app.request('/v1/users/@me/settings', {
        method: 'PATCH',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          regional_format: 'tr-TR',
          time_format: 2,
          timestamp_format: 2,
          locale: 'tr',
          theme: 'light',
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchedBody = (await patchRes.json()) as Record<string, unknown>;
      expect(patchedBody.regional_format).toBe('tr-TR');
      expect(patchedBody.time_format).toBe(2);
      expect(patchedBody.timestamp_format).toBe(2);
      expect(patchedBody.locale).toBe('tr');
      expect(patchedBody.theme).toBe('light');

      const getAfter = await app.request('/v1/users/@me/settings', {
        headers: { Authorization: token },
      });
      expect(getAfter.status).toBe(200);
      const afterBody = (await getAfter.json()) as Record<string, unknown>;
      expect(afterBody.regional_format).toBe('tr-TR');
      expect(afterBody.time_format).toBe(2);
      expect(afterBody.timestamp_format).toBe(2);

      const settingsEvent = events.find((e) => e.type === 'USER_SETTINGS_UPDATE');
      expect(settingsEvent).toBeDefined();
      expect((settingsEvent!.payload as { user_id: string }).user_id).toBe(user_id);
      expect((settingsEvent!.payload as { settings: Record<string, unknown> }).settings.regional_format).toBe('tr-TR');

      const invalidPatch = await app.request('/v1/users/@me/settings', {
        method: 'PATCH',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          regional_format: 'invalid-locale-format',
        }),
      });
      expect(invalidPatch.status).toBe(400);
    } finally {
      db.close();
    }
  });

  test('PATCH /v1/users/@me, GET /v1/users/:id/profile, guild settings, notes, and auth sessions work end-to-end', async () => {
    const db = openDatabase(':memory:');
    try {
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      const bus = new EventBus();
      const events: DomainEvent[] = [];
      bus.subscribe((event) => {
        events.push(event);
      });
      const config = loadConfig({ registration: { mode: 'open' } });
      const snowflakes = new SnowflakeGenerator({ workerId: 1 });
      const app = createHttpApp({ config, db, snowflakes, store, bus });

      const regAlice = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'alice_profile@example.com',
          username: 'alice_prof',
          password: 'password1234',
        }),
      });
      const alice = (await regAlice.json()) as { token: string; user_id: string };

      const regBob = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'bob_profile@example.com',
          username: 'bob_prof',
          password: 'password1234',
        }),
      });
      const bob = (await regBob.json()) as { token: string; user_id: string };

      // 1. PATCH /v1/users/@me updates profile fields and emits USER_UPDATE
      const patchMe = await app.request('/v1/users/@me', {
        method: 'PATCH',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          global_name: 'Alice Display',
          bio: 'Hello from Nanofluxer',
          pronouns: 'she/her',
          accent_color: 0x5865f2,
        }),
      });
      expect(patchMe.status).toBe(200);
      const updatedMe = (await patchMe.json()) as Record<string, unknown>;
      expect(updatedMe.global_name).toBe('Alice Display');
      expect(updatedMe.bio).toBe('Hello from Nanofluxer');
      expect(updatedMe.pronouns).toBe('she/her');
      expect(updatedMe.accent_color).toBe(0x5865f2);
      expect(events.some((e) => e.type === 'USER_UPDATE' && e.payload.id === alice.user_id)).toBe(true);

      // 2. GET /v1/users/:id/profile returns profile + mutual guilds
      const createGuildRes = await app.request('/v1/guilds', {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Shared Guild' }),
      });
      expect(createGuildRes.status).toBe(200);
      const guild = (await createGuildRes.json()) as { id: string; system_channel_id: string | null };
      db.sqlite
        .query('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)')
        .run(guild.id, bob.user_id);

      const getProfile = await app.request(`/v1/users/${alice.user_id}/profile?guild_id=${guild.id}`, {
        headers: { Authorization: bob.token },
      });
      expect(getProfile.status).toBe(200);
      const profileBody = (await getProfile.json()) as {
        user: { id: string; global_name: string };
        user_profile: { bio: string; pronouns: string; accent_color: number };
        mutual_guilds: Array<{ id: string }>;
        guild_member?: { user: { id: string } };
      };
      expect(profileBody.user.id).toBe(alice.user_id);
      expect(profileBody.user.global_name).toBe('Alice Display');
      expect(profileBody.user_profile.bio).toBe('Hello from Nanofluxer');
      expect(profileBody.mutual_guilds.some((g) => g.id === guild.id)).toBe(true);
      expect(profileBody.guild_member?.user.id).toBe(alice.user_id);

      // 3. PATCH /v1/users/@me/guilds/:guild_id/settings & @me/settings
      const patchGuildSettings = await app.request(`/v1/users/@me/guilds/${guild.id}/settings`, {
        method: 'PATCH',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          muted: true,
          suppress_everyone: true,
          message_notifications: 1,
        }),
      });
      expect(patchGuildSettings.status).toBe(200);
      const gsBody = (await patchGuildSettings.json()) as Record<string, unknown>;
      expect(gsBody.guild_id).toBe(guild.id);
      expect(gsBody.muted).toBe(true);
      expect(gsBody.suppress_everyone).toBe(true);
      expect(gsBody.version).toBe(1);

      const patchMeGuildSettings = await app.request('/v1/users/@me/guilds/@me/settings', {
        method: 'PATCH',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hide_muted_channels: true }),
      });
      expect(patchMeGuildSettings.status).toBe(200);
      expect(((await patchMeGuildSettings.json()) as Record<string, unknown>).guild_id).toBeNull();

      // 4. PUT /v1/users/@me/notes/:user_id
      const putNote = await app.request(`/v1/users/@me/notes/${bob.user_id}`, {
        method: 'PUT',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'Teammate' }),
      });
      expect(putNote.status).toBe(204);
      expect(events.some((e) => e.type === 'USER_NOTE_UPDATE')).toBe(true);

      // 5. GET /v1/auth/sessions and POST /v1/auth/sessions/logout
      const login2 = await app.request('/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'NanoTestBrowser/1.0' },
        body: JSON.stringify({ email: 'alice_profile@example.com', password: 'password1234' }),
      });
      expect(login2.status).toBe(200);

      const sessionsRes = await app.request('/v1/auth/sessions', {
        headers: { Authorization: alice.token },
      });
      expect(sessionsRes.status).toBe(200);
      const sessions = (await sessionsRes.json()) as Array<{ id_hash: string; current: boolean }>;
      expect(sessions.length).toBe(2);
      const otherSession = sessions.find((s) => !s.current);
      expect(otherSession).toBeDefined();

      const revokeRes = await app.request('/v1/auth/sessions/logout', {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id_hashes: [otherSession!.id_hash] }),
      });
      expect(revokeRes.status).toBe(204);

      const sessionsAfter = await app.request('/v1/auth/sessions', {
        headers: { Authorization: alice.token },
      });
      expect(((await sessionsAfter.json()) as unknown[]).length).toBe(1);

      // Brand assets & discovery branding defaults
      for (const [path, expectedType] of [
        ['/brand/logo.png', 'image/png'],
        ['/brand/icon.png', 'image/png'],
        ['/brand/symbol.png', 'image/png'],
        ['/brand/favicon.png', 'image/png'],
        ['/brand/logo.svg', 'image/svg+xml'],
        ['/favicon.ico', 'image/x-icon'],
      ] as const) {
        const assetRes = await app.request(path);
        expect(assetRes.status).toBe(200);
        expect(assetRes.headers.get('content-type')).toContain(expectedType);
      }

      const wkRes = await app.request('/.well-known/fluxer');
      const wkJson = (await wkRes.json()) as {
        app_public: { branding: { icon_url: string; symbol_url: string; logo_url: string; favicon_url: string; theme_color: string } };
      };
      expect(wkJson.app_public.branding.icon_url).toContain('/brand/icon.png');
      expect(wkJson.app_public.branding.symbol_url).toContain('/brand/symbol.png');
      expect(wkJson.app_public.branding.logo_url).toContain('/brand/logo.png');
      expect(wkJson.app_public.branding.favicon_url).toContain('/brand/favicon.png');
      expect(wkJson.app_public.branding.theme_color).toBe('#B8324F');
    } finally {
      db.close();
    }
  });

  test('self-service SSO status, link start, and unlink enforce password requirement', async () => {
    const db = openDatabase(':memory:');
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    const config = loadConfig({
      server: { publicUrl: 'https://chat.example.com' },
      oidc: {
        enabled: true,
        issuerUrl: 'https://sso.example.com',
        clientId: 'nanofluxer-client',
        providerName: 'Authelia',
      },
    });
    const snowflakes = new SnowflakeGenerator({ workerId: 1 });
    const email = new MemoryEmailDriver();
    const authService = new AuthService({ db, config, snowflakes, store, email });
    const oidcService = new OidcService({
      db,
      config,
      snowflakes,
      store,
      authService,
      fetch: async () =>
        new Response(
          JSON.stringify({
            issuer: 'https://sso.example.com',
            authorization_endpoint: 'https://sso.example.com/authorize',
            token_endpoint: 'https://sso.example.com/token',
            jwks_uri: 'https://sso.example.com/jwks.json',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const app = createHttpApp({ config, db, snowflakes, store, emailDriver: email, authService, oidcService });
    harnesses.push({ db, store, email, app });

    // 1. Register local user (has password_hash)
    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sso_user@example.com', username: 'sso_user', password: 'password1234' }),
    });
    expect(regRes.status).toBe(200);
    const user = (await regRes.json()) as { user_id: string; token: string };

    // 2. Initially unlinked
    const statusUnlinked = await app.request('/v1/users/@me/sso', {
      headers: { Authorization: user.token },
    });
    expect(statusUnlinked.status).toBe(200);
    expect(await statusUnlinked.json()).toEqual({
      linked: false,
      provider_name: null,
      subject: null,
      email: null,
      can_unlink: false,
    });

    // 3. Start linking stores userId in OIDC state
    const linkStartRes = await app.request('/v1/users/@me/sso/link/start', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_to: '/settings' }),
    });
    expect(linkStartRes.status).toBe(200);
    const linkStartBody = (await linkStartRes.json()) as {
      authorization_url: string;
      state: string;
      client_binding: string;
    };
    expect(linkStartBody.authorization_url).toContain('https://sso.example.com/authorize');
    expect(linkStartBody.state.length).toBeGreaterThan(0);
    expect(linkStartBody.client_binding.length).toBeGreaterThan(0);
    const storedState = store.takeOidcState(linkStartBody.state);
    expect(storedState?.userId).toBe(user.user_id);

    // 4. Insert OIDC link -> can_unlink is true because local password exists
    db.sqlite
      .query(
        `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email)
         VALUES (?, ?, 'https://sso.example.com', 'sub-123', 'sso_user@example.com')`,
      )
      .run(snowflakes.generateString(), user.user_id);

    const statusLinked = await app.request('/v1/users/@me/sso', {
      headers: { Authorization: user.token },
    });
    expect(statusLinked.status).toBe(200);
    expect(await statusLinked.json()).toEqual({
      linked: true,
      provider_name: 'Authelia',
      subject: 'sub-123',
      email: 'sso_user@example.com',
      can_unlink: true,
    });

    // 5. Unlink succeeds when password_hash is present
    const unlinkOk = await app.request('/v1/users/@me/sso', {
      method: 'DELETE',
      headers: { Authorization: user.token },
    });
    expect(unlinkOk.status).toBe(204);

    // 6. Re-link, remove local password -> can_unlink is false and DELETE fails with 400
    db.sqlite
      .query(
        `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email)
         VALUES (?, ?, 'https://sso.example.com', 'sub-456', 'sso_user@example.com')`,
      )
      .run(snowflakes.generateString(), user.user_id);
    db.sqlite.query('UPDATE users SET password_hash = NULL WHERE id = ?').run(user.user_id);

    const statusNoPass = await app.request('/v1/users/@me/sso', {
      headers: { Authorization: user.token },
    });
    expect(((await statusNoPass.json()) as { can_unlink: boolean }).can_unlink).toBe(false);

    const unlinkFail = await app.request('/v1/users/@me/sso', {
      method: 'DELETE',
      headers: { Authorization: user.token },
    });
    expect(unlinkFail.status).toBe(400);
  });

  test('step-by-step email-change, bounced email-change, and password-change flows work end-to-end', async () => {
    const { app, email } = createHarness({
      email: { driver: 'smtp', from: 'noreply@example.com' },
    });

    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'flow_old@example.com',
        username: 'flow_user',
        password: 'initial-password-123',
      }),
    });
    expect(regRes.status).toBe(200);
    const { token } = (await regRes.json()) as { token: string };

    const extractLastCode = () => {
      const msg = email.sent[email.sent.length - 1]!;
      const match = msg.text.match(/(\d{6})/);
      return match![1]!;
    };

    // 1. Email change flow: start -> verify-original -> request-new -> resend-new -> verify-new
    const startEmail = await app.request('/v1/users/@me/email-change/start', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'initial-password-123' }),
    });
    expect(startEmail.status).toBe(200);
    const { ticket: emailTicket } = (await startEmail.json()) as { ticket: string };
    const origCode = extractLastCode();

    const verifyOrig = await app.request('/v1/users/@me/email-change/verify-original', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: emailTicket, code: origCode }),
    });
    expect(verifyOrig.status).toBe(200);

    const reqNew = await app.request('/v1/users/@me/email-change/request-new', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: emailTicket, email: 'flow_new@example.com' }),
    });
    expect(reqNew.status).toBe(200);

    const resendNew = await app.request('/v1/users/@me/email-change/resend-new', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: emailTicket }),
    });
    expect(resendNew.status).toBe(204);
    const newCode = extractLastCode();

    const verifyNew = await app.request('/v1/users/@me/email-change/verify-new', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: emailTicket, code: newCode }),
    });
    expect(verifyNew.status).toBe(200);
    const { email_token } = (await verifyNew.json()) as { email_token: string };
    const applyNew = await app.request('/v1/users/@me/email-change/apply', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email_token }),
    });
    expect(applyNew.status).toBe(200);
    expect(((await applyNew.json()) as { email: string }).email).toBe('flow_new@example.com');

    // 2. Bounced email change flow: bounced/request-new -> bounced/resend-new -> bounced/verify-new
    const bouncedReq = await app.request('/v1/users/@me/email-change/bounced/request-new', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'flow_bounced@example.com', password: 'initial-password-123' }),
    });
    expect(bouncedReq.status).toBe(200);
    const { ticket: bouncedTicket } = (await bouncedReq.json()) as { ticket: string };

    const bouncedResend = await app.request('/v1/users/@me/email-change/bounced/resend-new', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: bouncedTicket }),
    });
    expect(bouncedResend.status).toBe(204);
    const bouncedCode = extractLastCode();

    const bouncedVerify = await app.request('/v1/users/@me/email-change/bounced/verify-new', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: bouncedTicket, code: bouncedCode }),
    });
    expect(bouncedVerify.status).toBe(200);
    expect(((await bouncedVerify.json()) as { email: string }).email).toBe('flow_bounced@example.com');

    // 3. Password change flow: start -> resend -> verify -> complete
    const startPw = await app.request('/v1/users/@me/password-change/start', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'initial-password-123' }),
    });
    expect(startPw.status).toBe(200);
    const { ticket: pwTicket } = (await startPw.json()) as { ticket: string };

    const resendPw = await app.request('/v1/users/@me/password-change/resend', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: pwTicket }),
    });
    expect(resendPw.status).toBe(204);
    const pwCode = extractLastCode();

    const verifyPw = await app.request('/v1/users/@me/password-change/verify', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: pwTicket, code: pwCode }),
    });
    expect(verifyPw.status).toBe(200);

    const completePw = await app.request('/v1/users/@me/password-change/complete', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: pwTicket, new_password: 'updated-password-456' }),
    });
    expect(completePw.status).toBe(200);
    expect(((await completePw.json()) as { token: string }).token).toBe(token);

    // Verify login works with new password and fails with old password
    const loginNew = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'flow_bounced@example.com', password: 'updated-password-456' }),
    });
    expect(loginNew.status).toBe(200);

    const loginOld = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'flow_bounced@example.com', password: 'initial-password-123' }),
    });
    expect(loginOld.status).toBe(400);
  });
});
