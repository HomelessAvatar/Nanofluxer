// SPDX-License-Identifier: AGPL-3.0-or-later

import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../../src/admin/CliCommands';
import { createHttpApp } from '../../src/app';
import { loadConfig, type ConfigOverrides } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus, type DomainEvent } from '../../src/runtime/EventBus';
import { LocalStorageDriver } from '../../src/storage/LocalStorageDriver';
import { Supervisor } from '../../src/supervisor/Supervisor';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = 'nanofluxer-task12-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createHarness(overrides: ConfigOverrides = {}): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    ...overrides,
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
  });
  const harness = { db, store, app };
  harnesses.push(harness);
  return harness;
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

describe('Optional /admin Web Panel', () => {
  test('admin.webEnabled = false (--cli-only) returns 404 on /admin and /admin/api/status', async () => {
    const { app } = createHarness({ admin: { webEnabled: false, cliOnly: true } });

    const htmlRes = await app.request('/admin');
    expect(htmlRes.status).toBe(404);

    const jsRes = await app.request('/admin/admin.js');
    expect(jsRes.status).toBe(404);

    const apiRes = await app.request('/admin/api/status');
    expect(apiRes.status).toBe(404);
  });

  test('admin.webEnabled = true serves SPA, rejects non-admin with 403, and allows instance admin', async () => {
    const { app, db } = createHarness({ admin: { webEnabled: true, cliOnly: false } });

    const htmlRes = await app.request('/admin');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type') ?? '').toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('Nanofluxer Admin');

    const jsRes = await app.request('/admin/admin.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type') ?? '').toContain('javascript');

    // Unauthenticated -> 401
    const unauthRes = await app.request('/admin/api/status');
    expect(unauthRes.status).toBe(401);

    // Non-admin user -> 403
    const regular = await registerUser(app, 'regularuser', 'regular@example.com');
    const nonAdminStatus = await app.request('/admin/api/status', {
      headers: { Authorization: `Bearer ${regular.token}` },
    });
    expect(nonAdminStatus.status).toBe(403);

    const nonAdminAudit = await app.request('/admin/api/audit-logs', {
      headers: { Authorization: `Bearer ${regular.token}` },
    });
    expect(nonAdminAudit.status).toBe(403);

    // Promote user to instance admin
    const admin = await registerUser(app, 'instadmin', 'admin@example.com');
    db.sqlite.query('UPDATE users SET is_instance_admin = 1 WHERE id = ?').run(admin.userId);

    // Create a guild and an audit log entry so /admin/api/audit-logs returns real data
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Admin Test Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string };

    await app.request(`/v1/guilds/${guild.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${admin.token}`,
        'Content-Type': 'application/json',
        'X-Audit-Log-Reason': 'Admin panel audit test',
      },
      body: JSON.stringify({ name: 'Admin Renamed Guild' }),
    });

    const statusRes = await app.request('/admin/api/status', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      version: string;
      counts: { users: number; guilds: number };
      server: { webEnabled: boolean };
    };
    expect(statusJson.version).toBe('0.4.2');
    expect(statusJson.counts.users).toBe(2);
    expect(statusJson.counts.guilds).toBe(1);
    expect(statusJson.server.webEnabled).toBe(true);

    const auditRes = await app.request('/admin/api/audit-logs', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      audit_log_entries: Array<{ guild_id: string; reason?: string }>;
    };
    expect(auditJson.audit_log_entries.length).toBeGreaterThanOrEqual(1);
    expect(auditJson.audit_log_entries[0]!.guild_id).toBe(guild.id);
    expect(auditJson.audit_log_entries[0]!.reason).toBe('Admin panel audit test');

    // List and update users via /admin/api/users
    const usersRes = await app.request('/admin/api/users', {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(usersRes.status).toBe(200);
    const usersJson = (await usersRes.json()) as { users: Array<{ id: string; username: string }> };
    expect(usersJson.users.length).toBe(2);

    const patchRes = await app.request(`/admin/api/users/${regular.userId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${admin.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ disabled: true }),
    });
    expect(patchRes.status).toBe(200);
  });
});

describe('Admin CLI (nanofluxer ctl & --version)', () => {
  test('--version prints 0.4.2 and exits 0', async () => {
    const result = await runCli(['--version']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('0.4.2');
  });

  test('ctl init, setup-token, users, status, and backup create valid SQLite backup', async () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'nanofluxer.toml');
    const dbPath = join(dir, 'data', 'nanofluxer.db');
    const backupPath = join(dir, 'backups', 'nanofluxer-backup.db');

    const initResult = await runCli(['ctl', 'init', '--config', configPath, '--db', dbPath], {
      cwd: dir,
    });
    expect(initResult.exitCode).toBe(0);
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(dbPath)).toBe(true);

    const tokenResult = await runCli(['ctl', 'setup-token', '--config', configPath, '--json'], {
      cwd: dir,
    });
    expect(tokenResult.exitCode).toBe(0);
    const tokenPayload = JSON.parse(tokenResult.stdout) as { token: string };
    expect(tokenPayload.token).toMatch(/^nf_setup_/);

    const createUserResult = await runCli(
      [
        'ctl',
        'users',
        'create',
        '--config',
        configPath,
        '--username',
        'cliadmin',
        '--email',
        'cliadmin@example.com',
        '--password',
        'SuperSecureCliPass123!',
        '--admin',
      ],
      { cwd: dir },
    );
    expect(createUserResult.exitCode).toBe(0);

    const statusResult = await runCli(['ctl', 'status', '--config', configPath, '--json'], {
      cwd: dir,
    });
    expect(statusResult.exitCode).toBe(0);
    const statusPayload = JSON.parse(statusResult.stdout) as {
      version: string;
      counts: { users: number };
    };
    expect(statusPayload.version).toBe('0.4.2');
    expect(statusPayload.counts.users).toBe(1);

    const backupResult = await runCli(['ctl', 'backup', backupPath, '--config', configPath], {
      cwd: dir,
    });
    expect(backupResult.exitCode).toBe(0);
    expect(existsSync(backupPath)).toBe(true);

    // Verify backup is a valid SQLite database containing the created user
    const backupDb = new Database(backupPath, { readonly: true });
    try {
      const row = backupDb
        .query('SELECT username, is_instance_admin FROM users WHERE username = ?')
        .get('cliadmin') as { username: string; is_instance_admin: number } | null;
      expect(row).not.toBeNull();
      expect(row!.username).toBe('cliadmin');
      expect(row!.is_instance_admin).toBe(1);
    } finally {
      backupDb.close();
    }
  });

  test('boolean flags do not consume positional args and ctl users disable revokes active sessions', async () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'nanofluxer.toml');
    const dbPath = join(dir, 'data', 'nanofluxer.db');
    const jsonBackupPath = join(dir, 'backups', 'json-flag-backup.db');

    const initResult = await runCli(['ctl', 'init', '--config', configPath, '--db', dbPath], { cwd: dir });
    expect(initResult.exitCode).toBe(0);

    const createRes = await runCli(
      [
        'ctl',
        'users',
        'create',
        '--config',
        configPath,
        '--username',
        'alice',
        '--email',
        'alice@example.com',
        '--password',
        'CorrectHorseBatteryStaple123!',
      ],
      { cwd: dir },
    );
    expect(createRes.exitCode).toBe(0);

    // Boolean --json before positional arg must not swallow 'alice'
    const promoteRes = await runCli(['ctl', 'users', 'promote', '--json', 'alice', '--config', configPath], {
      cwd: dir,
    });
    expect(promoteRes.exitCode).toBe(0);

    // Boolean --json before positional backup path must not swallow jsonBackupPath
    const backupRes = await runCli(['ctl', 'backup', '--json', jsonBackupPath, '--config', configPath], {
      cwd: dir,
    });
    expect(backupRes.exitCode).toBe(0);
    const backupPayload = JSON.parse(backupRes.stdout) as { backup_path: string };
    expect(backupPayload.backup_path).toBe(jsonBackupPath);
    expect(existsSync(jsonBackupPath)).toBe(true);

    // Verify ctl users disable revokes active sessions
    const db = openDatabase(dbPath);
    let sessionId = '';
    try {
      const alice = db.sqlite.query('SELECT id FROM users WHERE username = ?').get('alice') as { id: string };
      sessionId = 'sess_test_1';
      db.sqlite
        .query('INSERT INTO sessions (id, user_id, token_hash) VALUES (?, ?, ?)')
        .run(sessionId, alice.id, 'hash_test_1');
    } finally {
      db.close();
    }

    const disableRes = await runCli(['ctl', 'users', 'disable', 'alice', '--config', configPath], { cwd: dir });
    expect(disableRes.exitCode).toBe(0);

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const userRow = verifyDb.query('SELECT disabled FROM users WHERE username = ?').get('alice') as {
        disabled: number;
      };
      expect(userRow.disabled).toBe(1);
      const sessRow = verifyDb.query('SELECT revoked_at FROM sessions WHERE id = ?').get(sessionId) as {
        revoked_at: string | null;
      };
      expect(sessRow.revoked_at).not.toBeNull();
    } finally {
      verifyDb.close();
    }
  });
});

describe('Supervisor config generation', () => {
  test('generates livekit.yaml and Caddyfile from AppConfig', () => {
    const dir = makeTempDir();
    const config = loadConfig({
      server: { host: '127.0.0.1', port: 18080, publicUrl: 'https://chat.example.com' },
      voice: {
        enabled: true,
        livekitApiKey: 'nfkey',
        livekitApiSecret: 'nfsecret-super-long-32-chars-minimum',
        tcpPort: 7881,
        udpPort: 7882,
        dynacast: true,
      },
      media: { dataDir: join(dir, 'media'), publicCaddyServe: true },
    });

    const supervisor = new Supervisor({ config, runtimeDir: dir });
    const files = supervisor.writeConfigs();

    expect(existsSync(files.livekitConfigPath)).toBe(true);
    expect(existsSync(files.caddyfilePath)).toBe(true);

    const livekitYaml = readFileSync(files.livekitConfigPath, 'utf8');
    expect(livekitYaml).toContain('dynacast: true');
    expect(livekitYaml).toContain('tcp_port: 7881');
    expect(livekitYaml).toContain('udp_port: 7882');

    const caddyfile = readFileSync(files.caddyfilePath, 'utf8');
    expect(caddyfile).toContain('chat.example.com');
    expect(caddyfile).toContain('127.0.0.1:18080');
    expect(caddyfile).toContain('/livekit*');
    expect(caddyfile).toContain('/auth/callback');
    expect(caddyfile).toContain('/brand/*');
    expect(caddyfile).not.toContain('/auth/sso/callback');
    expect(caddyfile).not.toContain('/auth/*');
  });

  test('Supervisor resolves persisted LiveKit secret from instance_config when db is provided', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nanofluxer-sup-secret-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'test.db'));
    try {
      const config = loadConfig({
        server: { host: '0.0.0.0', port: 18080, publicUrl: 'https://chat.example.com' },
        voice: { enabled: true, livekitApiKey: 'nfkey', livekitApiSecret: '' },
      });

      const supervisor = new Supervisor({ config, db, runtimeDir: dir });
      const files = supervisor.writeConfigs();
      const livekitYaml = readFileSync(files.livekitConfigPath, 'utf8');
      const stored = db.sqlite
        .query("SELECT value FROM instance_config WHERE key = 'voice.livekit_api_secret'")
        .get() as { value: string } | null;

      expect(stored?.value).toBeTruthy();
      expect(livekitYaml).toContain(stored!.value);
      expect(livekitYaml).toContain('http://127.0.0.1:18080/internal/livekit/webhook');
    } finally {
      db.close();
    }
  });

  test('/admin web UI includes SSO Login support and admin API guild delete / user disable emit cleanup events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nanofluxer-admin-sso-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'test.db'));
    const store = new EphemeralStore({ cleanupIntervalMs: 0 });
    const bus = new EventBus();
    const events: DomainEvent[] = [];
    bus.subscribe((e) => {
      events.push(e);
    });
    const config = loadConfig({
      admin: { webEnabled: true },
      media: { dataDir: join(dir, 'media') },
    });
    const snowflakes = new SnowflakeGenerator({ workerId: 1 });
    const storageDriver = new LocalStorageDriver(config.media.dataDir);
    const app = createHttpApp({ config, db, snowflakes, store, bus, storageDriver });

    try {
      const htmlRes = await app.request('/admin');
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('id="sso-login-section"');
      expect(html).toContain('id="sso-login-btn"');
      for (const tab of [
        'overview',
        'system-dm',
        'users',
        'guilds',
        'invites',
        'applications',
        'reports',
        'messages',
        'voice',
        'bans',
        'audit',
      ]) {
        expect(html).toContain(`data-tab="${tab}"`);
        expect(html).toContain(`id="view-${tab}"`);
      }
      expect(html).toContain('id="version-badge"');
      expect(html).toContain('v0.4.2');
      expect(html).toContain('id="detail-drawer"');
      expect(html).toContain('id="stages-tbody"');
      expect(html).toContain('id="applications-tbody"');

      const jsRes = await app.request('/admin/admin.js');
      expect(jsRes.status).toBe(200);
      const js = await jsRes.text();
      expect(js).toContain('/.well-known/fluxer');
      expect(js).toContain('/v1/auth/sso/start');
      expect(js).toContain('/v1/auth/sso/complete');
      expect(js).toContain('escapeHtml');
      expect(js).toContain('/admin/api/system-dm');
      expect(js).toContain('/admin/api/invites');
      expect(js).toContain('/admin/api/applications');
      expect(js).toContain('/admin/api/reports');
      expect(js).toContain('/admin/api/messages');
      expect(js).toContain('/admin/api/voice');
      expect(js).toContain('/admin/api/voice/stages/');
      expect(js).toContain('/admin/api/bans');
      expect(js).toContain('mobile-devices');
      expect(js).toContain('webhooks');
      expect(js).not.toContain('window.confirm');
      expect(js).not.toContain('window.alert');

      // Register admin + target user, create guild with attachment
      const adminReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'adm@example.com', username: 'adm', password: 'password1234' }),
      });
      const adminBody = (await adminReg.json()) as { token: string; user_id: string };
      db.sqlite.query('UPDATE users SET is_instance_admin = 1 WHERE id = ?').run(adminBody.user_id);

      const targetReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'usr@example.com', username: 'usr', password: 'password1234' }),
      });
      const targetBody = (await targetReg.json()) as { token: string; user_id: string };

      const guildRes = await app.request('/v1/guilds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: adminBody.token },
        body: JSON.stringify({ name: 'Admin Delete Guild' }),
      });
      const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
      const channelId = guild.channels[0]!.id;

      // Write attachment file to storage and attach to a message in the guild
      const storageKey = `att/${snowflakes.generateString()}/test.txt`;
      await storageDriver.writeStream(storageKey, new Blob([new Uint8Array([1, 2, 3, 4, 5])]).stream(), {
        maxBytes: 1024,
      });
      expect(await storageDriver.statObject(storageKey)).not.toBeNull();
      const msgId = snowflakes.generateString();
      db.sqlite
        .query("INSERT INTO messages (id, channel_id, guild_id, author_id, content) VALUES (?, ?, ?, ?, 'hi')")
        .run(msgId, channelId, guild.id, adminBody.user_id);
      db.sqlite
        .query(
          "INSERT INTO attachments (id, message_id, channel_id, filename, size, content_type, storage_key) VALUES (?, ?, ?, 'test.txt', 5, 'text/plain', ?)",
        )
        .run(snowflakes.generateString(), msgId, channelId, storageKey);

      const delGuildRes = await app.request(`/admin/api/guilds/${guild.id}`, {
        method: 'DELETE',
        headers: { Authorization: adminBody.token },
      });
      expect(delGuildRes.status).toBe(204);
      expect(events.some((e) => e.type === 'GUILD_DELETE' && e.payload.id === guild.id)).toBe(true);
      expect(await storageDriver.statObject(storageKey)).toBeNull();

      const disableRes = await app.request(`/admin/api/users/${targetBody.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: adminBody.token },
        body: JSON.stringify({ disabled: true }),
      });
      expect(disableRes.status).toBe(200);
      expect(events.some((e) => e.type === 'USER_DISABLED' && e.payload.id === targetBody.user_id)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('POST /reports and POST /v1/reports', () => {
  test('requires authentication, validates target existence, deduplicates open reports, and creates report', async () => {
    const { app, db } = createHarness();
    const reporter = await registerUser(app, 'reporter', 'reporter@example.com');
    const target = await registerUser(app, 'targetuser', 'target@example.com');

    // Unauthenticated request -> 401
    const unauthRes = await app.request('/v1/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_type: 'user',
        target_id: target.userId,
        reason: 'Spamming',
      }),
    });
    expect(unauthRes.status).toBe(401);

    // Missing target -> 404
    const missingRes = await app.request('/v1/reports', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reporter.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        target_type: 'user',
        target_id: '999999999999999999',
        reason: 'Does not exist',
      }),
    });
    expect(missingRes.status).toBe(404);

    // Valid user report on /v1/reports -> 201
    const createRes = await app.request('/v1/reports', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reporter.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        target_type: 'user',
        target_id: target.userId,
        reason: '  Abusive behavior  ',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      reporter_id: string;
      target_type: string;
      target_id: string;
      reason: string;
      status: string;
    };
    expect(created.id).toBeTruthy();
    expect(created.reporter_id).toBe(reporter.userId);
    expect(created.target_type).toBe('user');
    expect(created.target_id).toBe(target.userId);
    expect(created.reason).toBe('Abusive behavior');
    expect(created.status).toBe('open');

    // Duplicate open report -> 409 REPORT_ALREADY_OPEN
    const dupRes = await app.request('/v1/reports', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reporter.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        target_type: 'user',
        target_id: target.userId,
        reason: 'Duplicate report',
      }),
    });
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as { code: string };
    expect(dupBody.code).toBe('REPORT_ALREADY_OPEN');

    // Also works on root /reports for a guild target
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Reported Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string };

    const guildReportRes = await app.request('/reports', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reporter.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        target_type: 'guild',
        target_id: guild.id,
        guild_id: guild.id,
        reason: 'Policy violation',
      }),
    });
    expect(guildReportRes.status).toBe(201);

    const stored = db.sqlite.query('SELECT COUNT(*) AS count FROM reports').get() as { count: number };
    expect(stored.count).toBe(2);
  });

  test('returns 404 when optional guild_id or channel_id does not exist', async () => {
    const { app, db } = createHarness();
    try {
      const reporter = await registerUser(app, 'reporter2', 'reporter2@example.com');
      const target = await registerUser(app, 'target2', 'target2@example.com');

      const badGuildRes = await app.request('/v1/reports', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reporter.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          target_type: 'user',
          target_id: target.userId,
          guild_id: '999999999999999999',
          reason: 'Invalid guild_id',
        }),
      });
      expect(badGuildRes.status).toBe(404);

      const badChannelRes = await app.request('/v1/reports', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reporter.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          target_type: 'user',
          target_id: target.userId,
          channel_id: '999999999999999999',
          reason: 'Invalid channel_id',
        }),
      });
      expect(badChannelRes.status).toBe(404);
    } finally {
      db.close();
    }
  });
});
