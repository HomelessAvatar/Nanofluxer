// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import { SignJWT } from 'jose';
import { z } from 'zod';
import type { AppEnv } from '../auth/AuthMiddleware';
import {
  APIErrorCodes,
  ChannelTypes,
  HttpStatus,
  THREAD_CHANNEL_TYPES,
} from '../core/Constants';
import { BadRequestError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import {
  loadPartialUsersMap,
  type MessageRow,
  serializeMessageRows,
} from '../message/MessageService';
import { sanitizeFts5Query } from '../search/SearchService';
import type { AdminControllerDeps } from './AdminController';
import { parseJsonBody } from './AdminController';

const MessageSearchQuerySchema = z.object({
  q: z.string().optional(),
  channel_id: z.string().regex(/^\d+$/).optional(),
  author_id: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const BanListQuerySchema = z.object({
  guild_id: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const ReportListQuerySchema = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const ReportPatchSchema = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']),
  resolution_note: z.string().trim().max(2000).nullable().optional(),
});

const SystemDmSchema = z
  .object({
    user_id: z.string().regex(/^\d+$/).optional(),
    all: z.boolean().optional(),
    content: z.string().trim().min(1).max(2000),
  })
  .refine((d) => Boolean(d.user_id) || d.all === true, {
    message: 'Either user_id or all: true is required',
  });

function loadNameMap(
  db: AdminControllerDeps['db'],
  table: 'users' | 'channels' | 'guilds',
  nameCol: 'username' | 'name',
  ids: string[],
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = db.sqlite
    .query(`SELECT id, ${nameCol} AS label FROM ${table} WHERE id IN (${placeholders})`)
    .all(...unique) as Array<{ id: string; label: string | null }>;
  for (const row of rows) {
    map.set(row.id, row.label);
  }
  return map;
}

interface RawAdminReportRow {
  id: string;
  reporter_id: string;
  reporter_username: string | null;
  target_type: string;
  target_id: string;
  guild_id: string | null;
  channel_id: string | null;
  reason: string;
  status: string;
  resolved_by: string | null;
  resolved_by_username: string | null;
  resolution_note: string | null;
  created_at: string;
  resolved_at: string | null;
  submission_revision_hash?: string | null;
  submission_steps_json?: string | null;
}

function mapAdminReportRow(row: RawAdminReportRow) {
  const { submission_revision_hash, submission_steps_json, ...base } = row;
  let steps: unknown[] = [];
  if (submission_steps_json) {
    try {
      const parsed = JSON.parse(submission_steps_json) as unknown;
      if (Array.isArray(parsed)) steps = parsed;
    } catch {
      steps = [];
    }
  }
  return {
    ...base,
    submission: submission_revision_hash
      ? {
          revision_hash: submission_revision_hash,
          steps,
        }
      : null,
  };
}

const REPORT_SELECT_FIELDS = `
  r.id, r.reporter_id, u.username AS reporter_username,
  r.target_type, r.target_id, r.guild_id, r.channel_id,
  r.reason, r.status, r.resolved_by, ru.username AS resolved_by_username,
  r.resolution_note, r.created_at, r.resolved_at
`;

async function tryRemoveLiveKitParticipant(
  deps: AdminControllerDeps,
  room: string,
  identity: string,
): Promise<void> {
  const { voice } = deps.config;
  if (!voice.enabled || !voice.livekitInternalUrl || !voice.livekitApiKey || !voice.livekitApiSecret) {
    return;
  }
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      video: {
        roomAdmin: true,
        room,
      },
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(voice.livekitApiKey)
      .setIssuedAt(nowSec)
      .setNotBefore(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(new TextEncoder().encode(voice.livekitApiSecret));

    const baseUrl = voice.livekitInternalUrl.replace(/\/+$/, '');
    await fetch(`${baseUrl}/twirp/livekit.RoomService/RemoveParticipant`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ room, identity }),
      signal: AbortSignal.timeout(500),
    });
  } catch {
    // Best-effort: LiveKit HTTP API may be offline in tests or local setups.
  }
}

