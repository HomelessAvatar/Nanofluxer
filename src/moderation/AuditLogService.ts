// SPDX-License-Identifier: AGPL-3.0-or-later

import type { UserPartialResponse } from '../auth/AuthService';
import { APIErrorCodes, AuditLogActionType, PermissionBits } from '../core/Constants';
import { BadRequestError, MissingAccessError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import { assertPermission } from '../permissions/Permissions';
import type { EventBus } from '../runtime/EventBus';

export const MAX_AUDIT_LOG_REASON_LENGTH = 512;

export interface AuditLogChange {
  key: string;
  old_value?: unknown;
  new_value?: unknown;
}

export type AuditLogOptions = Record<string, string | number | boolean>;

export interface AuditLogRecordInput {
  guild_id: string;
  actor_id?: string | null;
  actor_type?: 'user' | 'system' | 'bot';
  action_type: AuditLogActionType | number;
  target_id?: string | null;
  target_type?: string | null;
  changes?: AuditLogChange[] | null;
  options?: AuditLogOptions | null;
  reason?: string | null;
  created_at?: string;
}

export interface AuditLogEntryResponse {
  id: string;
  action_type: number;
  user_id: string | null;
  target_id: string | null;
  reason?: string;
  options?: AuditLogOptions;
  changes?: AuditLogChange[];
}

export interface AuditLogQueryFilters {
  user_id?: string;
  action_type?: number;
  before?: string;
  after?: string;
  limit?: number;
}

export interface AuditLogListResponse {
  audit_log_entries: AuditLogEntryResponse[];
  users: UserPartialResponse[];
  webhooks: [];
}

export interface AuditLogServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
}

interface AuditLogRow {
  id: string;
  guild_id: string;
  actor_id: string | null;
  actor_type: string;
  action_type: number;
  target_id: string | null;
  target_type: string | null;
  changes_json: string | null;
  options_json: string | null;
  reason: string | null;
  created_at: string;
}

interface UserRow {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  avatar_hash: string | null;
  flags: number;
  is_bot: number;
}

const USER_TARGET_ACTIONS = new Set<number>([
  AuditLogActionType.MEMBER_KICK,
  AuditLogActionType.MEMBER_PRUNE,
  AuditLogActionType.MEMBER_BAN_ADD,
  AuditLogActionType.MEMBER_BAN_REMOVE,
  AuditLogActionType.MEMBER_UPDATE,
  AuditLogActionType.MEMBER_ROLE_UPDATE,
  AuditLogActionType.MEMBER_MOVE,
  AuditLogActionType.MEMBER_DISCONNECT,
  AuditLogActionType.BOT_ADD,
]);

const OVERWRITE_ACTIONS = new Set<number>([
  AuditLogActionType.CHANNEL_OVERWRITE_CREATE,
  AuditLogActionType.CHANNEL_OVERWRITE_UPDATE,
  AuditLogActionType.CHANNEL_OVERWRITE_DELETE,
]);

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function hasOnlyLatin1WithHighBytes(value: string): boolean {
  let high = false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code > 0xff) return false;
    if (code >= 0x80) high = true;
  }
  return high;
}

function decodeHeaderUtf8(value: string): string {
  if (!hasOnlyLatin1WithHighBytes(value)) return value;
  try {
    return utf8Decoder.decode(Buffer.from(value, 'latin1'));
  } catch {
    return value;
  }
}

