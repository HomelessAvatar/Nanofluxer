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
    expect(statusJson.version).toBe('0.1.0');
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
  test('--version prints 0.1.0 and exits 0', async () => {
    const result = await runCli(['--version']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('0.1.0');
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
    expect(statusPayload.version).toBe('0.1.0');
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
  });
});
