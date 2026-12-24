// SPDX-License-Identifier: AGPL-3.0-or-later

import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpApp } from '../../src/app';
import { OidcService } from '../../src/auth/OidcService';
import { loadConfig, type ConfigOverrides } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { LiveKitService } from '../../src/voice/LiveKitService';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  snowflakes: SnowflakeGenerator;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = 'nanofluxer-admin-v2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createHarness(
  overrides: ConfigOverrides = {},
  extraDeps: { oidcService?: OidcService; liveKitService?: LiveKitService } = {},
): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    admin: { webEnabled: true, cliOnly: false },
    ...overrides,
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
    oidcService: extraDeps.oidcService,
    liveKitService: extraDeps.liveKitService,
  });
  const harness = { db, store, bus, snowflakes, app };
  harnesses.push(harness);
  return harness;
}

async function registerAdmin(
  app: ReturnType<typeof createHttpApp>,
  db: AppDatabase,
  username = 'adminuser',
  email = 'admin@example.com',
  password = 'CorrectHorseBatteryStaple123!',
): Promise<{ token: string; userId: string }> {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      email,
      password,
      date_of_birth: '1995-05-15',
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user_id: string };
  db.sqlite.query('UPDATE users SET is_instance_admin = 1 WHERE id = ?').run(body.user_id);
  return { token: body.token, userId: body.user_id };
}