function decodePercentEncoding(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parses and validates the `X-Audit-Log-Reason` HTTP header (URL-decoded, max 512 chars). */
export function parseAuditLogReasonHeader(rawHeader: string | undefined): string | null {
  if (!rawHeader) return null;
  const decoded = decodePercentEncoding(decodeHeaderUtf8(rawHeader)).trim();
  if (decoded.length > MAX_AUDIT_LOG_REASON_LENGTH) {
    throw ValidationError.fromPath(
      'X-Audit-Log-Reason',
      'invalid_audit_log_reason',
      `Audit log reason must be ${MAX_AUDIT_LOG_REASON_LENGTH} characters or fewer`,
    );
  }
  return decoded.length > 0 ? decoded : null;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

/** Computes `AuditLogChange[]` entries for fields that differ between `before` and `after`. */
export function computeAuditLogChanges(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  keys?: string[],
): AuditLogChange[] {
  const keySet = new Set<string>(keys ?? [...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changes: AuditLogChange[] = [];
  for (const key of keySet) {
    const oldVal = before?.[key];
    const newVal = after?.[key];
    if (valuesEqual(oldVal, newVal)) continue;
    const change: AuditLogChange = { key };
    if (oldVal !== undefined) change.old_value = oldVal;
    if (newVal !== undefined) change.new_value = newVal;
    changes.push(change);
  }
  return changes;
}

/** Manages persistent guild audit log recording, querying, and `AUDIT_LOG_ENTRY_CREATE` dispatch. */
export class AuditLogService {
  private readonly db: AppDatabase;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly bus?: EventBus;

  constructor(deps: AuditLogServiceDeps) {
    this.db = deps.db;
    this.snowflakes = deps.snowflakes;
    this.bus = deps.bus;
  }

  /** Records a new audit log entry in `audit_logs` and emits `AUDIT_LOG_ENTRY_CREATE`. */
  record(entry: AuditLogRecordInput): AuditLogEntryResponse {
    const id = this.snowflakes.generateString();
    const actorId = entry.actor_id ?? null;
    const actorType = entry.actor_type ?? 'user';
    const targetId = entry.target_id ?? null;
    const targetType = entry.target_type ?? null;
    const rawReason = typeof entry.reason === 'string' ? entry.reason.trim() : '';
    const cleanReason = rawReason.length > 0 ? rawReason.slice(0, MAX_AUDIT_LOG_REASON_LENGTH) : null;
    const changes = entry.changes && entry.changes.length > 0 ? entry.changes : null;
    const options = entry.options && Object.keys(entry.options).length > 0 ? entry.options : null;
    const createdAt = entry.created_at ?? new Date().toISOString();

    this.db.sqlite
      .query(
        `INSERT INTO audit_logs (
          id, guild_id, actor_id, actor_type, action_type,
          target_id, target_type, changes_json, options_json, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.guild_id,
        actorId,
        actorType,
        entry.action_type,
        targetId,
        targetType,
        changes ? JSON.stringify(changes) : null,
        options ? JSON.stringify(options) : null,
        cleanReason,
        createdAt,
      );

    const response: AuditLogEntryResponse = {
      id,
      action_type: entry.action_type,
      user_id: actorId,
      target_id: targetId,
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(options ? { options } : {}),
      ...(changes ? { changes } : {}),
    };

    this.bus?.emit('AUDIT_LOG_ENTRY_CREATE', {
      ...response,
      guild_id: entry.guild_id,
    });

    return response;
  }

  /** Queries audit log entries for `guildId` with optional `user_id`, `action_type`, cursor, and `limit` filters. */
  query(guildId: string, filters: AuditLogQueryFilters = {}): AuditLogListResponse {
    if (filters.before && filters.after) {
      throw new BadRequestError({
        code: APIErrorCodes.VALIDATION_ERROR,
        message: 'Cannot specify both before and after cursors',
      });
    }

    const limit = Math.max(1, Math.min(100, Math.trunc(filters.limit ?? 50)));
    const conditions: string[] = ['guild_id = ?'];
    const params: Array<string | number> = [guildId];

    if (filters.user_id) {
      conditions.push('actor_id = ?');
      params.push(filters.user_id);
    }
    if (filters.action_type !== undefined) {
      conditions.push('action_type = ?');
      params.push(filters.action_type);
    }
    if (filters.before) {
      conditions.push('(LENGTH(id) < LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id < ?))');
      params.push(filters.before, filters.before, filters.before);
    }
    if (filters.after) {
      conditions.push('(LENGTH(id) > LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id > ?))');
      params.push(filters.after, filters.after, filters.after);
    }

    const orderDir = filters.after ? 'ASC' : 'DESC';
    const sql = `SELECT * FROM audit_logs WHERE ${conditions.join(' AND ')} ORDER BY LENGTH(id) ${orderDir}, id ${orderDir} LIMIT ?`;
    params.push(limit);

    let rows = this.db.sqlite.query(sql).all(...params) as AuditLogRow[];
    if (filters.after) {
      rows = rows.reverse();
    }

    const userIds = new Set<string>();
    const entries: AuditLogEntryResponse[] = rows.map((row) => {
      const options = safeJsonParse<AuditLogOptions | null>(row.options_json, null);
      const changes = safeJsonParse<AuditLogChange[] | null>(row.changes_json, null);

      if (row.actor_id) userIds.add(row.actor_id);
      if (row.target_id && USER_TARGET_ACTIONS.has(row.action_type)) {
        userIds.add(row.target_id);
      }
      if (row.target_id && OVERWRITE_ACTIONS.has(row.action_type) && options?.type === 1) {
        userIds.add(row.target_id);
      }
      if (options?.inviter_id && typeof options.inviter_id === 'string') {
        userIds.add(options.inviter_id);
      }

      return {
        id: row.id,
        action_type: row.action_type,
        user_id: row.actor_id,
        target_id: row.target_id,
        ...(row.reason && row.reason.trim().length > 0 ? { reason: row.reason } : {}),
        ...(options && Object.keys(options).length > 0 ? { options } : {}),
        ...(changes && changes.length > 0 ? { changes } : {}),
      };
    });

    const users = this.loadPartialUsers([...userIds]);
    return {
      audit_log_entries: entries,
      users,
      webhooks: [],
    };
  }

  /** Lists guild audit logs after verifying guild membership and `VIEW_AUDIT_LOG` permission. */
  listGuildAuditLogs(userId: string, guildId: string, filters: AuditLogQueryFilters = {}): AuditLogListResponse {
    const guild = this.db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId) as { id: string } | null;
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
    }
    const member = this.db.sqlite
      .query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId);
    if (!member) {
      throw new MissingAccessError();
    }
    assertPermission(this.db, guildId, null, userId, PermissionBits.VIEW_AUDIT_LOG);
    return this.query(guildId, filters);
  }

  private loadPartialUsers(userIds: string[]): UserPartialResponse[] {
    if (userIds.length === 0) return [];
    const placeholders = userIds.map(() => '?').join(', ');
    const rows = this.db.sqlite
      .query(
        `SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot
         FROM users WHERE id IN (${placeholders})`,
      )
      .all(...userIds) as UserRow[];
    return rows.map((user) => ({
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      global_name: user.global_name,
      avatar: user.avatar_hash,
      avatar_color: null,
      ...(user.is_bot ? { bot: true } : {}),
      flags: user.flags,
    }));
  }
}
