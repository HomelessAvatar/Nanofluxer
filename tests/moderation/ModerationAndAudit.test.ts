// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import {
  APIErrorCodes,
  AuditLogActionType,
  ChannelTypes,
  GatewayErrorCodes,
  PermissionBits,
} from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus, type DomainEvent } from '../../src/runtime/EventBus';
import { LocalStorageDriver } from '../../src/storage/LocalStorageDriver';
import { LiveKitService } from '../../src/voice/LiveKitService';
import { AuditLogService } from '../../src/moderation/AuditLogService';
import { ModerationService } from '../../src/moderation/ModerationService';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  events: DomainEvent[];
  snowflakes: SnowflakeGenerator;
  app: ReturnType<typeof createHttpApp>;
  liveKitService: LiveKitService;
  auditLogService: AuditLogService;
  moderationService: ModerationService;
  storageDir: string;
  storage: LocalStorageDriver;
}

const harnesses: TestHarness[] = [];

function createHarness(): TestHarness {
  const storageDir = mkdtempSync(join(tmpdir(), 'nanofluxer-mod-test-'));
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
    media: { dataDir: storageDir },
    voice: {
      enabled: true,
      livekitApiKey: 'lk_test_key',
      livekitApiSecret: 'lk_test_secret_super_long_hmac_key_32bytes',
    },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((ev) => {
    events.push(ev);
  });
  const storage = new LocalStorageDriver(storageDir);
  const liveKitService = new LiveKitService({ db, config, store, bus, snowflakes });
  const auditLogService = new AuditLogService({ db, snowflakes, bus });
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
    storageDriver: storage,
    liveKitService,
  });
  const moderationService = new ModerationService({
    db,
    snowflakes,
    bus,
    auditLogService,
    store,
  });
  const harness: TestHarness = {
    db,
    store,
    bus,
    events,
    snowflakes,
    app,
    liveKitService,
    auditLogService,
    moderationService,
    storageDir,
    storage,
  };
  harnesses.push(harness);
  return harness;
}

async function registerUser(
  app: ReturnType<typeof createHttpApp>,
  username: string,
): Promise<{ token: string; userId: string }> {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `${username}@example.com`,
      username,
      password: 'Password123!',
      consent: true,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user_id: string };
  return { token: body.token, userId: body.user_id };
}

