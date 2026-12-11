// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { NoopEmailDriver } from '../../src/email/EmailDriver';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];

function createHarness(): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    emailDriver: new NoopEmailDriver(),
  });
  const harness = { db, store, app };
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

async function registerUser(app: ReturnType<typeof createHttpApp>, username = 'desktopuser') {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `${username}@example.com`,
      username,
      password: 'Password123!',
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; user_id: string };
}

describe('Desktop Browser Handoff (/auth/handoff/*)', () => {
  test('supports full code handoff flow: initiate -> info -> complete -> status (with secret protection)', async () => {
    const { app } = createHarness();
    const { token: browserToken, user_id: userId } = await registerUser(app);

    // 1. Initiate from Desktop app (both /v1 and / routes work)
    const initRes = await app.request('/v1/auth/handoff/initiate', {
      method: 'POST',
      headers: {
        'User-Agent': 'Fluxer Desktop/1.0 (Windows NT 10.0; Win64; x64)',
      },
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      code: string;
      expires_at: string;
      poll_secret: string;
      return_method: string;
    };
    expect(initBody.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    expect(Number.isFinite(Date.parse(initBody.expires_at))).toBe(true);
    expect(initBody.poll_secret.length).toBeGreaterThan(20);
    expect(initBody.return_method).toBe('code');

    // 2. Info lookup from Browser (normalized code without dash works too)
    const normalizedCode = initBody.code.replace('-', '').toLowerCase();
    const infoRes = await app.request(`/v1/auth/handoff/${normalizedCode}/info`);
    expect(infoRes.status).toBe(200);
    const infoBody = (await infoRes.json()) as {
      status: string;
      client_info: { platform: string | null; os: string | null; device: string; location: unknown } | null;
      return_method: string;
    };
    expect(infoBody.status).toBe('pending');
    expect(infoBody.return_method).toBe('code');
    expect(infoBody.client_info?.device).toBe('desktop');
    expect(infoBody.client_info?.os).toBe('Windows');

    // 3. Pending status check
    const pendingRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`);
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toEqual({ status: 'pending' });

    // 4. Complete from Browser with authenticated session
    const completeRes = await app.request('/v1/auth/handoff/complete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: browserToken,
      },
      body: JSON.stringify({ code: initBody.code }),
    });
    expect(completeRes.status).toBe(204);

    // 5. GET status without poll_secret does not leak token
    const noSecretRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`);
    expect(noSecretRes.status).toBe(200);
    expect(await noSecretRes.json()).toEqual({ status: 'pending' });

    // 6. POST status with wrong poll_secret does not leak token
    const wrongSecretRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: 'wrong-secret' }),
    });
    expect(wrongSecretRes.status).toBe(200);
    expect(await wrongSecretRes.json()).toEqual({ status: 'pending' });

    // 7. POST status with valid poll_secret returns new session token & partial user
    const statusRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: initBody.poll_secret }),
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      status: string;
      token: string;
      user_id: string;
      user: { id: string; username: string };
    };
    expect(statusBody.status).toBe('completed');
    expect(statusBody.user_id).toBe(userId);
    expect(statusBody.user.username).toBe('desktopuser');
    expect(statusBody.token).toBeTruthy();
    expect(statusBody.token).not.toBe(browserToken);

    // Verify minted token works on /users/@me
    const meRes = await app.request('/v1/users/@me', {
      headers: { Authorization: statusBody.token },
    });
    expect(meRes.status).toBe(200);

    // 8. Single-use token consumption: subsequent status returns expired, info returns 409
    const secondStatusRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: initBody.poll_secret }),
    });
    expect(secondStatusRes.status).toBe(200);
    expect(await secondStatusRes.json()).toEqual({ status: 'expired' });

    const usedInfoRes = await app.request(`/v1/auth/handoff/${initBody.code}/info`);
    expect(usedInfoRes.status).toBe(409);
  });

  test('supports deep_link return_uri flow with grant verification', async () => {
    const { app } = createHarness();
    const { token: browserToken } = await registerUser(app, 'deeplinkuser');

    const initRes = await app.request('/v1/auth/handoff/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ return_uri: 'fluxer://handoff' }),
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      code: string;
      poll_secret: string;
      return_method: string;
    };
    expect(initBody.return_method).toBe('deep_link');

    const infoRes = await app.request(`/v1/auth/handoff/${initBody.code}/info`);
    expect(infoRes.status).toBe(200);
    expect(((await infoRes.json()) as { return_method: string }).return_method).toBe('deep_link');

    const completeRes = await app.request('/v1/auth/handoff/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: initBody.code,
        token: browserToken,
        return_method: 'deep_link',
      }),
    });
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as { return_url: string };
    expect(completeBody.return_url.startsWith('fluxer://handoff?')).toBe(true);

    const parsedUrl = new URL(completeBody.return_url);
    const grant = parsedUrl.searchParams.get('grant');
    expect(parsedUrl.searchParams.get('code')).toBe(initBody.code);
    expect(grant).toBeTruthy();

    // Missing or wrong grant keeps status pending
    const missingGrantRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: initBody.poll_secret }),
    });
    expect(await missingGrantRes.json()).toEqual({ status: 'pending' });

    const validGrantRes = await app.request(`/v1/auth/handoff/${initBody.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: initBody.poll_secret, grant }),
    });
    const validBody = (await validGrantRes.json()) as { status: string; token?: string };
    expect(validBody.status).toBe('completed');
    expect(validBody.token).toBeTruthy();
  });

  test('supports deny, cancel, and validates return_uri and info lookup limits', async () => {
    const { app } = createHarness();

    // Reject invalid return_uri
    const badInitRes = await app.request('/v1/auth/handoff/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ return_uri: 'https://evil.example/handoff' }),
    });
    expect(badInitRes.status).toBe(400);

    // Deny flow
    const init1 = (await (await app.request('/v1/auth/handoff/initiate', { method: 'POST' })).json()) as {
      code: string;
      poll_secret: string;
    };
    expect((await app.request(`/v1/auth/handoff/${init1.code}/info`)).status).toBe(200);
    const denyRes = await app.request(`/v1/auth/handoff/${init1.code}/deny`, { method: 'POST' });
    expect(denyRes.status).toBe(204);
    const deniedStatus = await app.request(`/v1/auth/handoff/${init1.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: init1.poll_secret }),
    });
    expect(await deniedStatus.json()).toEqual({ status: 'denied' });

    // Cancel flow & info lookup limit (max 3)
    const init2 = (await (await app.request('/v1/auth/handoff/initiate', { method: 'POST' })).json()) as {
      code: string;
      poll_secret: string;
    };
    expect((await app.request(`/v1/auth/handoff/${init2.code}/info`)).status).toBe(200);
    expect((await app.request(`/v1/auth/handoff/${init2.code}/info`)).status).toBe(200);
    expect((await app.request(`/v1/auth/handoff/${init2.code}/info`)).status).toBe(200);
    expect((await app.request(`/v1/auth/handoff/${init2.code}/info`)).status).toBe(400);

    const badCancelRes = await app.request(`/v1/auth/handoff/${init2.code}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: 'wrong-secret' }),
    });
    expect(badCancelRes.status).toBe(400);

    const cancelRes = await app.request(`/v1/auth/handoff/${init2.code}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: init2.poll_secret }),
    });
    expect(cancelRes.status).toBe(204);

    const cancelledStatus = await app.request(`/v1/auth/handoff/${init2.code}/status`);
    expect(await cancelledStatus.json()).toEqual({ status: 'expired' });
  });

  test('supports /v1/v1/* prefix used when Desktop appends /v1 to endpoints.api', async () => {
    const { app } = createHarness();
    const { token: browserToken } = await registerUser(app, 'v1v1user');

    const initRes = await app.request('/v1/v1/auth/handoff/initiate', { method: 'POST' });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { code: string; poll_secret: string };

    expect((await app.request(`/v1/v1/auth/handoff/${initBody.code}/info`)).status).toBe(200);
    const completeRes = await app.request('/v1/v1/auth/handoff/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: browserToken },
      body: JSON.stringify({ code: initBody.code }),
    });
    expect(completeRes.status).toBe(204);

    const statusRes = await app.request(`/v1/v1/auth/handoff/${initBody.code}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: initBody.poll_secret }),
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { status: string; token?: string };
    expect(statusBody.status).toBe('completed');
    expect(statusBody.token).toBeTruthy();

    // Verify default client_info is populated even when Desktop sends no User-Agent
    const sessionsRes = await app.request('/v1/auth/sessions', {
      headers: { Authorization: statusBody.token! },
    });
    expect(sessionsRes.status).toBe(200);
    const sessions = (await sessionsRes.json()) as Array<{
      current: boolean;
      client_info: { platform: string | null; device: string } | null;
    }>;
    const currentSession = sessions.find((s) => s.current);
    expect(currentSession?.client_info?.platform).toBe('Nanofluxer Desktop');
    expect(currentSession?.client_info?.device).toBe('desktop');
  });
});
