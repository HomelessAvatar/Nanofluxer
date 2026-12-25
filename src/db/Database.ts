// SPDX-License-Identifier: AGPL-3.0-or-later

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import initSql from './migrations/0001_init.sql' with { type: 'text' };
import adminReportsSql from './migrations/0002_admin_reports.sql' with { type: 'text' };
import userSettingsSql from './migrations/0003_user_settings.sql' with { type: 'text' };
import userGuildSettingsAndNotesSql from './migrations/0004_user_guild_settings_and_notes.sql' with { type: 'text' };
import socialAndExtensionsSql from './migrations/0005_social_and_extensions.sql' with { type: 'text' };
import upstreamParitySql from './migrations/0006_upstream_parity.sql' with { type: 'text' };
import accountAndWebhookStateSql from './migrations/0007_account_and_webhook_state.sql' with { type: 'text' };
import imagesAndExpressionsSql from './migrations/0008_images_and_expressions.sql' with { type: 'text' };
import mentionsAndWebhookPostsSql from './migrations/0009_mentions_and_webhook_posts.sql' with { type: 'text' };

export interface MigrationDefinition {
  version: string;
  name: string;
  sql: string;
}

export interface AppliedMigration {
  version: string;
  name: string;
  app_version: string;
  applied_at: string;
}

export interface OpenDatabaseOptions {
  busyTimeoutMs?: number;
  appVersion?: string;
}

export type TransactionMode = 'immediate' | 'deferred';

export interface AppDatabase {
  readonly sqlite: Database;
  readonly path: string;
  getAppliedMigrations(): AppliedMigration[];
  transaction<T>(fn: () => T, mode?: TransactionMode): T;
  writeTransaction<T>(fn: () => T): T;
  close(): void;
}

const DEFAULT_MIGRATIONS: ReadonlyArray<MigrationDefinition> = [
  {
    version: '0001',
    name: '0001_init.sql',
    sql: initSql,
  },
  {
    version: '0002',
    name: '0002_admin_reports.sql',
    sql: adminReportsSql,
  },
  {
    version: '0003',
    name: '0003_user_settings.sql',
    sql: userSettingsSql,
  },
  {
    version: '0004',
    name: '0004_user_guild_settings_and_notes.sql',
    sql: userGuildSettingsAndNotesSql,
  },
  {
    version: '0005',
    name: '0005_social_and_extensions.sql',
    sql: socialAndExtensionsSql,
  },
  {
    version: '0006',
    name: '0006_upstream_parity.sql',
    sql: upstreamParitySql,
  },
  {
    version: '0007',
    name: '0007_account_and_webhook_state.sql',
    sql: accountAndWebhookStateSql,
  },
  {
    version: '0008',
    name: '0008_images_and_expressions.sql',
    sql: imagesAndExpressionsSql,
  },
  {
    version: '0009',
    name: '0009_mentions_and_webhook_posts.sql',
    sql: mentionsAndWebhookPostsSql,
  },
];

function ensureParentDirectory(dbPath: string): void {
  if (dbPath === ':memory:' || dbPath.startsWith('file:')) {
    return;
  }
  const parent = dirname(dbPath);
  if (parent && parent !== '.') {
    mkdirSync(parent, { recursive: true });
  }
}

function applyMigrations(
  sqlite: Database,
  migrations: ReadonlyArray<MigrationDefinition>,
  appVersion: string,
): void {
  const run = sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        app_version TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const appliedRows = sqlite
      .query('SELECT version FROM _migrations')
      .all() as Array<{ version: string }>;
    const applied = new Set(appliedRows.map((row) => row.version));

    const insertMigration = sqlite.query(
      'INSERT INTO _migrations (version, name, app_version) VALUES (?, ?, ?)',
    );

    for (const migration of migrations) {
      if (applied.has(migration.version)) {
        continue;
      }
      sqlite.exec(migration.sql);
      insertMigration.run(migration.version, migration.name, appVersion);
    }
  });

  run.immediate();
}

/** Opens a SQLite database with WAL, FTS5, foreign keys, and forward-only migrations. */
export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): AppDatabase {
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  const appVersion = options.appVersion ?? '0.2.0';

  ensureParentDirectory(dbPath);

  const sqlite = new Database(dbPath, { create: true });

  try {
    sqlite.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
    sqlite.exec('PRAGMA journal_mode = WAL;');
    sqlite.exec('PRAGMA synchronous = NORMAL;');
    sqlite.exec('PRAGMA foreign_keys = ON;');

    applyMigrations(sqlite, DEFAULT_MIGRATIONS, appVersion);
  } catch (err) {
    sqlite.close();
    throw err;
  }

  return {
    sqlite,
    path: dbPath,
    getAppliedMigrations(): AppliedMigration[] {
      return sqlite
        .query('SELECT version, name, app_version, applied_at FROM _migrations ORDER BY version ASC')
        .all() as AppliedMigration[];
    },
    transaction<T>(fn: () => T, mode: TransactionMode = 'immediate'): T {
      const tx = sqlite.transaction(fn);
      return mode === 'deferred' ? tx() : tx.immediate();
    },
    writeTransaction<T>(fn: () => T): T {
      return sqlite.transaction(fn).immediate();
    },
    close(): void {
      sqlite.close();
    },
  };
}