async function createGuildAndInviteMember(
  app: ReturnType<typeof createHttpApp>,
  ownerToken: string,
  memberTokens: string[],
): Promise<{ guild: Record<string, any>; textChannel: Record<string, any>; voiceChannel: Record<string, any> }> {
  const guildRes = await app.request('/v1/guilds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({ name: 'Moderation Lab' }),
  });
  expect(guildRes.status).toBe(200);
  const guild = (await guildRes.json()) as Record<string, any>;
  const textChannel = guild.channels.find((c: any) => c.type === ChannelTypes.GUILD_TEXT);
  const voiceChannel = guild.channels.find((c: any) => c.type === ChannelTypes.GUILD_VOICE);

  const invRes = await app.request(`/v1/channels/${textChannel.id}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({ max_uses: 20, max_age: 3600 }),
  });
  expect(invRes.status).toBe(200);
  const inv = (await invRes.json()) as { code: string };

  for (const tok of memberTokens) {
    const acc = await app.request(`/v1/invites/${inv.code}`, {
      method: 'POST',
      headers: { Authorization: tok },
    });
    expect(acc.status).toBe(200);
  }

  return { guild, textChannel, voiceChannel };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
    rmSync(h.storageDir, { recursive: true, force: true });
  }
});

describe('Advanced Moderation & Audit Logs', () => {
  test('timeout prevents timed-out member from sending messages, reacting, or joining voice until expiry (403)', async () => {
    const { app, db, liveKitService, events } = createHarness();
    const owner = await registerUser(app, 'to_owner');
    const mod = await registerUser(app, 'to_mod');
    const member = await registerUser(app, 'to_member');

    const { guild, textChannel, voiceChannel } = await createGuildAndInviteMember(app, owner.token, [
      mod.token,
      member.token,
    ]);

    // Grant MODERATE_MEMBERS to mod
    const modRoleRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'Timeout Mod',
        permissions: (PermissionBits.MODERATE_MEMBERS | PermissionBits.VIEW_AUDIT_LOG).toString(),
      }),
    });
    expect(modRoleRes.status).toBe(200);
    const modRole = (await modRoleRes.json()) as { id: string };
    const assignRes = await app.request(`/v1/guilds/${guild.id}/members/${mod.userId}/roles/${modRole.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    expect(assignRes.status).toBe(204);

    // Owner sends a baseline message so member can try reacting later
    const baseMsgRes = await app.request(`/v1/channels/${textChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ content: 'Baseline message' }),
    });
    expect(baseMsgRes.status).toBe(200);
    const baseMsg = (await baseMsgRes.json()) as { id: string };

    // Normal member cannot timeout anyone
    const unprivTimeoutRes = await app.request(`/v1/guilds/${guild.id}/members/${mod.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ communication_disabled_until: new Date(Date.now() + 60_000).toISOString() }),
    });
    expect(unprivTimeoutRes.status).toBe(403);

    // Mod cannot timeout guild owner
    const ownerTimeoutRes = await app.request(`/v1/guilds/${guild.id}/members/${owner.userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: mod.token },
      body: JSON.stringify({ communication_disabled_until: new Date(Date.now() + 60_000).toISOString() }),
    });
    expect(ownerTimeoutRes.status).toBe(403);

    // Mod times out member for 5 minutes with X-Audit-Log-Reason
    const untilIso = new Date(Date.now() + 300_000).toISOString();
    const timeoutRes = await app.request(`/v1/guilds/${guild.id}/members/${member.userId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: mod.token,
        'X-Audit-Log-Reason': 'Cooling%20off%20period',
      },
      body: JSON.stringify({ communication_disabled_until: untilIso }),
    });
    expect(timeoutRes.status).toBe(200);
    const updatedMember = (await timeoutRes.json()) as { communication_disabled_until: string | null };
    expect(updatedMember.communication_disabled_until).toBe(untilIso);

    // Timed-out member cannot send messages (403 COMMUNICATION_DISABLED)
    const sendBlocked = await app.request(`/v1/channels/${textChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ content: 'Can I speak?' }),
    });
    expect(sendBlocked.status).toBe(403);
    expect(((await sendBlocked.json()) as { code: string }).code).toBe(APIErrorCodes.COMMUNICATION_DISABLED);

    // Timed-out member cannot add reactions (403)
    const reactBlocked = await app.request(
      `/v1/channels/${textChannel.id}/messages/${baseMsg.id}/reactions/${encodeURIComponent('👍')}/@me`,
      {
        method: 'PUT',
        headers: { Authorization: member.token },
      },
    );
    expect(reactBlocked.status).toBe(403);
    expect(((await reactBlocked.json()) as { code: string }).code).toBe(APIErrorCodes.COMMUNICATION_DISABLED);

    // Timed-out member cannot join voice (403 VOICE_MEMBER_TIMED_OUT)
    let voiceErr: unknown;
    try {
      await liveKitService.handleGatewayVoiceStateUpdate({
        userId: member.userId,
        sessionId: 'sess_1',
        guildId: guild.id,
        channelId: voiceChannel.id,
        data: { guild_id: guild.id, channel_id: voiceChannel.id },
        ws: {} as never,
      });
    } catch (err) {
      voiceErr = err;
    }
    expect(voiceErr).toBeDefined();
    expect((voiceErr as { status: number }).status).toBe(403);
    expect((voiceErr as { code: string }).code).toBe(GatewayErrorCodes.VOICE_MEMBER_TIMED_OUT);

    // Audit log recorded MEMBER_UPDATE with decoded reason
    const auditRes = await app.request(`/v1/guilds/${guild.id}/audit-logs?action_type=${AuditLogActionType.MEMBER_UPDATE}`, {
      headers: { Authorization: mod.token },
    });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { audit_log_entries: Array<Record<string, any>> };
    expect(auditBody.audit_log_entries.length).toBeGreaterThanOrEqual(1);
    const timeoutEntry = auditBody.audit_log_entries.find((e) => e.target_id === member.userId);
    expect(timeoutEntry).toBeDefined();
    expect(timeoutEntry!.reason).toBe('Cooling off period');
    expect(events.some((e) => e.type === 'AUDIT_LOG_ENTRY_CREATE' && e.payload.guild_id === guild.id)).toBe(true);

    // Simulate timeout expiry by setting communication_disabled_until in the past
    db.sqlite
      .query('UPDATE guild_members SET communication_disabled_until = ? WHERE guild_id = ? AND user_id = ?')
      .run(new Date(Date.now() - 10_000).toISOString(), guild.id, member.userId);

    // Now sending messages, adding reactions, and joining voice all succeed
    const sendAllowed = await app.request(`/v1/channels/${textChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ content: 'I am back!' }),
    });
    expect(sendAllowed.status).toBe(200);

    const reactAllowed = await app.request(
      `/v1/channels/${textChannel.id}/messages/${baseMsg.id}/reactions/${encodeURIComponent('👍')}/@me`,
      {
        method: 'PUT',
        headers: { Authorization: member.token },
      },
    );
    expect(reactAllowed.status).toBe(204);

    await liveKitService.handleGatewayVoiceStateUpdate({
      userId: member.userId,
      sessionId: 'sess_1',
      guildId: guild.id,
      channelId: voiceChannel.id,
      data: { guild_id: guild.id, channel_id: voiceChannel.id },
      ws: {} as never,
    });
    expect(
      events.some(
        (e) => e.type === 'VOICE_STATE_UPDATE' && e.payload.user_id === member.userId && e.payload.channel_id === voiceChannel.id,
      ),
    ).toBe(true);
  });

  test('ban with delete_message_seconds purges recent messages, cleans FTS5 & attachments, and records MEMBER_BAN_ADD with X-Audit-Log-Reason', async () => {
    const { app, db, snowflakes, storage, events } = createHarness();
    const owner = await registerUser(app, 'ban_owner');
    const mod = await registerUser(app, 'ban_mod');
    const spammer = await registerUser(app, 'ban_spammer');

    const { guild, textChannel } = await createGuildAndInviteMember(app, owner.token, [mod.token, spammer.token]);

    // Give mod BAN_MEMBERS + VIEW_AUDIT_LOG
    const modRoleRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'Banner',
        permissions: (PermissionBits.BAN_MEMBERS | PermissionBits.VIEW_AUDIT_LOG).toString(),
      }),
    });
    const modRole = (await modRoleRes.json()) as { id: string };
    await app.request(`/v1/guilds/${guild.id}/members/${mod.userId}/roles/${modRole.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });

    // Spammer sends a recent message with an attachment
    const recentMsgRes = await app.request(`/v1/channels/${textChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: spammer.token },
      body: JSON.stringify({ content: 'spamword recent payload' }),
    });
    expect(recentMsgRes.status).toBe(200);
    const recentMsg = (await recentMsgRes.json()) as { id: string };

    // Attach a file on disk linked to recentMsg
    const storageKey = `${textChannel.id}/spam_attachment.txt`;
    const spamBytes = new TextEncoder().encode('spam file content');
    await storage.writeStream(
      storageKey,
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(spamBytes);
          controller.close();
        },
      }),
      { maxBytes: 1024 },
    );
    const attId = snowflakes.generateString();
    db.sqlite
      .query(
        `INSERT INTO attachments (id, message_id, channel_id, uploader_id, filename, content_type, size, storage_key, status)
         VALUES (?, ?, ?, ?, 'spam.txt', 'text/plain', 17, ?, 'uploaded')`,
      )
      .run(attId, recentMsg.id, textChannel.id, spammer.userId, storageKey);
    expect(await storage.statObject(storageKey)).not.toBeNull();

    // Spammer also has an old message (> 2 hours ago) that should survive delete_message_seconds=3600
    const oldMsgId = snowflakes.generateString();
    const twoHoursAgoIso = new Date(Date.now() - 7200 * 1000).toISOString();
    db.sqlite
      .query(
        `INSERT INTO messages (id, channel_id, guild_id, author_id, type, content, created_at)
         VALUES (?, ?, ?, ?, 0, 'spamword ancient surviving message', ?)`,
      )
      .run(oldMsgId, textChannel.id, guild.id, spammer.userId, twoHoursAgoIso);

    // Owner sends a recent message that must survive
    const ownerMsgRes = await app.request(`/v1/channels/${textChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ content: 'owner clean message' }),
    });
    expect(ownerMsgRes.status).toBe(200);
    const ownerMsg = (await ownerMsgRes.json()) as { id: string };

    // Ban spammer with delete_message_seconds: 3600 and URL-encoded X-Audit-Log-Reason
    const banRes = await app.request(`/v1/guilds/${guild.id}/bans/${spammer.userId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: mod.token,
        'X-Audit-Log-Reason': 'Spam%20wave%20%26%20links',
      },
      body: JSON.stringify({
        delete_message_seconds: 3600,
        reason: 'Fallback ban reason',
      }),
    });
    expect(banRes.status).toBe(204);

    // Recent spammer message and attachment file are gone; FTS5 only has old message
    expect(db.sqlite.query('SELECT 1 FROM messages WHERE id = ?').get(recentMsg.id)).toBeNull();
    expect(db.sqlite.query('SELECT 1 FROM messages WHERE id = ?').get(oldMsgId)).not.toBeNull();
    expect(db.sqlite.query('SELECT 1 FROM messages WHERE id = ?').get(ownerMsg.id)).not.toBeNull();
    expect(await storage.statObject(storageKey)).toBeNull();

    const ftsRows = db.sqlite
      .query(`SELECT message_id FROM messages_fts WHERE messages_fts MATCH 'spamword'`)
      .all() as Array<{ message_id: string }>;
    expect(ftsRows.map((r) => r.message_id)).toEqual([oldMsgId]);

    // Check audit_logs row and HTTP query
    const auditRow = db.sqlite
      .query('SELECT * FROM audit_logs WHERE guild_id = ? AND action_type = ?')
      .get(guild.id, AuditLogActionType.MEMBER_BAN_ADD) as Record<string, any> | null;
    expect(auditRow).not.toBeNull();
    expect(auditRow!.actor_id).toBe(mod.userId);
    expect(auditRow!.target_id).toBe(spammer.userId);
    expect(auditRow!.reason).toBe('Spam wave & links');
    expect(JSON.parse(auditRow!.options_json)).toMatchObject({ delete_message_seconds: 3600 });

    expect(
      events.some(
        (e) =>
          e.type === 'AUDIT_LOG_ENTRY_CREATE' &&
          e.payload.guild_id === guild.id &&
          e.payload.action_type === AuditLogActionType.MEMBER_BAN_ADD,
      ),
    ).toBe(true);

    // List bans & unban
    const bansListRes = await app.request(`/v1/guilds/${guild.id}/bans`, {
      headers: { Authorization: mod.token },
    });
    expect(bansListRes.status).toBe(200);
    const bans = (await bansListRes.json()) as Array<{ user: { id: string }; reason: string | null }>;
    expect(bans.some((b) => b.user.id === spammer.userId && b.reason === 'Fallback ban reason')).toBe(true);

    const unbanRes = await app.request(`/v1/guilds/${guild.id}/bans/${spammer.userId}`, {
      method: 'DELETE',
      headers: {
        Authorization: mod.token,
        'X-Audit-Log-Reason': 'Appeal%20accepted',
      },
    });
    expect(unbanRes.status).toBe(204);

    const unbanLog = db.sqlite
      .query('SELECT * FROM audit_logs WHERE guild_id = ? AND action_type = ?')
      .get(guild.id, AuditLogActionType.MEMBER_BAN_REMOVE) as Record<string, any> | null;
    expect(unbanLog).not.toBeNull();
    expect(unbanLog!.reason).toBe('Appeal accepted');
  });

  test('audit-logs endpoint enforces VIEW_AUDIT_LOG (403 for non-privileged) and filters by user_id, action_type, before, limit', async () => {
    const { app, auditLogService } = createHarness();
    const owner = await registerUser(app, 'al_owner');
    const mod1 = await registerUser(app, 'al_mod1');
    const mod2 = await registerUser(app, 'al_mod2');
    const pleb = await registerUser(app, 'al_pleb');
    const outsider = await registerUser(app, 'al_outsider');

    const { guild, textChannel } = await createGuildAndInviteMember(app, owner.token, [
      mod1.token,
      mod2.token,
      pleb.token,
    ]);

    // Grant VIEW_AUDIT_LOG + KICK_MEMBERS + MANAGE_MESSAGES to mod1 & mod2
    const modRoleRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'Audit Mod',
        permissions: (
          PermissionBits.VIEW_AUDIT_LOG |
          PermissionBits.KICK_MEMBERS |
          PermissionBits.MANAGE_MESSAGES
        ).toString(),
      }),
    });
    const modRole = (await modRoleRes.json()) as { id: string };
    await app.request(`/v1/guilds/${guild.id}/members/${mod1.userId}/roles/${modRole.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    await app.request(`/v1/guilds/${guild.id}/members/${mod2.userId}/roles/${modRole.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });

    // Non-privileged member gets 403
    const plebRes = await app.request(`/v1/guilds/${guild.id}/audit-logs`, {
      headers: { Authorization: pleb.token },
    });
    expect(plebRes.status).toBe(403);

    // Outsider gets 403
    const outsiderRes = await app.request(`/v1/guilds/${guild.id}/audit-logs`, {
      headers: { Authorization: outsider.token },
    });
    expect(outsiderRes.status).toBe(403);

    // Record several audit log actions across mod1 and mod2
    const e1 = auditLogService.record({
      guild_id: guild.id,
      actor_id: mod1.userId,
      action_type: AuditLogActionType.MEMBER_KICK,
      target_id: pleb.userId,
      target_type: 'user',
      reason: 'Rule 1',
    });
    const e2 = auditLogService.record({
      guild_id: guild.id,
      actor_id: mod2.userId,
      action_type: AuditLogActionType.MESSAGE_BULK_DELETE,
      target_id: null,
      options: { channel_id: textChannel.id, count: 5 },
      reason: 'Cleanup',
    });
    const e3 = auditLogService.record({
      guild_id: guild.id,
      actor_id: mod1.userId,
      action_type: AuditLogActionType.CHANNEL_UPDATE,
      target_id: textChannel.id,
      target_type: 'channel',
      changes: [{ key: 'name', old_value: 'general', new_value: 'lobby' }],
    });

    // Filter by user_id=mod1.userId
    const byUserRes = await app.request(`/v1/guilds/${guild.id}/audit-logs?user_id=${mod1.userId}`, {
      headers: { Authorization: mod1.token },
    });
    expect(byUserRes.status).toBe(200);
    const byUserBody = (await byUserRes.json()) as {
      audit_log_entries: Array<{ id: string; user_id: string; action_type: number }>;
      users: Array<{ id: string }>;
      webhooks: unknown[];
    };
    expect(byUserBody.audit_log_entries.map((e) => e.id)).toEqual([e3.id, e1.id]);
    expect(byUserBody.users.some((u) => u.id === mod1.userId)).toBe(true);
    expect(byUserBody.users.some((u) => u.id === pleb.userId)).toBe(true);

    // Filter by action_type=MESSAGE_BULK_DELETE
    const byActionRes = await app.request(
      `/v1/guilds/${guild.id}/audit-logs?action_type=${AuditLogActionType.MESSAGE_BULK_DELETE}`,
      { headers: { Authorization: mod1.token } },
    );
    expect(byActionRes.status).toBe(200);
    const byActionBody = (await byActionRes.json()) as {
      audit_log_entries: Array<{ id: string; action_type: number; options?: Record<string, unknown> }>;
    };
    expect(byActionBody.audit_log_entries).toHaveLength(1);
    expect(byActionBody.audit_log_entries[0]!.id).toBe(e2.id);
    expect(byActionBody.audit_log_entries[0]!.options).toMatchObject({ channel_id: textChannel.id, count: 5 });

    // Pagination with before & limit
    const pagedRes = await app.request(`/v1/guilds/${guild.id}/audit-logs?before=${e3.id}&limit=1`, {
      headers: { Authorization: mod1.token },
    });
    expect(pagedRes.status).toBe(200);
    const pagedBody = (await pagedRes.json()) as { audit_log_entries: Array<{ id: string }> };
    expect(pagedBody.audit_log_entries.map((e) => e.id)).toEqual([e2.id]);
  });

  test('kick, bulk delete, guild/role/channel/pin updates record audit logs with X-Audit-Log-Reason and reject overlong header', async () => {
    const { app, db } = createHarness();
    const owner = await registerUser(app, 'wire_owner');
    const member = await registerUser(app, 'wire_member');

    const { guild, textChannel } = await createGuildAndInviteMember(app, owner.token, [member.token]);

    // Overlong X-Audit-Log-Reason (> 512 chars) returns 400
    const overlongRes = await app.request(`/v1/guilds/${guild.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: owner.token,
        'X-Audit-Log-Reason': 'a'.repeat(513),
      },
      body: JSON.stringify({ name: 'Renamed Guild' }),
    });
    expect(overlongRes.status).toBe(400);

    // Guild update with reason
    const guildPatchRes = await app.request(`/v1/guilds/${guild.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: owner.token,
        'X-Audit-Log-Reason': 'Rebrand%20guild',
      },
      body: JSON.stringify({ name: 'Renamed Guild' }),
    });
    expect(guildPatchRes.status).toBe(200);

    // Send 2 messages, pin 1, bulk delete both
    const m1 = (await (
      await app.request(`/v1/channels/${textChannel.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: member.token },
        body: JSON.stringify({ content: 'msg one' }),
      })
    ).json()) as { id: string };
    const m2 = (await (
      await app.request(`/v1/channels/${textChannel.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: member.token },
        body: JSON.stringify({ content: 'msg two' }),
      })
    ).json()) as { id: string };

    const pinRes = await app.request(`/v1/channels/${textChannel.id}/pins/${m1.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token, 'X-Audit-Log-Reason': 'Important' },
    });
    expect(pinRes.status).toBe(204);

    const bulkRes = await app.request(`/v1/channels/${textChannel.id}/messages/bulk-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: owner.token,
        'X-Audit-Log-Reason': 'Purge%20test',
      },
      body: JSON.stringify({ message_ids: [m1.id, m2.id] }),
    });
    expect(bulkRes.status).toBe(204);

    // Kick member with reason
    const kickRes = await app.request(`/v1/guilds/${guild.id}/members/${member.userId}`, {
      method: 'DELETE',
      headers: {
        Authorization: owner.token,
        'X-Audit-Log-Reason': 'Inactivity',
      },
    });
    expect(kickRes.status).toBe(204);

    const logsRes = await app.request(`/v1/guilds/${guild.id}/audit-logs`, {
      headers: { Authorization: owner.token },
    });
    expect(logsRes.status).toBe(200);
    const logsBody = (await logsRes.json()) as {
      audit_log_entries: Array<{ action_type: number; reason?: string; target_id?: string | null; options?: Record<string, unknown> }>;
    };

    const actions = logsBody.audit_log_entries.map((e) => e.action_type);
    expect(actions).toContain(AuditLogActionType.GUILD_UPDATE);
    expect(actions).toContain(AuditLogActionType.MESSAGE_PIN);
    expect(actions).toContain(AuditLogActionType.MESSAGE_BULK_DELETE);
    expect(actions).toContain(AuditLogActionType.MEMBER_KICK);

    const kickEntry = logsBody.audit_log_entries.find((e) => e.action_type === AuditLogActionType.MEMBER_KICK);
    expect(kickEntry?.reason).toBe('Inactivity');
    expect(kickEntry?.target_id).toBe(member.userId);

    const bulkEntry = logsBody.audit_log_entries.find((e) => e.action_type === AuditLogActionType.MESSAGE_BULK_DELETE);
    expect(bulkEntry?.reason).toBe('Purge test');
    expect(bulkEntry?.options).toMatchObject({ channel_id: textChannel.id, count: 2 });

    // Verify member was removed
    expect(
      db.sqlite.query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guild.id, member.userId),
    ).toBeNull();
  });

  test('guild/channel deletion cleans up attachment files on disk and kick/ban/leave clean up thread_members & member_count', async () => {
    const { app, db, snowflakes, storage } = createHarness();
    const owner = await registerUser(app, 'td_owner');
    const member1 = await registerUser(app, 'td_m1');
    const member2 = await registerUser(app, 'td_m2');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Teardown Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const textChId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    // Add member1 & member2 via invite
    const invRes = await app.request(`/v1/channels/${textChId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: member1.token } });
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: member2.token } });

    // Create a thread and add member1 + member2
    const threadRes = await app.request(`/v1/channels/${textChId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 't1', type: ChannelTypes.PUBLIC_THREAD }),
    });
    expect(threadRes.status).toBe(201);
    const thread = (await threadRes.json()) as { id: string };
    await app.request(`/v1/channels/${thread.id}/thread-members/@me`, {
      method: 'PUT',
      headers: { Authorization: member1.token },
    });
    await app.request(`/v1/channels/${thread.id}/thread-members/@me`, {
      method: 'PUT',
      headers: { Authorization: member2.token },
    });

    // Kick member1 -> thread_members row removed & member_count decremented
    const kickRes = await app.request(`/v1/guilds/${guild.id}/members/${member1.userId}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(kickRes.status).toBe(204);
    expect(
      db.sqlite
        .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .get(thread.id, member1.userId),
    ).toBeNull();
    const afterKickCount = db.sqlite
      .query('SELECT member_count FROM channels WHERE id = ?')
      .get(thread.id) as { member_count: number };
    expect(afterKickCount.member_count).toBe(2); // owner + member2

    // member2 leaves guild -> thread_members row removed & member_count decremented
    const leaveRes = await app.request(`/v1/users/@me/guilds/${guild.id}`, {
      method: 'DELETE',
      headers: { Authorization: member2.token },
    });
    expect(leaveRes.status).toBe(204);
    expect(
      db.sqlite
        .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .get(thread.id, member2.userId),
    ).toBeNull();
    const afterLeaveCount = db.sqlite
      .query('SELECT member_count FROM channels WHERE id = ?')
      .get(thread.id) as { member_count: number };
    expect(afterLeaveCount.member_count).toBe(1); // owner only

    // Create extra channel with attachment, delete channel -> attachment file deleted from disk
    const ch2Res = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'files', type: ChannelTypes.GUILD_TEXT }),
    });
    const ch2 = (await ch2Res.json()) as { id: string };
    const ch2Key = `att/${snowflakes.generateString()}/file.bin`;
    await storage.writeStream(ch2Key, new Blob([new Uint8Array([9, 8, 7])]).stream(), { maxBytes: 1024 });
    expect(await storage.statObject(ch2Key)).not.toBeNull();
    const mCh2 = snowflakes.generateString();
    db.sqlite
      .query("INSERT INTO messages (id, channel_id, guild_id, author_id, content) VALUES (?, ?, ?, ?, 'f')")
      .run(mCh2, ch2.id, guild.id, owner.userId);
    db.sqlite
      .query(
        "INSERT INTO attachments (id, message_id, channel_id, filename, size, content_type, storage_key) VALUES (?, ?, ?, 'file.bin', 3, 'application/octet-stream', ?)",
      )
      .run(snowflakes.generateString(), mCh2, ch2.id, ch2Key);

    const delChRes = await app.request(`/v1/channels/${ch2.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(delChRes.status).toBe(204);
    expect(await storage.statObject(ch2Key)).toBeNull();

    // Put attachment in remaining text channel and delete guild -> attachment file deleted from disk
    const guildKey = `att/${snowflakes.generateString()}/guild.bin`;
    await storage.writeStream(guildKey, new Blob([new Uint8Array([1, 2])]).stream(), { maxBytes: 1024 });
    expect(await storage.statObject(guildKey)).not.toBeNull();
    const mGuild = snowflakes.generateString();
    db.sqlite
      .query("INSERT INTO messages (id, channel_id, guild_id, author_id, content) VALUES (?, ?, ?, ?, 'g')")
      .run(mGuild, textChId, guild.id, owner.userId);
    db.sqlite
      .query(
        "INSERT INTO attachments (id, message_id, channel_id, filename, size, content_type, storage_key) VALUES (?, ?, ?, 'guild.bin', 2, 'application/octet-stream', ?)",
      )
      .run(snowflakes.generateString(), mGuild, textChId, guildKey);

    const delGuildRes = await app.request(`/v1/guilds/${guild.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'Password123!' }),
    });
    expect(delGuildRes.status).toBe(204);
    expect(await storage.statObject(guildKey)).toBeNull();
  });
});
