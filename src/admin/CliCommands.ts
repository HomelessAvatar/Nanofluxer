// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { AuthService } from '../auth/AuthService';
import { OidcService } from '../auth/OidcService';
import { type AppConfig, type ConfigOverrides, loadConfig } from '../config/Config';
import { SnowflakeGenerator } from '../core/Snowflake';
import { type AppDatabase, openDatabase } from '../db/Database';
import { createEmailDriver, NoopEmailDriver } from '../email/EmailDriver';
import { GuildService } from '../guild/GuildService';
import { AssetService } from '../media/AssetService';
import { AttachmentService } from '../media/AttachmentService';
import { EphemeralStore } from '../runtime/EphemeralStore';
import { LocalStorageDriver } from '../storage/LocalStorageDriver';

export const NANOFLUXER_VERSION = '0.5.5';

export interface CliIo {
  cwd?: string;
  env?: Record<string, string | undefined>;
  startServer?: (config: AppConfig) => Promise<void>;
  startSupervisor?: (config: AppConfig, options: { runtimeDir?: string; enableLivekit?: boolean; enableCaddy?: boolean }) => Promise<void>;
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'version',
  'v',
  'help',
  'h',
  'json',
  'force',
  'admin',
  'cli-only',
  'web-admin',
  'no-livekit',
  'no-caddy',
]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags.set(key, true);
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            flags.set(key, next);
            i += 1;
          } else {
            flags.set(key, true);
          }
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2) {
      flags.set(arg.slice(1), true);
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function resolvePathFromCwd(targetPath: string, cwd: string): string {
  return resolve(cwd, targetPath);
}

function buildConfigOverrides(flags: Map<string, string | boolean>, cwd: string): ConfigOverrides {
  const configFlag = getStringFlag(flags, 'config');
  const overrides: ConfigOverrides = {};
  if (configFlag) {
    overrides.configPath = resolvePathFromCwd(configFlag, cwd);
  }
  const host = getStringFlag(flags, 'host');
  const portRaw = getStringFlag(flags, 'port');
  if (host || portRaw) {
    overrides.server = {};
    if (host) overrides.server.host = host;
    if (portRaw) overrides.server.port = Number(portRaw);
  }
  const dbFlag = getStringFlag(flags, 'db');
  if (dbFlag) {
    overrides.db = { path: resolvePathFromCwd(dbFlag, cwd) };
  }
  if (getBoolFlag(flags, 'cli-only')) {
    overrides.admin = { webEnabled: false, cliOnly: true };
  } else if (getBoolFlag(flags, 'web-admin')) {
    overrides.admin = { webEnabled: true, cliOnly: false };
  }
  return overrides;
}

function openConfigAndDb(
  flags: Map<string, string | boolean>,
  io: CliIo,
): { config: AppConfig; db: AppDatabase; cwd: string } {
  const cwd = io.cwd ?? process.cwd();
  const overrides = buildConfigOverrides(flags, cwd);
  const config = loadConfig(overrides, io.env ?? process.env);
  const dbPath = config.db.path === ':memory:' ? ':memory:' : resolvePathFromCwd(config.db.path, cwd);
  const db = openDatabase(dbPath, {
    busyTimeoutMs: config.db.busyTimeoutMs,
    appVersion: config.version,
  });
  return { config, db, cwd };
}

function renderDefaultToml(dbPath: string, webAdmin: boolean): string {
  const escapedDb = dbPath.replace(/\\/g, '/');
  return [
    `version = "${NANOFLUXER_VERSION}"`,
    '',
    '[server]',
    'host = "127.0.0.1"',
    'port = 18080',
    'publicUrl = "http://127.0.0.1:18080"',
    'trustProxy = true',
    '',
    '[db]',
    `path = "${escapedDb}"`,
    'busyTimeoutMs = 5000',
    '',
    '[registration]',
    'mode = "open"',
    'requireEmailVerification = false',
    '',
    '[admin]',
    `webEnabled = ${webAdmin ? 'true' : 'false'}`,
    `cliOnly = ${webAdmin ? 'false' : 'true'}`,
    '',
  ].join('\n');
}

function helpText(): string {
  return [
    `nanofluxer ${NANOFLUXER_VERSION}`,
    '',
    'Usage:',
    '  nanofluxer --version',
    '  nanofluxer serve [--config <path>] [--cli-only | --web-admin] [--host <host>] [--port <port>]',
    '  nanofluxer supervisor [--config <path>] [--cli-only | --web-admin] [--no-livekit] [--no-caddy]',
    '  nanofluxer ctl <subcommand> [options]',
    '',
    'ctl subcommands:',
    '  init            Initialize nanofluxer.toml and SQLite database',
    '  setup-token     Generate a one-time setup token',
    '  status          Show instance status and counts',
    '  backup <path>   Create a consistent SQLite backup (VACUUM INTO)',
    '  users           Manage users (list|create|promote|demote|disable|enable)',
    '  guilds          Manage guilds (list|delete)',
    '  oidc            Inspect/test OIDC configuration (status|test)',
    '  email           Inspect/test email driver (status|test --to <email>)',
    '',
  ].join('\n');
}

function findUser(db: AppDatabase, identifier: string): { id: string; username: string } | null {
  return db.sqlite
    .query('SELECT id, username FROM users WHERE id = ? OR username = ? OR email = ? LIMIT 1')
    .get(identifier, identifier, identifier) as { id: string; username: string } | null;
}

async function handleCtl(args: string[], flags: Map<string, string | boolean>, io: CliIo): Promise<CliResult> {
  const cwd = io.cwd ?? process.cwd();
  const sub = args[0];
  const jsonOut = getBoolFlag(flags, 'json');

  if (!sub || sub === 'help') {
    return { exitCode: 0, stdout: helpText(), stderr: '' };
  }

  if (sub === 'init') {
    const configPath = resolvePathFromCwd(getStringFlag(flags, 'config') ?? 'nanofluxer.toml', cwd);
    const dbPathRaw = getStringFlag(flags, 'db') ?? './data/nanofluxer.db';
    const dbPath = resolvePathFromCwd(dbPathRaw, cwd);
    const webAdmin = getBoolFlag(flags, 'web-admin');
    const force = getBoolFlag(flags, 'force');

    if (existsSync(configPath) && !force) {
      return { exitCode: 1, stdout: '', stderr: `Config file already exists: ${configPath} (use --force to overwrite)\n` };
    }

    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, renderDefaultToml(dbPath, webAdmin), 'utf8');

    const db = openDatabase(dbPath, { appVersion: NANOFLUXER_VERSION });
    db.close();

    return {
      exitCode: 0,
      stdout: jsonOut
        ? `${JSON.stringify({ configPath, dbPath, webEnabled: webAdmin })}\n`
        : `Initialized config at ${configPath} and database at ${dbPath}\n`,
      stderr: '',
    };
  }

  const { config, db } = openConfigAndDb(flags, io);
  try {
    if (sub === 'setup-token') {
      const token = `nf_setup_${randomBytes(24).toString('hex')}`;
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const createdAt = new Date().toISOString();
      db.writeTransaction(() => {
        db.sqlite
          .query(
            `INSERT INTO instance_config (key, value, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
          )
          .run('admin.setup_token_hash', tokenHash);
      });
      return {
        exitCode: 0,
        stdout: jsonOut
          ? `${JSON.stringify({ token, created_at: createdAt })}\n`
          : `Setup token: ${token}\n`,
        stderr: '',
      };
    }

    if (sub === 'status') {
      const users = (db.sqlite.query('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count;
      const guilds = (db.sqlite.query('SELECT COUNT(*) AS count FROM guilds').get() as { count: number }).count;
      const channels = (db.sqlite.query('SELECT COUNT(*) AS count FROM channels').get() as { count: number }).count;
      const messages = (db.sqlite.query('SELECT COUNT(*) AS count FROM messages').get() as { count: number }).count;
      const migrations = db.getAppliedMigrations();
      const payload = {
        version: config.version,
        db_path: config.db.path,
        admin_web_enabled: config.admin.webEnabled,
        registration_mode: config.registration.mode,
        oidc_enabled: config.oidc.enabled,
        email_driver: config.email.driver,
        voice_enabled: config.voice.enabled,
        migrations: migrations.map((m) => m.version),
        counts: { users, guilds, channels, messages },
      };
      return {
        exitCode: 0,
        stdout: jsonOut
          ? `${JSON.stringify(payload, null, 2)}\n`
          : `Nanofluxer v${payload.version} | users=${users} guilds=${guilds} channels=${channels} messages=${messages}\n`,
        stderr: '',
      };
    }

    if (sub === 'backup') {
      const targetArg = args[1];
      if (!targetArg) {
        return { exitCode: 1, stdout: '', stderr: 'Usage: nanofluxer ctl backup <output-path>\n' };
      }
      const destPath = resolvePathFromCwd(targetArg, cwd);
      mkdirSync(dirname(destPath), { recursive: true });
      if (existsSync(destPath)) {
        rmSync(destPath);
      }
      const escapedDest = destPath.replace(/'/g, "''");
      db.sqlite.exec(`VACUUM INTO '${escapedDest}';`);
      return {
        exitCode: 0,
        stdout: jsonOut ? `${JSON.stringify({ backup_path: destPath })}\n` : `Backup written to ${destPath}\n`,
        stderr: '',
      };
    }

    if (sub === 'users') {
      const action = args[1] ?? 'list';
      if (action === 'list') {
        const rows = db.sqlite
          .query('SELECT id, username, discriminator, email, is_instance_admin, disabled FROM users ORDER BY created_at DESC')
          .all() as Array<{
          id: string;
          username: string;
          discriminator: string;
          email: string | null;
          is_instance_admin: number;
          disabled: number;
        }>;
        if (jsonOut) {
          return { exitCode: 0, stdout: `${JSON.stringify({ users: rows }, null, 2)}\n`, stderr: '' };
        }
        const lines = rows.map(
          (r) =>
            `${r.id}  ${r.username}#${r.discriminator}  ${r.email ?? '-'}  admin=${Boolean(r.is_instance_admin)}  disabled=${Boolean(r.disabled)}`,
        );
        return { exitCode: 0, stdout: `${lines.join('\n')}${lines.length ? '\n' : ''}`, stderr: '' };
      }

      if (action === 'create') {
        const username = getStringFlag(flags, 'username');
        const email = getStringFlag(flags, 'email');
        const password = getStringFlag(flags, 'password');
        const isAdmin = getBoolFlag(flags, 'admin');
        if (!username || !email || !password) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'Usage: nanofluxer ctl users create --username <name> --email <email> --password <pass> [--admin]\n',
          };
        }

        const store = new EphemeralStore({ cleanupIntervalMs: 0 });
        try {
          const authConfig: AppConfig = {
            ...config,
            registration: {
              ...config.registration,
              mode: 'open',
              requireEmailVerification: false,
            },
          };
          const authService = new AuthService({
            db,
            config: authConfig,
            snowflakes: new SnowflakeGenerator({ workerId: 1 }),
            store,
            email: new NoopEmailDriver(),
          });
          const created = await authService.register({
            username,
            email,
            password,
            date_of_birth: '1990-01-01',
          });
          if (isAdmin) {
            db.sqlite.query('UPDATE users SET is_instance_admin = 1, email_verified = 1 WHERE id = ?').run(created.user_id);
          } else {
            db.sqlite.query('UPDATE users SET email_verified = 1 WHERE id = ?').run(created.user_id);
          }
          return {
            exitCode: 0,
            stdout: jsonOut
              ? `${JSON.stringify({ user_id: created.user_id, username, email, is_instance_admin: isAdmin })}\n`
              : `Created user ${username} (${created.user_id}) admin=${isAdmin}\n`,
            stderr: '',
          };
        } finally {
          store.dispose();
        }
      }

      if (action === 'promote' || action === 'demote' || action === 'disable' || action === 'enable') {
        const target = args[2];
        if (!target) {
          return { exitCode: 1, stdout: '', stderr: `Usage: nanofluxer ctl users ${action} <userId|username|email>\n` };
        }
        const user = findUser(db, target);
        if (!user) {
          return { exitCode: 1, stdout: '', stderr: `User not found: ${target}\n` };
        }
        if (action === 'promote' || action === 'demote') {
          const val = action === 'promote' ? 1 : 0;
          db.sqlite.query("UPDATE users SET is_instance_admin = ?, updated_at = datetime('now') WHERE id = ?").run(val, user.id);
        } else {
          const val = action === 'disable' ? 1 : 0;
          db.writeTransaction(() => {
            db.sqlite.query("UPDATE users SET disabled = ?, self_disabled = 0, updated_at = datetime('now') WHERE id = ?").run(val, user.id);
            if (val === 1) {
              db.sqlite
                .query("UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL")
                .run(user.id);
            }
          });
        }
        return { exitCode: 0, stdout: `Updated user ${user.username} (${user.id}): ${action}\n`, stderr: '' };
      }

      return { exitCode: 1, stdout: '', stderr: `Unknown users subcommand: ${action}\n` };
    }

    if (sub === 'guilds') {
      const action = args[1] ?? 'list';
      if (action === 'list') {
        const rows = db.sqlite
          .query('SELECT id, name, owner_id, created_at FROM guilds ORDER BY created_at DESC')
          .all() as Array<{ id: string; name: string; owner_id: string; created_at: string }>;
        if (jsonOut) {
          return { exitCode: 0, stdout: `${JSON.stringify({ guilds: rows }, null, 2)}\n`, stderr: '' };
        }
        const lines = rows.map((g) => `${g.id}  ${g.name}  owner=${g.owner_id}`);
        return { exitCode: 0, stdout: `${lines.join('\n')}${lines.length ? '\n' : ''}`, stderr: '' };
      }
      if (action === 'delete') {
        const guildId = args[2];
        if (!guildId) {
          return { exitCode: 1, stdout: '', stderr: 'Usage: nanofluxer ctl guilds delete <guildId>\n' };
        }
        const storage = new LocalStorageDriver(config.media.dataDir);
        const snowflakes = new SnowflakeGenerator({ workerId: 1 });
        const attachmentService = new AttachmentService({ db, config, snowflakes, storage });
        const guildService = new GuildService({
          db,
          snowflakes,
          attachmentService,
          assetService: new AssetService(db, storage),
        });
        const deleted = await guildService.deleteGuildAsAdmin(guildId);
        if (!deleted) {
          return { exitCode: 1, stdout: '', stderr: `Guild not found: ${guildId}\n` };
        }
        return { exitCode: 0, stdout: `Deleted guild ${guildId}\n`, stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: `Unknown guilds subcommand: ${action}\n` };
    }

    if (sub === 'oidc') {
      const action = args[1] ?? 'status';
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      try {
        const oidc = new OidcService({
          db,
          config,
          snowflakes: new SnowflakeGenerator({ workerId: 1 }),
          store,
        });
        if (action === 'status') {
          return { exitCode: 0, stdout: `${JSON.stringify(oidc.getPublicStatus(), null, 2)}\n`, stderr: '' };
        }
        if (action === 'test') {
          if (!config.oidc.enabled || !config.oidc.issuerUrl) {
            return { exitCode: 1, stdout: '', stderr: 'OIDC is not enabled or issuerUrl is empty\n' };
          }
          const metadata = await oidc.discover(config.oidc.issuerUrl);
          return { exitCode: 0, stdout: `${JSON.stringify(metadata, null, 2)}\n`, stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: `Unknown oidc subcommand: ${action}\n` };
      } finally {
        store.dispose();
      }
    }

    if (sub === 'email') {
      const action = args[1] ?? 'status';
      if (action === 'status') {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ driver: config.email.driver, from: config.email.from }, null, 2)}\n`,
          stderr: '',
        };
      }
      if (action === 'test') {
        const to = getStringFlag(flags, 'to');
        if (!to) {
          return { exitCode: 1, stdout: '', stderr: 'Usage: nanofluxer ctl email test --to <email>\n' };
        }
        const driver = createEmailDriver(config);
        await driver.send({
          to,
          subject: 'Nanofluxer test email',
          text: `Nanofluxer v${config.version} email test succeeded.`,
        });
        return { exitCode: 0, stdout: `Sent test email to ${to} via ${driver.kind}\n`, stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: `Unknown email subcommand: ${action}\n` };
    }

    return { exitCode: 1, stdout: '', stderr: `Unknown ctl subcommand: ${sub}\n` };
  } finally {
    db.close();
  }
}

/** Executes the Nanofluxer CLI (`--version`, `serve`, `supervisor`, `ctl ...`). */
export async function runCli(argv: string[], io: CliIo = {}): Promise<CliResult> {
  const { positionals, flags } = parseArgs(argv);
  const cwd = io.cwd ?? process.cwd();

  if (getBoolFlag(flags, 'version') || getBoolFlag(flags, 'v')) {
    return { exitCode: 0, stdout: `${NANOFLUXER_VERSION}\n`, stderr: '' };
  }

  if (getBoolFlag(flags, 'help') || getBoolFlag(flags, 'h') || positionals.length === 0) {
    return { exitCode: 0, stdout: helpText(), stderr: '' };
  }

  const command = positionals[0]!;

  if (command === 'ctl') {
    try {
      return await handleCtl(positionals.slice(1), flags, io);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, stdout: '', stderr: `${message}\n` };
    }
  }

  if (command === 'serve') {
    const config = loadConfig(buildConfigOverrides(flags, cwd), io.env ?? process.env);
    if (!io.startServer) {
      return { exitCode: 1, stdout: '', stderr: 'Server runner not configured\n' };
    }
    await io.startServer(config);
    return { exitCode: 0, stdout: '', stderr: '' };
  }

  if (command === 'supervisor') {
    const config = loadConfig(buildConfigOverrides(flags, cwd), io.env ?? process.env);
    if (!io.startSupervisor) {
      return { exitCode: 1, stdout: '', stderr: 'Supervisor runner not configured\n' };
    }
    await io.startSupervisor(config, {
      runtimeDir: getStringFlag(flags, 'runtime-dir'),
      enableLivekit: !getBoolFlag(flags, 'no-livekit'),
      enableCaddy: !getBoolFlag(flags, 'no-caddy'),
    });
    return { exitCode: 0, stdout: '', stderr: '' };
  }

  return { exitCode: 1, stdout: '', stderr: `Unknown command: ${command}\n\n${helpText()}` };
}