async function registerUser(
  app: ReturnType<typeof createHttpApp>,
  username: string,
  email: string,
  password = 'CorrectHorseBatteryStaple123!',
): Promise<{ token: string; userId: string }> {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      email,
      password,
      date_of_birth: '1995-05-15',
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user_id: string };
  return { token: body.token, userId: body.user_id };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Admin Panel v2 API — Part 1 (System, Backup, Users, Guilds, Invites)', () => {
  test('--cli-only (admin.webEnabled = false) returns 404 on all new /admin/api/* routes', async () => {
    const { app } = createHarness({ admin: { webEnabled: false, cliOnly: true } });

    const routes: Array<[string, string]> = [
      ['GET', '/admin/api/status'],
      ['POST', '/admin/api/setup-token'],
      ['POST', '/admin/api/oidc/test'],
      ['POST', '/admin/api/email/test'],
      ['GET', '/admin/api/backup'],
      ['GET', '/admin/api/users'],
      ['POST', '/admin/api/users'],
      ['GET', '/admin/api/users/123'],
      ['GET', '/admin/api/guilds/123'],
      ['GET', '/admin/api/invites'],
      ['POST', '/admin/api/invites'],
      ['DELETE', '/admin/api/invites/abc'],
    ];

    for (const [method, path] of routes) {
      const res = await app.request(path, { method });
      expect(res.status).toBe(404);
    }
  });

  test('auth guard rejects unauthenticated (401) and non-admin (403)', async () => {
    const { app } = createHarness();
    const regular = await registerUser(app, 'regular', 'regular@example.com');

    expect((await app.request('/admin/api/setup-token', { method: 'POST' })).status).toBe(401);
    expect(
      (
        await app.request('/admin/api/setup-token', {
          method: 'POST',
          headers: { Authorization: `Bearer ${regular.token}` },
        })
      ).status,
    ).toBe(403);
  });

  test('GET /admin/api/status returns sanitized config and full counts', async () => {
    const { app, db, store, snowflakes } = createHarness({
      media: { signingSecret: 'super-secret-media-key' },
      push: { enabled: true, vapidPrivateKey: 'super-secret-vapid' },
    });
    const admin = await registerAdmin(app, db);
    const regular = await registerUser(app, 'alice', 'alice@example.com');

    // Create a guild, channel, message, open report, and active voice state
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ name: 'Status Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; system_channel_id: string };

    const msgRes = await app.request(`/v1/channels/${guild.system_channel_id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ content: 'hello status' }),
    });
    expect(msgRes.status).toBe(200);

    db.sqlite
      .query(
        `INSERT INTO reports (id, reporter_id, target_type, target_id, reason, status)
         VALUES (?, ?, 'user', ?, 'spam', 'open')`,
      )
      .run(snowflakes.generateString(), regular.userId, admin.userId);

    store.setVoiceState({
      userId: regular.userId,
      guildId: guild.id,
      channelId: guild.system_channel_id,
      sessionId: 'sess-1',
      deaf: false,
      mute: false,
      selfDeaf: false,
      selfMute: false,
      selfStream: false,
      selfVideo: false,
      suppress: false,
    });

    const res = await app.request('/admin/api/status', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.version).toBeDefined();
    expect(typeof body.uptime_seconds).toBe('number');
    expect(body.media).toBeDefined();
    expect((body.media as Record<string, unknown>).signingSecret).toBeUndefined();
    expect(body.push).toEqual({ enabled: true });

    const counts = body.counts as Record<string, number>;
    expect(counts.users).toBe(2);
    expect(counts.guilds).toBe(1);
    expect(counts.channels).toBeGreaterThanOrEqual(1);
    expect(counts.messages).toBe(1);
    expect(counts.active_sessions).toBe(2);
    expect(counts.open_reports).toBe(1);
    expect(counts.active_voice_users).toBe(1);
  });

  test('POST /admin/api/setup-token generates nf_setup_<48hex> and stores SHA-256 in instance_config', async () => {
    const { app, db } = createHarness();
    const admin = await registerAdmin(app, db);

    const res = await app.request('/admin/api/setup-token', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; created_at: string };
    expect(body.token).toMatch(/^nf_setup_[0-9a-f]{48}$/);
    expect(typeof body.created_at).toBe('string');

    const row = db.sqlite
      .query("SELECT value FROM instance_config WHERE key = 'admin.setup_token_hash'")
      .get() as { value: string } | null;
    expect(row?.value).toBe(createHash('sha256').update(body.token).digest('hex'));
  });

  test('POST /admin/api/oidc/test validates disabled, success, and 502 error', async () => {
    // 1. Disabled
    const disabledHarness = createHarness({ oidc: { enabled: false } });
    const admin1 = await registerAdmin(disabledHarness.app, disabledHarness.db);
    const disabledRes = await disabledHarness.app.request('/admin/api/oidc/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1.token}` },
    });
    expect(disabledRes.status).toBe(400);

    // 2. Enabled + success
    const oidcConfig = loadConfig({
      server: { publicUrl: 'https://chat.example.com' },
      admin: { webEnabled: true, cliOnly: false },
      oidc: {
        enabled: true,
        issuerUrl: 'https://idp.example.com',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    const db2 = openDatabase(':memory:');
    const snowflakes2 = new SnowflakeGenerator({ workerId: 2 });
    const store2 = new EphemeralStore({ cleanupIntervalMs: 0 });
    const mockOidc = new OidcService({
      db: db2,
      config: oidcConfig,
      snowflakes: snowflakes2,
      store: store2,
      fetch: async () =>
        new Response(
          JSON.stringify({
            issuer: 'https://idp.example.com',
            authorization_endpoint: 'https://idp.example.com/authorize',
            token_endpoint: 'https://idp.example.com/token',
            jwks_uri: 'https://idp.example.com/jwks.json',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const app2 = createHttpApp({
      config: oidcConfig,
      db: db2,
      snowflakes: snowflakes2,
      store: store2,
      oidcService: mockOidc,
    });
    harnesses.push({ db: db2, store: store2, bus: new EventBus(), snowflakes: snowflakes2, app: app2 });
    const admin2 = await registerAdmin(app2, db2);

    const okRes = await app2.request('/admin/api/oidc/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin2.token}` },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      issuer: 'https://idp.example.com',
      authorization_endpoint: 'https://idp.example.com/authorize',
      jwks_uri: 'https://idp.example.com/jwks.json',
    });

    // 3. Enabled + discovery error -> 502
    const oidcFail = new OidcService({
      db: db2,
      config: oidcConfig,
      snowflakes: snowflakes2,
      store: store2,
      fetch: async () => new Response('Bad Gateway', { status: 500 }),
    });
    const app3 = createHttpApp({
      config: oidcConfig,
      db: db2,
      snowflakes: snowflakes2,
      store: store2,
      oidcService: oidcFail,
    });
    const failRes = await app3.request('/admin/api/oidc/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin2.token}` },
    });
    expect(failRes.status).toBe(502);
  });

  test('POST /admin/api/email/test returns 400 when driver is none and sends via resend when configured', async () => {
    const h1 = createHarness({ email: { driver: 'none' } });
    const admin1 = await registerAdmin(h1.app, h1.db);
    const noneRes = await h1.app.request('/admin/api/email/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin1.token}` },
      body: JSON.stringify({ to: 'test@example.com' }),
    });
    expect(noneRes.status).toBe(400);

    const h2 = createHarness({
      email: { driver: 'resend', resendApiKey: 're_test_123', from: 'noreply@example.com' },
    });
    const originalFetch = globalThis.fetch;
    let calledUrl = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      calledUrl = typeof input === 'string' ? input : input.toString();
      return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
    }) as typeof fetch;

    try {
      const admin2 = await registerAdmin(h2.app, h2.db);
      calledUrl = '';
      const okRes = await h2.app.request('/admin/api/email/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin2.token}` },
        body: JSON.stringify({ to: 'target@example.com' }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, driver: 'resend' });
      expect(calledUrl).toContain('https://api.resend.com/emails');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('GET /admin/api/backup returns a valid SQLite backup via VACUUM INTO', async () => {
    const { app, db } = createHarness();
    const admin = await registerAdmin(app, db);

    const res = await app.request('/admin/api/backup', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="nanofluxer-backup-.+\.db"$/,
    );

    const buf = new Uint8Array(await res.arrayBuffer());
    const header = new TextDecoder().decode(buf.slice(0, 15));
    expect(header).toBe('SQLite format 3');

    const tmpDir = makeTempDir();
    const backupFile = join(tmpDir, 'verify.db');
    writeFileSync(backupFile, buf);
    const backupDb = new Database(backupFile, { readonly: true });
    try {
      const row = backupDb.query('SELECT COUNT(*) AS count FROM users').get() as { count: number };
      expect(row.count).toBe(1);
    } finally {
      backupDb.close();
    }
  });

  test('Users: search, create, inspect detail, patch (with self-demote/disable guards), revoke session, and delete', async () => {
    const { app, db, bus, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db, 'rootadmin', 'root@example.com');
    const disabledIds: string[] = [];
    bus.on('USER_DISABLED', (payload) => {
      disabledIds.push(payload.id);
    });

    // Create user via POST /admin/api/users
    const createRes = await app.request('/admin/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({
        username: 'bob_special%',
        email: 'bob@example.com',
        password: 'BobPassword123!',
        is_instance_admin: false,
        email_verified: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdUser = (await createRes.json()) as { id: string; username: string; email_verified: boolean };
    expect(createdUser.username).toBe('bob_special%');
    expect(createdUser.email_verified).toBe(true);

    // Duplicate email -> 409
    const dupRes = await app.request('/admin/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({
        username: 'bob2',
        email: 'bob@example.com',
        password: 'BobPassword123!',
      }),
    });
    expect(dupRes.status).toBe(409);

    // Login as Bob to create an active session
    const loginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'bob@example.com', password: 'BobPassword123!' }),
    });
    expect(loginRes.status).toBe(200);

    // Search users with LIKE special char `%`
    const searchRes = await app.request('/admin/api/users?q=%25', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { users: Array<{ id: string }> };
    expect(searchBody.users.map((u) => u.id)).toEqual([createdUser.id]);

    // Add an OIDC link and guild membership for Bob to verify detail endpoint
    db.sqlite
      .query(
        `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email)
         VALUES (?, ?, 'https://idp.example.com', 'sub-bob', 'bob@example.com')`,
      )
      .run(snowflakes.generateString(), createdUser.id);

    const detailRes = await app.request(`/admin/api/users/${createdUser.id}`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      user: { id: string; username: string };
      oidc_links: Array<{ subject: string }>;
      sessions: Array<{ id: string }>;
      guilds: unknown[];
    };
    expect(detail.user.id).toBe(createdUser.id);
    expect(detail.oidc_links).toHaveLength(1);
    expect(detail.oidc_links[0]?.subject).toBe('sub-bob');
    expect(detail.sessions).toHaveLength(1);

    // Revoke specific session
    const sessionId = detail.sessions[0]!.id;
    const revokeRes = await app.request(`/admin/api/users/${createdUser.id}/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(revokeRes.status).toBe(204);

    // Self-demote & self-disable blocked -> 400
    const selfDemote = await app.request(`/admin/api/users/${admin.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ is_instance_admin: false }),
    });
    expect(selfDemote.status).toBe(400);

    const selfDisable = await app.request(`/admin/api/users/${admin.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ disabled: true }),
    });
    expect(selfDisable.status).toBe(400);

    // Self-delete blocked -> 400
    const selfDelete = await app.request(`/admin/api/users/${admin.userId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(selfDelete.status).toBe(400);

    // Patch Bob's password + disable
    const patchRes = await app.request(`/admin/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ password: 'NewBobPassword456!', disabled: true }),
    });
    expect(patchRes.status).toBe(200);
    expect(disabledIds).toContain(createdUser.id);

    // Bob owns a guild -> DELETE returns 409
    const bobLogin2 = await app.request(`/admin/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ disabled: false }),
    });
    expect(bobLogin2.status).toBe(200);
    const bobAuth = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'bob@example.com', password: 'NewBobPassword456!' }),
    });
    expect(bobAuth.status).toBe(200);
    const { token: staleToken } = (await bobAuth.json()) as { token: string };

    // A password reset by an admin signs the account out everywhere
    const resetRes = await app.request(`/admin/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ password: 'ThirdBobPassword789!' }),
    });
    expect(resetRes.status).toBe(200);
    expect((await app.request('/v1/users/@me', { headers: { Authorization: staleToken } })).status).toBe(401);
    const bobReauth = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'bob@example.com', password: 'ThirdBobPassword789!' }),
    });
    const { token: bobToken } = (await bobReauth.json()) as { token: string };

    const bobGuildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ name: 'Bob Guild' }),
    });
    expect(bobGuildRes.status).toBe(200);
    const bobGuild = (await bobGuildRes.json()) as { id: string };

    const deleteOwnerRes = await app.request(`/admin/api/users/${createdUser.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(deleteOwnerRes.status).toBe(409);

    // Delete Bob's guild, then delete Bob -> 204
    const delGuildRes = await app.request(`/admin/api/guilds/${bobGuild.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delGuildRes.status).toBe(204);

    const deleteUserRes = await app.request(`/admin/api/users/${createdUser.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(deleteUserRes.status).toBe(204);
  });

  test('Guilds & Invites: search, guild detail, create invite, list invites, delete invite', async () => {
    const { app, db } = createHarness();
    const admin = await registerAdmin(app, db);

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ name: 'Alpha Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; system_channel_id: string };

    // Search guilds
    const listGuilds = await app.request('/admin/api/guilds?q=Alpha', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listGuilds.status).toBe(200);
    const guildsBody = (await listGuilds.json()) as {
      guilds: Array<{ id: string; name: string; member_count: number; channel_count: number }>;
    };
    expect(guildsBody.guilds).toHaveLength(1);
    expect(guildsBody.guilds[0]?.member_count).toBe(1);
    expect(guildsBody.guilds[0]?.channel_count).toBeGreaterThanOrEqual(1);

    // Create invite without channel_id
    const createInvite = await app.request('/admin/api/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ guild_id: guild.id, max_uses: 5, max_age_seconds: 3600 }),
    });
    expect(createInvite.status).toBe(201);
    const invite = (await createInvite.json()) as { code: string; guild_id: string; max_uses: number };
    expect(invite.code.length).toBeGreaterThan(0);
    expect(invite.guild_id).toBe(guild.id);
    expect(invite.max_uses).toBe(5);

    // List invites
    const listInvites = await app.request(`/admin/api/invites?guild_id=${guild.id}`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listInvites.status).toBe(200);
    const invitesBody = (await listInvites.json()) as {
      invites: Array<{ code: string; guild_name: string; inviter_username: string }>;
    };
    expect(invitesBody.invites).toHaveLength(1);
    expect(invitesBody.invites[0]?.guild_name).toBe('Alpha Guild');
    expect(invitesBody.invites[0]?.inviter_username).toBe('adminuser');

    // Guild detail
    const guildDetail = await app.request(`/admin/api/guilds/${guild.id}`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(guildDetail.status).toBe(200);
    const detailBody = (await guildDetail.json()) as {
      guild: { id: string; name: string };
      channels: unknown[];
      roles: unknown[];
      members: unknown[];
      invites: unknown[];
      bans: unknown[];
      message_count: number;
    };
    expect(detailBody.guild.id).toBe(guild.id);
    expect(detailBody.channels.length).toBeGreaterThanOrEqual(1);
    expect(detailBody.roles.length).toBeGreaterThanOrEqual(1);
    expect(detailBody.members).toHaveLength(1);
    expect(detailBody.invites).toHaveLength(1);
    expect(detailBody.bans).toHaveLength(0);
    expect(detailBody.message_count).toBe(0);

    // Delete invite
    const delInvite = await app.request(`/admin/api/invites/${invite.code}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delInvite.status).toBe(204);

    // Delete missing invite -> 404
    const delMissing = await app.request(`/admin/api/invites/${invite.code}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delMissing.status).toBe(404);
  });

  test('Sessions get sliding 30-day expires_at and POST /admin/api/.../revoke-others keeps current session', async () => {
    const { app, db } = createHarness();
    const admin = await registerAdmin(app, db);
    const alice = await registerUser(app, 'alice_sess', 'alice_sess@example.com');

    // Second login for admin
    const adminLogin2 = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin@example.com', password: 'CorrectHorseBatteryStaple123!' }),
    });
    expect(adminLogin2.status).toBe(200);
    const { token: adminToken2 } = (await adminLogin2.json()) as { token: string };

    // Verify new sessions have ~30d expires_at
    const detailBefore = (await (
      await app.request(`/admin/api/users/${admin.userId}`, {
        headers: { Authorization: `Bearer ${adminToken2}` },
      })
    ).json()) as { sessions: Array<{ id: string; expires_at: string | null }> };
    expect(detailBefore.sessions).toHaveLength(2);
    for (const s of detailBefore.sessions) {
      expect(s.expires_at).not.toBeNull();
      const msAhead = Date.parse(s.expires_at!) - Date.now();
      expect(msAhead).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
      expect(msAhead).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000 + 60_000);
    }

    // Revoke other sessions for admin (keeps adminToken2)
    const revokeUserOthers = await app.request(`/admin/api/users/${admin.userId}/sessions/revoke-others`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken2}` },
    });
    expect(revokeUserOthers.status).toBe(200);
    expect(((await revokeUserOthers.json()) as { revoked: number }).revoked).toBe(1);

    // Original admin.token should now be rejected, while adminToken2 still works
    const oldMe = await app.request('/v1/users/@me', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(oldMe.status).toBe(401);

    // Revoke all other sessions across the instance (revokes alice, keeps adminToken2)
    const revokeGlobalOthers = await app.request('/admin/api/sessions/revoke-others', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken2}` },
    });
    expect(revokeGlobalOthers.status).toBe(200);
    expect(((await revokeGlobalOthers.json()) as { revoked: number }).revoked).toBe(1);

    const aliceMe = await app.request('/v1/users/@me', {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    expect(aliceMe.status).toBe(401);

    const statusRes = await app.request('/admin/api/status', {
      headers: { Authorization: `Bearer ${adminToken2}` },
    });
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as { counts: { active_sessions: number } }).counts.active_sessions).toBe(1);
  });
});