/** Registers Admin Panel v2 moderation, voice, message, ban, report, and system-DM routes. */
export function registerAdminModerationRoutes(
  app: Hono<AppEnv>,
  deps: AdminControllerDeps,
  snowflakes: SnowflakeGenerator,
): void {
  const { db } = deps;

  // ======================== LIVE VOICE ========================

  app.get('/admin/api/voice', (ctx) => {
    const states = deps.store?.getAllVoiceStates() ?? [];

    let stageInstances: Array<{
      id: string;
      guild_id: string;
      guild_name: string | null;
      channel_id: string;
      channel_name: string | null;
      topic: string;
      privacy_level: number;
      discoverable_disabled: boolean;
      created_at: string;
    }> = [];
    try {
      const stageRows = db.sqlite
        .query(
          `SELECT s.id, s.guild_id, g.name AS guild_name, s.channel_id, c.name AS channel_name,
                  s.topic, s.privacy_level, s.discoverable_disabled, s.created_at
           FROM stage_instances s
           LEFT JOIN guilds g ON g.id = s.guild_id
           LEFT JOIN channels c ON c.id = s.channel_id
           ORDER BY s.created_at DESC`,
        )
        .all() as Array<{
        id: string;
        guild_id: string;
        guild_name: string | null;
        channel_id: string;
        channel_name: string | null;
        topic: string;
        privacy_level: number;
        discoverable_disabled: number;
        created_at: string;
      }>;
      stageInstances = stageRows.map((row) => ({
        ...row,
        discoverable_disabled: Boolean(row.discoverable_disabled),
      }));
    } catch {
      // stage_instances table may not exist in standalone minimal DB harnesses.
    }

    if (states.length === 0) {
      return ctx.json({ voice_states: [], stage_instances: stageInstances });
    }

    const usersMap = loadNameMap(
      db,
      'users',
      'username',
      states.map((s) => s.userId),
    );
    const channelsMap = loadNameMap(
      db,
      'channels',
      'name',
      states.map((s) => s.channelId),
    );
    const guildsMap = loadNameMap(
      db,
      'guilds',
      'name',
      states.map((s) => s.guildId).filter((id): id is string => Boolean(id)),
    );

    const voiceStates = states.map((s) => ({
      user_id: s.userId,
      username: usersMap.get(s.userId) ?? null,
      guild_id: s.guildId,
      guild_name: s.guildId ? (guildsMap.get(s.guildId) ?? null) : null,
      channel_id: s.channelId,
      channel_name: channelsMap.get(s.channelId) ?? null,
      dm_call: s.guildId === null,
      session_id: s.sessionId,
      deaf: s.deaf,
      mute: s.mute,
      self_deaf: s.selfDeaf,
      self_mute: s.selfMute,
      self_stream: s.selfStream,
      self_video: s.selfVideo,
      suppress: s.suppress,
      updated_at: new Date(s.updatedAt).toISOString(),
    }));

    return ctx.json({ voice_states: voiceStates, stage_instances: stageInstances });
  });

  app.patch('/admin/api/voice/users/:user_id', async (ctx) => {
    const userId = ctx.req.param('user_id');
    const current = deps.store?.getUserVoiceState(userId);
    if (!current || !deps.store) {
      throw new NotFoundError({
        code: APIErrorCodes.NOT_FOUND,
        message: 'User is not connected to voice',
      });
    }
    const body = await parseJsonBody(
      ctx,
      z.object({
        mute: z.boolean().optional(),
        deaf: z.boolean().optional(),
      }),
    );
    const nextMute = body.mute !== undefined ? body.mute : current.mute;
    const nextDeaf = body.deaf !== undefined ? body.deaf : current.deaf;
    const updated = deps.store.setVoiceState({
      ...current,
      mute: nextMute,
      deaf: nextDeaf,
    });
    if (!updated) {
      throw new NotFoundError({
        code: APIErrorCodes.NOT_FOUND,
        message: 'User is not connected to voice',
      });
    }
    if (updated.guildId) {
      deps.db.sqlite
        .query('UPDATE guild_members SET mute = ?, deaf = ? WHERE guild_id = ? AND user_id = ?')
        .run(nextMute ? 1 : 0, nextDeaf ? 1 : 0, updated.guildId, userId);
    }
    deps.bus?.emit('VOICE_STATE_UPDATE', {
      user_id: userId,
      guild_id: updated.guildId,
      channel_id: updated.channelId,
      session_id: updated.sessionId,
      deaf: updated.deaf,
      mute: updated.mute,
      self_deaf: updated.selfDeaf,
      self_mute: updated.selfMute,
      self_stream: updated.selfStream,
      self_video: updated.selfVideo,
      suppress: updated.suppress,
      ...(updated.guildId === null ? { _dmChannelId: updated.channelId } : {}),
    });
    return ctx.json({ user_id: userId, mute: updated.mute, deaf: updated.deaf });
  });

  app.delete('/admin/api/voice/users/:user_id', async (ctx) => {
    const userId = ctx.req.param('user_id');

    const participantIdentity = deps.liveKitService?.getParticipantIdentity(userId) ?? `user_${userId}`;
    let removed = deps.liveKitService ? deps.liveKitService.cleanupUserVoiceState(userId) : null;
    if (!deps.liveKitService && deps.store) {
      removed = deps.store.clearUserVoiceState(userId);
      if (removed) {
        deps.bus?.emit('VOICE_STATE_UPDATE', {
          user_id: userId,
          guild_id: removed.guildId,
          channel_id: null,
          session_id: removed.sessionId,
          deaf: removed.deaf,
          mute: removed.mute,
          self_deaf: false,
          self_mute: false,
          self_stream: false,
          self_video: false,
          suppress: false,
          ...(removed.guildId === null ? { _dmChannelId: removed.channelId } : {}),
        });
      }
    }

    if (!removed) {
      throw new NotFoundError({
        code: APIErrorCodes.NOT_FOUND,
        message: 'User is not connected to voice',
      });
    }

    if (deps.liveKitService) {
      const room = deps.liveKitService.getRoomName(removed.guildId, removed.channelId);
      await tryRemoveLiveKitParticipant(deps, room, participantIdentity);
    }

    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  app.delete('/admin/api/voice/stages/:channel_id', (ctx) => {
    const channelId = ctx.req.param('channel_id');
    type StageLookupRow = { id: string; guild_id: string; channel_id: string };
    let stage: StageLookupRow | null = null;
    try {
      stage = db.sqlite
        .query('SELECT id, guild_id, channel_id FROM stage_instances WHERE channel_id = ?')
        .get(channelId) as StageLookupRow | null;
    } catch {
      stage = null;
    }
    if (!stage) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Stage instance not found' });
    }
    db.sqlite.query('DELETE FROM stage_instances WHERE channel_id = ?').run(channelId);
    deps.bus?.emit('STAGE_INSTANCE_DELETE', {
      id: stage.id,
      guild_id: stage.guild_id,
      channel_id: stage.channel_id,
    });
    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  // ======================== MESSAGES ========================

  app.get('/admin/api/messages', (ctx) => {
    const parsed = MessageSearchQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const { q, channel_id, author_id, limit, offset } = parsed.data;
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    let ftsJoin = '';
    if (q && q.trim().length > 0) {
      const sanitized = sanitizeFts5Query(q);
      if (!sanitized) {
        return ctx.json({ messages: [] });
      }
      ftsJoin = 'JOIN messages_fts fts ON fts.message_id = m.id';
      conditions.push('messages_fts MATCH ?');
      params.push(sanitized);
    }

    if (channel_id) {
      conditions.push('m.channel_id = ?');
      params.push(channel_id);
    }
    if (author_id) {
      conditions.push('m.author_id = ?');
      params.push(author_id);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit, offset);

    const rows = db.sqlite
      .query(
        `SELECT m.id, m.channel_id, m.guild_id, m.author_id, m.type, m.content,
                m.pinned, m.created_at, m.edited_timestamp,
                u.username AS author_username,
                c.name AS channel_name,
                g.name AS guild_name
         FROM messages m
         ${ftsJoin}
         LEFT JOIN users u ON u.id = m.author_id
         LEFT JOIN channels c ON c.id = m.channel_id
         LEFT JOIN guilds g ON g.id = m.guild_id
         ${whereClause}
         ORDER BY LENGTH(m.id) DESC, m.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);

    return ctx.json({ messages: rows });
  });

  app.delete('/admin/api/messages/:id', async (ctx) => {
    const messageId = ctx.req.param('id');
    const msg = db.sqlite
      .query('SELECT id, channel_id, guild_id FROM messages WHERE id = ?')
      .get(messageId) as { id: string; channel_id: string; guild_id: string | null } | null;
    if (!msg) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Unknown Message' });
    }

    const storageKeys = (
      db.sqlite
        .query('SELECT storage_key FROM attachments WHERE message_id = ?')
        .all(messageId) as Array<{ storage_key: string }>
    ).map((r) => r.storage_key);

    const channel = db.sqlite
      .query('SELECT id, type, last_message_id FROM channels WHERE id = ?')
      .get(msg.channel_id) as { id: string; type: number; last_message_id: string | null } | null;

    db.writeTransaction(() => {
      db.sqlite.query('DELETE FROM messages WHERE id = ?').run(messageId);

      if (channel && channel.last_message_id === messageId) {
        const latest = db.sqlite
          .query('SELECT id FROM messages WHERE channel_id = ? ORDER BY LENGTH(id) DESC, id DESC LIMIT 1')
          .get(msg.channel_id) as { id: string } | null;
        db.sqlite
          .query('UPDATE channels SET last_message_id = ? WHERE id = ?')
          .run(latest?.id ?? null, msg.channel_id);
      }

      if (channel && THREAD_CHANNEL_TYPES.has(channel.type)) {
        db.sqlite
          .query('UPDATE channels SET message_count = MAX(0, message_count - 1) WHERE id = ?')
          .run(msg.channel_id);
      }
    });

    if (storageKeys.length > 0 && deps.attachmentService) {
      await deps.attachmentService.deleteAttachmentFiles(storageKeys);
    }

    deps.bus?.emit('MESSAGE_DELETE', {
      id: messageId,
      channel_id: msg.channel_id,
      guild_id: msg.guild_id,
    });

    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  // ======================== BANS ========================

  app.get('/admin/api/bans', (ctx) => {
    const parsed = BanListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const params: Array<string | number> = [];
    let whereClause = '';
    if (parsed.data.guild_id) {
      whereClause = 'WHERE b.guild_id = ?';
      params.push(parsed.data.guild_id);
    }
    params.push(parsed.data.limit, parsed.data.offset);

    const rows = db.sqlite
      .query(
        `SELECT b.guild_id, g.name AS guild_name, b.user_id, u.username,
                b.reason, b.banned_by, bu.username AS banned_by_username, b.created_at
         FROM guild_bans b
         LEFT JOIN guilds g ON g.id = b.guild_id
         LEFT JOIN users u ON u.id = b.user_id
         LEFT JOIN users bu ON bu.id = b.banned_by
         ${whereClause}
         ORDER BY b.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);

    return ctx.json({ bans: rows });
  });

  app.delete('/admin/api/bans/:guild_id/:user_id', (ctx) => {
    const guildId = ctx.req.param('guild_id');
    const userId = ctx.req.param('user_id');

    const partialUser = loadPartialUsersMap(db, [userId]).get(userId);

    const result = db.sqlite
      .query('DELETE FROM guild_bans WHERE guild_id = ? AND user_id = ?')
      .run(guildId, userId);
    if (result.changes === 0) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_BAN, message: 'Unknown ban' });
    }

    deps.bus?.emit('GUILD_BAN_REMOVE', {
      guild_id: guildId,
      user: (partialUser ?? { id: userId }) as unknown as Record<string, unknown>,
    });

    return ctx.body(null, HttpStatus.NO_CONTENT);
  });

  // ======================== REPORTS ========================

  app.get('/admin/api/reports', (ctx) => {
    const parsed = ReportListQuerySchema.safeParse(ctx.req.query());
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const params: Array<string | number> = [];
    let whereClause = '';
    if (parsed.data.status) {
      whereClause = 'WHERE r.status = ?';
      params.push(parsed.data.status);
    }
    params.push(parsed.data.limit, parsed.data.offset);

    let rows: RawAdminReportRow[];
    try {
      rows = db.sqlite
        .query(
          `SELECT ${REPORT_SELECT_FIELDS},
                  rs.revision_hash AS submission_revision_hash,
                  rs.steps_json AS submission_steps_json
           FROM reports r
           LEFT JOIN users u ON u.id = r.reporter_id
           LEFT JOIN users ru ON ru.id = r.resolved_by
           LEFT JOIN report_submissions rs ON rs.id = r.id
           ${whereClause}
           ORDER BY r.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params) as RawAdminReportRow[];
    } catch {
      rows = db.sqlite
        .query(
          `SELECT ${REPORT_SELECT_FIELDS}
           FROM reports r
           LEFT JOIN users u ON u.id = r.reporter_id
           LEFT JOIN users ru ON ru.id = r.resolved_by
           ${whereClause}
           ORDER BY r.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params) as RawAdminReportRow[];
    }

    return ctx.json({ reports: rows.map(mapAdminReportRow) });
  });

  app.patch('/admin/api/reports/:id', async (ctx) => {
    const actor = ctx.get('user')!;
    const reportId = ctx.req.param('id');
    const body = await parseJsonBody(ctx, ReportPatchSchema);

    const existing = db.sqlite.query('SELECT id FROM reports WHERE id = ?').get(reportId) as { id: string } | null;
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Report not found' });
    }

    if (body.status === 'open') {
      db.sqlite
        .query(
          `UPDATE reports
           SET status = 'open', resolved_by = NULL, resolution_note = ?, resolved_at = NULL
           WHERE id = ?`,
        )
        .run(body.resolution_note ?? null, reportId);
    } else {
      db.sqlite
        .query(
          `UPDATE reports
           SET status = ?, resolved_by = ?, resolution_note = ?, resolved_at = datetime('now')
           WHERE id = ?`,
        )
        .run(body.status, actor.id, body.resolution_note ?? null, reportId);
    }

    try {
      db.sqlite.query('UPDATE report_submissions SET status = ? WHERE id = ?').run(body.status, reportId);
    } catch {
      // Ignore if report_submissions does not exist in standalone minimal DB harnesses.
    }

    let updated: RawAdminReportRow;
    try {
      updated = db.sqlite
        .query(
          `SELECT ${REPORT_SELECT_FIELDS},
                  rs.revision_hash AS submission_revision_hash,
                  rs.steps_json AS submission_steps_json
           FROM reports r
           LEFT JOIN users u ON u.id = r.reporter_id
           LEFT JOIN users ru ON ru.id = r.resolved_by
           LEFT JOIN report_submissions rs ON rs.id = r.id
           WHERE r.id = ?`,
        )
        .get(reportId) as RawAdminReportRow;
    } catch {
      updated = db.sqlite
        .query(
          `SELECT ${REPORT_SELECT_FIELDS}
           FROM reports r
           LEFT JOIN users u ON u.id = r.reporter_id
           LEFT JOIN users ru ON ru.id = r.resolved_by
           WHERE r.id = ?`,
        )
        .get(reportId) as RawAdminReportRow;
    }

    return ctx.json(mapAdminReportRow(updated));
  });

  // ======================== SYSTEM DM ========================

  app.post('/admin/api/system-dm', async (ctx) => {
    const actor = ctx.get('user')!;
    const body = await parseJsonBody(ctx, SystemDmSchema);

    let recipientIds: string[];
    if (body.all) {
      recipientIds = (
        db.sqlite
          .query('SELECT id FROM users WHERE disabled = 0 AND is_bot = 0 AND id != ?')
          .all(actor.id) as Array<{ id: string }>
      ).map((r) => r.id);
    } else {
      const targetId = body.user_id!;
      if (targetId === actor.id) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'Cannot send a system DM to yourself',
        });
      }
      const targetUser = db.sqlite
        .query('SELECT id FROM users WHERE id = ?')
        .get(targetId) as { id: string } | null;
      if (!targetUser) {
        throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_USER, message: 'Unknown User' });
      }
      recipientIds = [targetId];
    }

    const channelIds: string[] = [];
    for (const recipientId of recipientIds) {
      const { channelId, messageId } = db.writeTransaction(() => {
        const existingChannel = db.sqlite
          .query(
            `SELECT c.id
             FROM channels c
             JOIN dm_recipients r1 ON r1.channel_id = c.id AND r1.user_id = ?
             JOIN dm_recipients r2 ON r2.channel_id = c.id AND r2.user_id = ?
             WHERE c.type = ?
             LIMIT 1`,
          )
          .get(actor.id, recipientId, ChannelTypes.DM) as { id: string } | null;

        const nowIso = new Date().toISOString();
        let dmChannelId: string;
        if (existingChannel) {
          dmChannelId = existingChannel.id;
          db.sqlite.query('UPDATE dm_recipients SET closed = 0 WHERE channel_id = ?').run(dmChannelId);
        } else {
          dmChannelId = snowflakes.generateString();
          db.sqlite
            .query('INSERT INTO channels (id, type, created_at) VALUES (?, ?, ?)')
            .run(dmChannelId, ChannelTypes.DM, nowIso);
          db.sqlite
            .query('INSERT INTO dm_recipients (channel_id, user_id, closed, joined_at) VALUES (?, ?, 0, ?)')
            .run(dmChannelId, actor.id, nowIso);
          db.sqlite
            .query('INSERT INTO dm_recipients (channel_id, user_id, closed, joined_at) VALUES (?, ?, 0, ?)')
            .run(dmChannelId, recipientId, nowIso);
        }

        const msgId = snowflakes.generateString();
        db.sqlite
          .query(
            `INSERT INTO messages (id, channel_id, guild_id, author_id, type, content, created_at)
             VALUES (?, ?, NULL, ?, 0, ?, ?)`,
          )
          .run(msgId, dmChannelId, actor.id, body.content, nowIso);
        db.sqlite.query('UPDATE channels SET last_message_id = ? WHERE id = ?').run(msgId, dmChannelId);

        return { channelId: dmChannelId, messageId: msgId };
      });

      channelIds.push(channelId);
      const msgRow = db.sqlite.query('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow | null;
      if (msgRow) {
        const serialized = serializeMessageRows(db, [msgRow], { viewerUserId: actor.id })[0];
        if (serialized) {
          deps.bus?.emit('MESSAGE_CREATE', {
            ...serialized,
            guild_id: null,
          } as unknown as {
            id: string;
            channel_id: string;
            guild_id: string | null;
            content: string;
            [key: string]: unknown;
          });
        }
      }
    }

    return ctx.json({
      sent_count: channelIds.length,
      channel_ids: channelIds,
    });
  });
}
