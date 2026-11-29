// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/Database';

describe('Database WAL & FTS5', () => {
  test('enables WAL, foreign_keys, applies 0001_init, and creates all expected tables', () => {
    const db = openDatabase(':memory:');
    try {
      expect(db.sqlite.query('PRAGMA foreign_keys;').get()).toEqual({ foreign_keys: 1 });
      const rows = db.sqlite
        .query("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name: string }>;
      const names = new Set(rows.map((r) => r.name));

      const expectedTables = [
        '_migrations',
        'users',
        'sessions',
        'user_oidc_links',
        'email_tokens',
        'invites',
        'guilds',
        'roles',
        'guild_members',
        'guild_bans',
        'member_roles',
        'channels',
        'channel_overwrites',
        'dm_recipients',
        'thread_members',
        'messages',
        'attachments',
        'reactions',
        'read_states',
        'audit_logs',
        'push_subscriptions',
        'instance_config',
        'webhooks',
        'bot_applications',
        'messages_fts',
      ];

      for (const table of expectedTables) {
        expect(names.has(table)).toBe(true);
      }

      const channelColumns = db.sqlite
        .query('PRAGMA table_info(channels);')
        .all() as Array<{ name: string }>;
      const colNames = new Set(channelColumns.map((c) => c.name));
      expect(colNames.has('parent_id')).toBe(true);
      expect(colNames.has('thread_metadata_json')).toBe(true);
      expect(colNames.has('available_tags_json')).toBe(true);
      expect(colNames.has('applied_tags_json')).toBe(true);
      expect(colNames.has('rate_limit_per_user')).toBe(true);

      const auditColumns = db.sqlite
        .query('PRAGMA table_info(audit_logs);')
        .all() as Array<{ name: string }>;
      expect(auditColumns.some((c) => c.name === 'actor_type')).toBe(true);

      const migrations = db.getAppliedMigrations();
      expect(migrations.length).toBe(1);
      expect(migrations[0]?.version).toBe('0001');
    } finally {
      db.close();
    }
  });

  test('enables WAL mode on disk, enforces foreign keys, and handles 50 concurrent writes without SQLITE_BUSY', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nanofluxer-db-wal-'));
    const dbPath = join(dir, 'nested', 'nanofluxer.db');

    try {
      const db = openDatabase(dbPath);
      expect(db.sqlite.query('PRAGMA journal_mode;').get()).toEqual({ journal_mode: 'wal' });
      expect(db.sqlite.query('PRAGMA busy_timeout;').get()).toEqual({ timeout: 5000 });
      expect(db.sqlite.query('PRAGMA foreign_keys;').get()).toEqual({ foreign_keys: 1 });

      // Foreign key check: inserting a session for a missing user must fail.
      expect(() =>
        db.sqlite
          .query('INSERT INTO sessions (id, user_id, token_hash) VALUES (?, ?, ?)')
          .run('sess-bad', 'nonexistent-user', 'hash-bad'),
      ).toThrow();

      // Seed user, guild, and channel for concurrent message writes.
      db.sqlite
        .query('INSERT INTO users (id, username, email) VALUES (?, ?, ?)')
        .run('u1', 'alice', 'alice@example.com');
      db.sqlite
        .query('INSERT INTO guilds (id, name, owner_id) VALUES (?, ?, ?)')
        .run('g1', 'Test Guild', 'u1');
      db.sqlite
        .query('INSERT INTO channels (id, type, guild_id, name) VALUES (?, ?, ?, ?)')
        .run('c1', 0, 'g1', 'general');

      // Open a second handle to the same WAL DB to stress cross-connection + concurrent writes.
      const db2 = openDatabase(dbPath);
      try {
        const insertMessage = db.sqlite.query(
          'INSERT INTO messages (id, channel_id, guild_id, author_id, content) VALUES (?, ?, ?, ?, ?)',
        );
        const insertMessage2 = db2.sqlite.query(
          'INSERT INTO messages (id, channel_id, guild_id, author_id, content) VALUES (?, ?, ?, ?, ?)',
        );

        const writes = Array.from({ length: 50 }, (_, idx) =>
          Promise.resolve().then(() => {
            const id = `msg-${idx.toString().padStart(3, '0')}`;
            const stmt = idx % 2 === 0 ? insertMessage : insertMessage2;
            stmt.run(id, 'c1', 'g1', 'u1', `concurrent payload ${idx}`);
          }),
        );

        await Promise.all(writes);

        const countRow = db.sqlite
          .query('SELECT COUNT(*) as total FROM messages WHERE channel_id = ?')
          .get('c1') as { total: number };
        expect(countRow.total).toBe(50);

        const ftsMatches = db.sqlite
          .query('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
          .all('concurrent') as Array<{ message_id: string }>;
        expect(ftsMatches.length).toBe(50);
      } finally {
        db2.close();
      }

      db.close();

      // Re-opening is idempotent and does not fail or re-apply 0001.
      const reopened = openDatabase(dbPath);
      expect(reopened.getAppliedMigrations().length).toBe(1);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('synchronizes messages_fts across insert, update, and delete', () => {
    const db = openDatabase(':memory:');
    try {
      db.sqlite
        .query('INSERT INTO users (id, username) VALUES (?, ?)')
        .run('u1', 'bob');
      db.sqlite
        .query('INSERT INTO channels (id, type) VALUES (?, ?)')
        .run('dm1', 1);
      db.sqlite
        .query('INSERT INTO messages (id, channel_id, guild_id, author_id, content) VALUES (?, ?, ?, ?, ?)')
        .run('m1', 'dm1', null, 'u1', 'hello nanofluxer world');

      const hit1 = db.sqlite
        .query('SELECT message_id, channel_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('nanofluxer') as Array<{ message_id: string; channel_id: string }>;
      expect(hit1).toEqual([{ message_id: 'm1', channel_id: 'dm1' }]);

      db.sqlite
        .query('UPDATE messages SET content = ? WHERE id = ?')
        .run('updated searchable phrase', 'm1');

      const oldHit = db.sqlite
        .query('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('nanofluxer');
      expect(oldHit.length).toBe(0);

      const newHit = db.sqlite
        .query('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('searchable') as Array<{ message_id: string }>;
      expect(newHit).toEqual([{ message_id: 'm1' }]);

      db.sqlite.query('DELETE FROM messages WHERE id = ?').run('m1');
      const afterDelete = db.sqlite
        .query('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('searchable');
      expect(afterDelete.length).toBe(0);
    } finally {
      db.close();
    }
  });
});