describe('Admin Panel v2 API — Part 2 (Voice, Messages, Bans, Reports, System DM)', () => {
  test('GET /admin/api/voice lists active voice states and DELETE /admin/api/voice/users/:user_id disconnects user', async () => {
    const { app, db, store, bus } = createHarness();
    const admin = await registerAdmin(app, db);
    const alice = await registerUser(app, 'alice', 'alice@example.com');

    // Create a guild and voice channel
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Voice Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string };

    const chanRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'lounge', type: 2 }),
    });
    expect(chanRes.status).toBe(200);
    const voiceChannel = (await chanRes.json()) as { id: string; name: string };

    // Populate active voice state in EphemeralStore
    store.setVoiceState({
      userId: alice.userId,
      guildId: guild.id,
      channelId: voiceChannel.id,
      sessionId: 'sess-alice-1',
      deaf: false,
      mute: false,
      selfDeaf: false,
      selfMute: true,
      selfStream: false,
      selfVideo: false,
      suppress: false,
    });

    const listRes = await app.request('/admin/api/voice', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      voice_states: Array<{
        user_id: string;
        username: string;
        channel_id: string;
        channel_name: string;
        guild_id: string | null;
        guild_name: string | null;
        dm_call: boolean;
      }>;
    };
    expect(listBody.voice_states).toHaveLength(1);
    expect(listBody.voice_states[0]?.user_id).toBe(alice.userId);
    expect(listBody.voice_states[0]?.username).toBe('alice');
    expect(listBody.voice_states[0]?.channel_name).toBe('lounge');
    expect(listBody.voice_states[0]?.guild_name).toBe('Voice Guild');
    expect(listBody.voice_states[0]?.dm_call).toBe(false);

    // Server mute/deafen via PATCH /admin/api/voice/users/:user_id
    const muteRes = await app.request(`/admin/api/voice/users/${alice.userId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mute: true, deaf: true }),
    });
    expect(muteRes.status).toBe(200);
    expect(store.getUserVoiceState(alice.userId)?.mute).toBe(true);
    expect(store.getUserVoiceState(alice.userId)?.deaf).toBe(true);

    const emitted: Array<{ channel_id: string | null; user_id: string }> = [];
    const unsub = bus.on('VOICE_STATE_UPDATE', (payload) => {
      emitted.push({ channel_id: payload.channel_id, user_id: payload.user_id });
    });

    const kickRes = await app.request(`/admin/api/voice/users/${alice.userId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    unsub();
    expect(kickRes.status).toBe(204);
    expect(store.getUserVoiceState(alice.userId)).toBeUndefined();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({ user_id: alice.userId, channel_id: null });

    // Second kick -> 404
    const kickMissing = await app.request(`/admin/api/voice/users/${alice.userId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(kickMissing.status).toBe(404);

    // MFA reset + OIDC unlink + Guild Vanity URL admin routes
    db.sqlite
      .query(
        `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email, created_at)
         VALUES ('link_1', ?, 'https://idp.example.com', 'sub_alice', 'alice@example.com', datetime('now'))`,
      )
      .run(alice.userId);
    const unlinkRes = await app.request(`/admin/api/users/${alice.userId}/oidc/link_1`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(unlinkRes.status).toBe(204);

    const mfaResetRes = await app.request(`/admin/api/users/${alice.userId}/mfa/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(mfaResetRes.status).toBe(200);

    const vanityPatch = await app.request(`/admin/api/guilds/${guild.id}/vanity-url`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'voice-lounge' }),
    });
    expect(vanityPatch.status).toBe(200);
    expect(((await vanityPatch.json()) as { code: string | null }).code).toBe('voice-lounge');

    const guildDetail = (await (
      await app.request(`/admin/api/guilds/${guild.id}`, {
        headers: { Authorization: `Bearer ${admin.token}` },
      })
    ).json()) as { vanity_code: string | null };
    expect(guildDetail.vanity_code).toBe('voice-lounge');

    const vanityDel = await app.request(`/admin/api/guilds/${guild.id}/vanity-url`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(vanityDel.status).toBe(204);
  });

  test('DELETE /admin/api/voice/users/:user_id sends full user_<id>_<connectionId> identity to LiveKit RemoveParticipant', async () => {
    const voiceOverrides: ConfigOverrides = {
      server: { publicUrl: 'https://chat.example.com' },
      admin: { webEnabled: true, cliOnly: false },
      voice: {
        enabled: true,
        livekitInternalUrl: 'http://127.0.0.1:17880',
        livekitApiKey: 'devkey',
        livekitApiSecret: 'secret_at_least_32_bytes_long_1234',
      },
    };
    const config = loadConfig(voiceOverrides);
    const db = openDatabase(':memory:');
    const snowflakes = new SnowflakeGenerator({ workerId: 1 });
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    const bus = new EventBus();
    const liveKitService = new LiveKitService({ db, config, store, bus, snowflakes });
    const app = createHttpApp({ config, db, snowflakes, store, bus, liveKitService });
    harnesses.push({ db, store, bus, snowflakes, app });

    const admin = await registerAdmin(app, db);
    const alice = await registerUser(app, 'alicevk', 'alicevk@example.com');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'LK Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string };
    await app.request(`/v1/guilds/${guild.id}/members/${alice.userId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    db.sqlite
      .query('INSERT OR IGNORE INTO guild_members (guild_id, user_id) VALUES (?, ?)')
      .run(guild.id, alice.userId);

    const chanRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'lk-voice', type: 2 }),
    });
    const voiceChannel = (await chanRes.json()) as { id: string };

    let capturedConnectionId: string | null = null;
    const unsubServer = bus.on('VOICE_SERVER_UPDATE', (payload) => {
      if (payload.user_id === alice.userId && payload.connection_id) {
        capturedConnectionId = payload.connection_id;
      }
    });
    await liveKitService.handleGatewayVoiceStateUpdate({
      userId: alice.userId,
      sessionId: 'sess-lk-1',
      guildId: guild.id,
      channelId: voiceChannel.id,
      ws: {} as never,
      data: {
        guild_id: guild.id,
        channel_id: voiceChannel.id,
        self_mute: false,
        self_deaf: false,
        self_video: false,
        self_stream: false,
      },
    });
    unsubServer();
    expect(capturedConnectionId).not.toBeNull();

    const removeCalls: Array<{ url: string; body: { room: string; identity: string } }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/twirp/livekit.RoomService/RemoveParticipant')) {
        removeCalls.push({
          url,
          body: JSON.parse(String(init?.body ?? '{}')) as { room: string; identity: string },
        });
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const kickRes = await app.request(`/admin/api/voice/users/${alice.userId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin.token}` },
      });
      expect(kickRes.status).toBe(204);
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0]?.body).toEqual({
      room: liveKitService.getRoomName(guild.id, voiceChannel.id),
      identity: `user_${alice.userId}_${capturedConnectionId}`,
    });
  });

  test('GET /admin/api/messages supports FTS5 search and DELETE /admin/api/messages/:id deletes and emits MESSAGE_DELETE', async () => {
    const { app, db, bus } = createHarness();
    const admin = await registerAdmin(app, db);

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Msg Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; channels?: Array<{ id: string }> };
    const channelRow = db.sqlite
      .query('SELECT id FROM channels WHERE guild_id = ? AND type = 0 LIMIT 1')
      .get(guild.id) as { id: string };

    const m1Res = await app.request(`/v1/channels/${channelRow.id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hello quantum pineapple world' }),
    });
    expect(m1Res.status).toBe(200);
    const m1 = (await m1Res.json()) as { id: string };

    const m2Res = await app.request(`/v1/channels/${channelRow.id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'ordinary chat message' }),
    });
    expect(m2Res.status).toBe(200);

    // Search via FTS5
    const searchRes = await app.request('/admin/api/messages?q=pineapple', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      messages: Array<{ id: string; content: string; author_username: string; guild_name: string }>;
    };
    expect(searchBody.messages).toHaveLength(1);
    expect(searchBody.messages[0]?.id).toBe(m1.id);
    expect(searchBody.messages[0]?.author_username).toBe('adminuser');
    expect(searchBody.messages[0]?.guild_name).toBe('Msg Guild');

    // Delete message
    const deletedEvents: Array<{ id: string; channel_id: string }> = [];
    const unsub = bus.on('MESSAGE_DELETE', (payload) => {
      deletedEvents.push({ id: payload.id, channel_id: payload.channel_id });
    });

    const delRes = await app.request(`/admin/api/messages/${m1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    unsub();
    expect(delRes.status).toBe(204);
    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0]).toEqual({ id: m1.id, channel_id: channelRow.id });

    const delMissing = await app.request(`/admin/api/messages/${m1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delMissing.status).toBe(404);
  });

  test('GET /admin/api/bans lists bans and DELETE /admin/api/bans/:guild_id/:user_id unbans and emits GUILD_BAN_REMOVE', async () => {
    const { app, db, bus } = createHarness();
    const admin = await registerAdmin(app, db);
    const bob = await registerUser(app, 'bob', 'bob@example.com');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ban Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string };

    db.sqlite
      .query('INSERT INTO guild_bans (guild_id, user_id, reason, banned_by) VALUES (?, ?, ?, ?)')
      .run(guild.id, bob.userId, 'spamming', admin.userId);

    const listRes = await app.request(`/admin/api/bans?guild_id=${guild.id}`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      bans: Array<{ guild_id: string; guild_name: string; user_id: string; username: string; reason: string }>;
    };
    expect(listBody.bans).toHaveLength(1);
    expect(listBody.bans[0]?.username).toBe('bob');
    expect(listBody.bans[0]?.guild_name).toBe('Ban Guild');
    expect(listBody.bans[0]?.reason).toBe('spamming');

    const unbanEvents: Array<{ guild_id: string; user_id: unknown }> = [];
    const unsub = bus.on('GUILD_BAN_REMOVE', (payload) => {
      unbanEvents.push({ guild_id: payload.guild_id, user_id: payload.user.id });
    });

    const unbanRes = await app.request(`/admin/api/bans/${guild.id}/${bob.userId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    unsub();
    expect(unbanRes.status).toBe(204);
    expect(unbanEvents).toHaveLength(1);
    expect(unbanEvents[0]).toEqual({ guild_id: guild.id, user_id: bob.userId });

    const unbanMissing = await app.request(`/admin/api/bans/${guild.id}/${bob.userId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(unbanMissing.status).toBe(404);
  });

  test('GET /admin/api/reports and PATCH /admin/api/reports/:id list, resolve, dismiss, and reopen reports', async () => {
    const { app, db, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);
    const reporter = await registerUser(app, 'reporter', 'reporter@example.com');
    const target = await registerUser(app, 'target', 'target@example.com');

    const reportId = snowflakes.generateString();
    db.sqlite
      .query(
        `INSERT INTO reports (id, reporter_id, target_type, target_id, reason, status)
         VALUES (?, ?, 'user', ?, 'abusive behavior', 'open')`,
      )
      .run(reportId, reporter.userId, target.userId);

    const listOpen = await app.request('/admin/api/reports?status=open', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listOpen.status).toBe(200);
    const openBody = (await listOpen.json()) as {
      reports: Array<{ id: string; reporter_username: string; status: string }>;
    };
    expect(openBody.reports).toHaveLength(1);
    expect(openBody.reports[0]?.id).toBe(reportId);
    expect(openBody.reports[0]?.reporter_username).toBe('reporter');

    // Resolve
    const resolveRes = await app.request(`/admin/api/reports/${reportId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', resolution_note: 'Warned user' }),
    });
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as {
      status: string;
      resolved_by: string | null;
      resolution_note: string | null;
      resolved_at: string | null;
    };
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolved_by).toBe(admin.userId);
    expect(resolved.resolution_note).toBe('Warned user');
    expect(resolved.resolved_at).not.toBeNull();

    // Dismiss
    const dismissRes = await app.request(`/admin/api/reports/${reportId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'dismissed', resolution_note: 'False alarm' }),
    });
    expect(dismissRes.status).toBe(200);
    const dismissed = (await dismissRes.json()) as { status: string; resolved_at: string | null };
    expect(dismissed.status).toBe('dismissed');
    expect(dismissed.resolved_at).not.toBeNull();

    // Reopen -> clears resolved_at and resolved_by
    const reopenRes = await app.request(`/admin/api/reports/${reportId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'open' }),
    });
    expect(reopenRes.status).toBe(200);
    const reopened = (await reopenRes.json()) as {
      status: string;
      resolved_by: string | null;
      resolved_at: string | null;
    };
    expect(reopened.status).toBe('open');
    expect(reopened.resolved_by).toBeNull();
    expect(reopened.resolved_at).toBeNull();
  });

  test('POST /admin/api/system-dm sends single and broadcast DMs and emits MESSAGE_CREATE', async () => {
    const { app, db, bus } = createHarness();
    const admin = await registerAdmin(app, db);
    const u1 = await registerUser(app, 'userone', 'u1@example.com');
    await registerUser(app, 'usertwo', 'u2@example.com');

    const events: Array<{ channel_id: string; content: string; guild_id: string | null }> = [];
    const unsub = bus.on('MESSAGE_CREATE', (payload) => {
      events.push({ channel_id: payload.channel_id, content: payload.content, guild_id: payload.guild_id });
    });

    // Single user DM
    const singleRes = await app.request('/admin/api/system-dm', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: u1.userId, content: 'Welcome to NanoFluxer!' }),
    });
    expect(singleRes.status).toBe(200);
    const singleBody = (await singleRes.json()) as { sent_count: number; channel_ids: string[] };
    expect(singleBody.sent_count).toBe(1);
    expect(singleBody.channel_ids).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.content).toBe('Welcome to NanoFluxer!');
    expect(events[0]?.guild_id).toBeNull();

    // Broadcast DM (reuses u1's DM channel and creates u2's)
    const broadcastRes = await app.request('/admin/api/system-dm', {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true, content: 'Scheduled maintenance tonight.' }),
    });
    unsub();
    expect(broadcastRes.status).toBe(200);
    const broadcastBody = (await broadcastRes.json()) as { sent_count: number; channel_ids: string[] };
    expect(broadcastBody.sent_count).toBe(2);
    expect(broadcastBody.channel_ids).toContain(singleBody.channel_ids[0]!);
    expect(events).toHaveLength(3);
  });
});

describe('Admin Panel v2 API — Part 3 (v0.4.0 Operational Controls)', () => {
  test('--cli-only (admin.webEnabled = false) returns 404 on new v0.4.0 admin routes', async () => {
    const { app } = createHarness({ admin: { webEnabled: false, cliOnly: true } });

    const routes: Array<[string, string]> = [
      ['GET', '/admin/api/applications'],
      ['POST', '/admin/api/applications/123/revoke-tokens'],
      ['DELETE', '/admin/api/applications/123'],
      ['DELETE', '/admin/api/voice/stages/123'],
      ['DELETE', '/admin/api/users/123/mobile-devices/456'],
      ['DELETE', '/admin/api/guilds/123/webhooks/456'],
    ];

    for (const [method, path] of routes) {
      const res = await app.request(path, { method });
      expect(res.status).toBe(404);
    }
  });

  test('GET /admin/api/status includes applications, active_stages, and webhooks counts', async () => {
    const { app, db, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ name: 'Extended Status Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; system_channel_id: string };

    db.sqlite
      .query("INSERT INTO bot_applications (id, owner_id, name) VALUES (?, ?, 'Status Bot')")
      .run(snowflakes.generateString(), admin.userId);
    db.sqlite
      .query(
        "INSERT INTO stage_instances (id, guild_id, channel_id, topic, privacy_level) VALUES (?, ?, ?, 'Town Hall', 2)",
      )
      .run(snowflakes.generateString(), guild.id, guild.system_channel_id);
    db.sqlite
      .query("INSERT INTO webhooks (id, guild_id, channel_id, creator_id, name, token) VALUES (?, ?, ?, ?, 'Status Hook', 'tok_secret')")
      .run(snowflakes.generateString(), guild.id, guild.system_channel_id, admin.userId);

    const statusRes = await app.request('/admin/api/status', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(statusRes.status).toBe(200);
    const body = (await statusRes.json()) as { counts: Record<string, number> };
    expect(body.counts.applications).toBe(1);
    expect(body.counts.active_stages).toBe(1);
    expect(body.counts.webhooks).toBe(1);
  });

  test('GET /admin/api/users/:id returns sanitized mobile_devices and favorites_summary, and DELETE removes a device', async () => {
    const { app, db, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);
    const alice = await registerUser(app, 'devuser', 'devuser@example.com');

    const deviceId = snowflakes.generateString();
    db.sqlite
      .query(
        `INSERT INTO user_mobile_devices (id, user_id, platform, token, user_agent, app_id, provider_environment, encryption_key, auth_secret)
         VALUES (?, ?, 'fcm', 'push_token_secret', 'NanofluxerAndroid/0.4', 'chat.nanofluxer.app', 'production', 'enc_secret', 'auth_secret_val')`,
      )
      .run(deviceId, alice.userId);

    db.sqlite
      .query(
        `INSERT INTO user_favorites (id, user_id, kind, name, size, stored)
         VALUES (?, ?, 'image', 'cat.png', 2048, 1), (?, ?, 'gif', 'wave.gif', 512, 0)`,
      )
      .run(snowflakes.generateString(), alice.userId, snowflakes.generateString(), alice.userId);

    const detailRes = await app.request(`/admin/api/users/${alice.userId}`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      mobile_devices: Array<Record<string, unknown>>;
      favorites_summary: { count: number; stored_count: number; total_bytes: number };
    };
    expect(detail.favorites_summary).toEqual({ count: 2, stored_count: 1, total_bytes: 2560 });
    expect(detail.mobile_devices).toHaveLength(1);
    expect(detail.mobile_devices[0]?.platform).toBe('fcm');
    expect(detail.mobile_devices[0]?.app_id).toBe('chat.nanofluxer.app');
    expect(detail.mobile_devices[0]?.token).toBeUndefined();
    expect(detail.mobile_devices[0]?.encryption_key).toBeUndefined();
    expect(detail.mobile_devices[0]?.auth_secret).toBeUndefined();

    const delRes = await app.request(`/admin/api/users/${alice.userId}/mobile-devices/${deviceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delRes.status).toBe(204);

    const delMissing = await app.request(`/admin/api/users/${alice.userId}/mobile-devices/${deviceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delMissing.status).toBe(404);
  });

  test('GET /admin/api/guilds/:id exposes webhooks without token and DELETE removes webhook + emits WEBHOOKS_UPDATE', async () => {
    const { app, db, bus, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ name: 'Webhook Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; system_channel_id: string };

    const webhookId = snowflakes.generateString();
    db.sqlite
      .query(
        `INSERT INTO webhooks (id, guild_id, channel_id, creator_id, name, token, type)
         VALUES (?, ?, ?, ?, 'CI Alerts', 'super_secret_webhook_token', 1)`,
      )
      .run(webhookId, guild.id, guild.system_channel_id, admin.userId);

    const detailRes = await app.request(`/admin/api/guilds/${guild.id}`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { webhooks: Array<Record<string, unknown>> };
    expect(detail.webhooks).toHaveLength(1);
    expect(detail.webhooks[0]?.name).toBe('CI Alerts');
    expect(detail.webhooks[0]?.token).toBeUndefined();

    const webhookEvents: Array<{ guild_id: string; channel_id: string }> = [];
    const unsub = bus.on('WEBHOOKS_UPDATE', (p) => {
      webhookEvents.push({ guild_id: p.guild_id, channel_id: p.channel_id });
    });

    const delRes = await app.request(`/admin/api/guilds/${guild.id}/webhooks/${webhookId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    unsub();
    expect(delRes.status).toBe(204);
    expect(webhookEvents).toEqual([{ guild_id: guild.id, channel_id: guild.system_channel_id }]);

    const delMissing = await app.request(`/admin/api/guilds/${guild.id}/webhooks/${webhookId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delMissing.status).toBe(404);
  });

  test('OAuth2 Applications admin routes list, filter, revoke tokens, and delete applications safely', async () => {
    const { app, db, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);
    const dev = await registerUser(app, 'appdev', 'appdev@example.com');

    const appId = snowflakes.generateString();
    db.sqlite
      .query(
        `INSERT INTO bot_applications (id, owner_id, name, description, client_secret_hash, redirect_uris_json)
         VALUES (?, ?, 'Bridge App', 'Matrix bridge', ?, ?)`,
      )
      .run(
        appId,
        dev.userId,
        createHash('sha256').update('client_secret').digest('hex'),
        JSON.stringify(['https://bridge.example.com/callback']),
      );

    db.sqlite
      .query("INSERT INTO oauth2_authorizations (id, user_id, application_id, scopes_json) VALUES (?, ?, ?, '[\"identify\"]')")
      .run(snowflakes.generateString(), admin.userId, appId);

    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    db.sqlite
      .query(
        `INSERT INTO oauth2_tokens (token_hash, token_type, application_id, user_id, scopes_json, expires_at)
         VALUES (?, 'access', ?, ?, '["identify"]', ?), (?, 'refresh', ?, ?, '["identify"]', ?)`,
      )
      .run(
        createHash('sha256').update('tok1').digest('hex'),
        appId,
        admin.userId,
        futureIso,
        createHash('sha256').update('tok2').digest('hex'),
        appId,
        admin.userId,
        futureIso,
      );

    const listRes = await app.request('/admin/api/applications?q=Bridge', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { applications: Array<Record<string, unknown>> };
    expect(listBody.applications).toHaveLength(1);
    const item = listBody.applications[0]!;
    expect(item.name).toBe('Bridge App');
    expect(item.owner_username).toBe('appdev');
    expect(item.has_client_secret).toBe(true);
    expect(item.client_secret_hash).toBeUndefined();
    expect(item.redirect_uris).toEqual(['https://bridge.example.com/callback']);
    expect(item.active_token_count).toBe(2);
    expect(item.authorization_count).toBe(1);

    const revokeRes = await app.request(`/admin/api/applications/${appId}/revoke-tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ application_id: appId, revoked: 2 });

    const afterRevoke = (await (
      await app.request('/admin/api/applications', {
        headers: { Authorization: `Bearer ${admin.token}` },
      })
    ).json()) as { applications: Array<{ active_token_count: number }> };
    expect(afterRevoke.applications[0]?.active_token_count).toBe(0);

    const delRes = await app.request(`/admin/api/applications/${appId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(delRes.status).toBe(204);

    expect(db.sqlite.query('SELECT COUNT(*) AS c FROM oauth2_tokens WHERE application_id = ?').get(appId)).toEqual({ c: 0 });
    expect(db.sqlite.query('SELECT COUNT(*) AS c FROM oauth2_authorizations WHERE application_id = ?').get(appId)).toEqual({ c: 0 });
    expect((await app.request(`/admin/api/applications/${appId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${admin.token}` } })).status).toBe(404);
  });

  test('GET /admin/api/voice returns stage_instances even when voice_states is empty, and DELETE ends stage', async () => {
    const { app, db, bus, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ name: 'Stage Admin Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; system_channel_id: string };

    const stageId = snowflakes.generateString();
    db.sqlite
      .query(
        `INSERT INTO stage_instances (id, guild_id, channel_id, topic, privacy_level, discoverable_disabled)
         VALUES (?, ?, ?, 'Release Q&A', 1, 0)`,
      )
      .run(stageId, guild.id, guild.system_channel_id);

    const voiceRes = await app.request('/admin/api/voice', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(voiceRes.status).toBe(200);
    const voiceBody = (await voiceRes.json()) as {
      voice_states: unknown[];
      stage_instances: Array<{ id: string; channel_id: string; topic: string; discoverable_disabled: boolean }>;
    };
    expect(voiceBody.voice_states).toEqual([]);
    expect(voiceBody.stage_instances).toHaveLength(1);
    expect(voiceBody.stage_instances[0]?.topic).toBe('Release Q&A');
    expect(voiceBody.stage_instances[0]?.discoverable_disabled).toBe(false);

    const stageEvents: Array<{ id: string; guild_id: string; channel_id: string }> = [];
    const unsub = bus.on('STAGE_INSTANCE_DELETE', (p) => {
      stageEvents.push({ id: p.id, guild_id: p.guild_id, channel_id: p.channel_id });
    });

    const endRes = await app.request(`/admin/api/voice/stages/${guild.system_channel_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    unsub();
    expect(endRes.status).toBe(204);
    expect(stageEvents).toEqual([{ id: stageId, guild_id: guild.id, channel_id: guild.system_channel_id }]);

    const endMissing = await app.request(`/admin/api/voice/stages/${guild.system_channel_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(endMissing.status).toBe(404);
  });

  test('Reports API attaches multi-step report_submissions details when present and syncs status on patch', async () => {
    const { app, db, snowflakes } = createHarness();
    const admin = await registerAdmin(app, db);
    const reporter = await registerUser(app, 'flowrep', 'flowrep@example.com');
    const target = await registerUser(app, 'flowtarget', 'flowtarget@example.com');

    const flowReportId = snowflakes.generateString();
    const legacyReportId = snowflakes.generateString();
    const steps = [{ node: 'category', option: 'harassment' }, { node: 'details', text: 'Repeated DM spam' }];

    db.sqlite
      .query(
        `INSERT INTO reports (id, reporter_id, target_type, target_id, reason, status)
         VALUES (?, ?, 'user', ?, 'harassment', 'open'), (?, ?, 'user', ?, 'legacy report', 'open')`,
      )
      .run(flowReportId, reporter.userId, target.userId, legacyReportId, reporter.userId, admin.userId);

    db.sqlite
      .query(
        `INSERT INTO report_submissions (id, reporter_id, target_type, target_id, revision_hash, steps_json, status)
         VALUES (?, ?, 'user', ?, 'rev_abc123', ?, 'submitted')`,
      )
      .run(flowReportId, reporter.userId, target.userId, JSON.stringify(steps));

    const listRes = await app.request('/admin/api/reports?status=open', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      reports: Array<{ id: string; submission: { revision_hash: string; steps: unknown[] } | null }>;
    };
    const byId = new Map(listBody.reports.map((r) => [r.id, r]));
    expect(byId.get(flowReportId)?.submission).toEqual({
      revision_hash: 'rev_abc123',
      steps,
    });
    expect(byId.get(legacyReportId)?.submission).toBeNull();

    const patchRes = await app.request(`/admin/api/reports/${flowReportId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', resolution_note: 'Handled' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      status: string;
      submission: { revision_hash: string; steps: unknown[] } | null;
    };
    expect(patched.status).toBe('resolved');
    expect(patched.submission?.revision_hash).toBe('rev_abc123');
    const subRow = db.sqlite
      .query('SELECT status FROM report_submissions WHERE id = ?')
      .get(flowReportId) as { status: string } | null;
    expect(subRow?.status).toBe('resolved');
  });
});
