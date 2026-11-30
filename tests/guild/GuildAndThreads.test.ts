// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import {
  ChannelFlags,
  ChannelOverwriteTypes,
  ChannelTypes,
  PermissionBits,
  ServerMessageFlags,
} from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus, type DomainEvent } from '../../src/runtime/EventBus';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  events: DomainEvent[];
  snowflakes: SnowflakeGenerator;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];

function createHarness(): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((ev) => {
    events.push(ev);
  });
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
  });
  const harness = { db, store, bus, events, snowflakes, app };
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

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
});

describe('Guilds, Channels, Roles, Invites, Threads, Forums & DMs', () => {
  test('creates guild, category, text/voice/forum channels, roles, and accepts invite', async () => {
    const { app, events } = createHarness();
    const owner = await registerUser(app, 'alice');
    const member = await registerUser(app, 'bob');

    // Create guild
    const createGuildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: owner.token,
      },
      body: JSON.stringify({ name: 'Fluxer Lab' }),
    });
    expect(createGuildRes.status).toBe(200);
    const guild = (await createGuildRes.json()) as Record<string, any>;
    expect(guild.name).toBe('Fluxer Lab');
    expect(guild.owner_id).toBe(owner.userId);
    expect(Array.isArray(guild.roles)).toBe(true);
    expect(guild.roles.some((r: any) => r.id === guild.id && r.name === '@everyone')).toBe(true);
    expect(Array.isArray(guild.channels)).toBe(true);
    expect(events.some((e) => e.type === 'GUILD_CREATE' && e.payload.id === guild.id)).toBe(true);

    // Create category with overwrite
    const catRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'Engineering',
        type: ChannelTypes.GUILD_CATEGORY,
        permission_overwrites: [
          { id: guild.id, type: ChannelOverwriteTypes.ROLE, allow: '0', deny: PermissionBits.SEND_MESSAGES.toString() },
        ],
      }),
    });
    expect(catRes.status).toBe(200);
    const category = (await catRes.json()) as Record<string, any>;
    expect(category.type).toBe(ChannelTypes.GUILD_CATEGORY);

    // Create text channel inside category (inherits overwrites)
    const textRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'backend',
        type: ChannelTypes.GUILD_TEXT,
        parent_id: category.id,
      }),
    });
    expect(textRes.status).toBe(200);
    const textChannel = (await textRes.json()) as Record<string, any>;
    expect(textChannel.type).toBe(ChannelTypes.GUILD_TEXT);
    expect(textChannel.parent_id).toBe(category.id);
    expect(textChannel.permission_overwrites).toHaveLength(1);

    // Create voice & forum channels
    const voiceRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Standup', type: ChannelTypes.GUILD_VOICE, bitrate: 64000 }),
    });
    expect(voiceRes.status).toBe(200);
    const voiceChannel = (await voiceRes.json()) as Record<string, any>;
    expect(voiceChannel.type).toBe(ChannelTypes.GUILD_VOICE);
    expect(voiceChannel.bitrate).toBe(64000);

    const forumRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'bugs',
        type: ChannelTypes.GUILD_FORUM,
        flags: ChannelFlags.REQUIRE_TAG,
        default_forum_layout: 1,
        default_sort_order: 0,
      }),
    });
    expect(forumRes.status).toBe(200);
    const forumChannel = (await forumRes.json()) as Record<string, any>;
    expect(forumChannel.type).toBe(ChannelTypes.GUILD_FORUM);
    expect(forumChannel.flags).toBe(ChannelFlags.REQUIRE_TAG);

    // Create invite & accept as bob
    const inviteRes = await app.request(`/v1/channels/${textChannel.id}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ max_uses: 5, max_age: 3600 }),
    });
    expect(inviteRes.status).toBe(200);
    const invite = (await inviteRes.json()) as Record<string, any>;
    expect(typeof invite.code).toBe('string');

    const acceptRes = await app.request(`/v1/invites/${invite.code}`, {
      method: 'POST',
      headers: { Authorization: member.token },
    });
    expect(acceptRes.status).toBe(200);
    expect(events.some((e) => e.type === 'GUILD_MEMBER_ADD' && e.payload.guild_id === guild.id)).toBe(true);

    // Non-moderator bob cannot create channels
    const deniedCreateRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ name: 'nope', type: ChannelTypes.GUILD_TEXT }),
    });
    expect(deniedCreateRes.status).toBe(403);
  });

  test('starts thread from message, creates forum post with tags, archives/locks thread, and emits THREAD_CREATE/THREAD_UPDATE', async () => {
    const { app, db, snowflakes, events } = createHarness();
    const owner = await registerUser(app, 'threadowner');
    const member = await registerUser(app, 'threadmember');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Thread Guild' }),
    });
    const guild = (await guildRes.json()) as Record<string, any>;

    // Invite member
    const textChannel = guild.channels.find((c: any) => c.type === ChannelTypes.GUILD_TEXT);
    const inviteRes = await app.request(`/v1/channels/${textChannel.id}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({}),
    });
    const invite = (await inviteRes.json()) as { code: string };
    await app.request(`/v1/invites/${invite.code}`, {
      method: 'POST',
      headers: { Authorization: member.token },
    });

    // Seed a source message in textChannel
    const messageId = snowflakes.generateString();
    db.sqlite
      .query('INSERT INTO messages (id, channel_id, guild_id, author_id, type, content) VALUES (?, ?, ?, ?, 0, ?)')
      .run(messageId, textChannel.id, guild.id, owner.userId, 'Kickoff topic');

    // Start thread from message (type 11)
    const threadFromMsgRes = await app.request(`/v1/channels/${textChannel.id}/messages/${messageId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Release Discussion', auto_archive_duration: 1440 }),
    });
    expect(threadFromMsgRes.status).toBe(201);
    const thread = (await threadFromMsgRes.json()) as Record<string, any>;
    expect(thread.id).toBe(messageId);
    expect(thread.type).toBe(ChannelTypes.PUBLIC_THREAD);
    expect(thread.parent_id).toBe(textChannel.id);
    expect(thread.thread_metadata).toMatchObject({
      archived: false,
      locked: false,
      auto_archive_duration: 1440,
    });
    expect(
      events.some((e) => e.type === 'THREAD_CREATE' && e.payload.id === thread.id && e.payload.type === 11),
    ).toBe(true);

    const msgRow = db.sqlite.query('SELECT flags, thread_id FROM messages WHERE id = ?').get(messageId) as {
      flags: number;
      thread_id: string | null;
    };
    expect((msgRow.flags & ServerMessageFlags.HAS_THREAD) !== 0).toBe(true);

    // Create forum channel + tag
    const forumRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'forum-help',
        type: ChannelTypes.GUILD_FORUM,
        flags: ChannelFlags.REQUIRE_TAG,
      }),
    });
    expect(forumRes.status).toBe(200);
    const forum = (await forumRes.json()) as Record<string, any>;

    const tagRes = await app.request(`/v1/channels/${forum.id}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'bug', moderated: false, emoji_name: '🐛' }),
    });
    expect(tagRes.status).toBe(200);
    const updatedForum = (await tagRes.json()) as Record<string, any>;
    expect(updatedForum.available_tags).toHaveLength(1);
    const bugTagId = updatedForum.available_tags[0].id;

    // Missing required tag should fail
    const missingTagPost = await app.request(`/v1/channels/${forum.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({
        name: 'Crash on boot',
        message: { content: 'Help!' },
      }),
    });
    expect(missingTagPost.status).toBe(400);

    // Creating forum post with tag succeeds (parent 15 -> thread 11)
    const forumPostRes = await app.request(`/v1/channels/${forum.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({
        name: 'Crash on boot',
        applied_tags: [bugTagId],
        message: { content: 'Steps to reproduce...' },
      }),
    });
    expect(forumPostRes.status).toBe(201);
    const forumPost = (await forumPostRes.json()) as Record<string, any>;
    expect(forumPost.type).toBe(ChannelTypes.PUBLIC_THREAD);
    expect(forumPost.parent_id).toBe(forum.id);
    expect(forumPost.applied_tags).toEqual([bugTagId]);
    expect(forumPost.message.content).toBe('Steps to reproduce...');
    expect(
      events.some((e) => e.type === 'THREAD_CREATE' && e.payload.id === forumPost.id && e.payload.parent_id === forum.id),
    ).toBe(true);

    // Archive and lock thread
    const lockRes = await app.request(`/v1/channels/${forumPost.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ archived: true, locked: true }),
    });
    expect(lockRes.status).toBe(200);
    const lockedThread = (await lockRes.json()) as Record<string, any>;
    expect(lockedThread.thread_metadata.archived).toBe(true);
    expect(lockedThread.thread_metadata.locked).toBe(true);
    expect(
      events.some((e) => e.type === 'THREAD_UPDATE' && e.payload.id === forumPost.id),
    ).toBe(true);

    // Non-moderator member cannot unarchive locked thread (400 THREAD_LOCKED)
    const unarchiveDenied = await app.request(`/v1/channels/${forumPost.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ archived: false }),
    });
    expect(unarchiveDenied.status).toBe(400);
    const unarchiveBody = (await unarchiveDenied.json()) as { code: string };
    expect(unarchiveBody.code).toBe('THREAD_LOCKED');

    // Archived public threads list includes it
    const archivedListRes = await app.request(`/v1/channels/${forum.id}/threads/archived/public`, {
      headers: { Authorization: member.token },
    });
    expect(archivedListRes.status).toBe(200);
    const archivedList = (await archivedListRes.json()) as { threads: any[] };
    expect(archivedList.threads.some((t) => t.id === forumPost.id)).toBe(true);
  });

  test('creates 1:1 DM (1) and Group DM (3) and enforces recipient membership', async () => {
    const { app } = createHarness();
    const alice = await registerUser(app, 'dmalice');
    const bob = await registerUser(app, 'dmbob');
    const carol = await registerUser(app, 'dmcarol');
    const eve = await registerUser(app, 'dmeve');

    // Create 1:1 DM
    const dmRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    expect(dmRes.status).toBe(200);
    const dm = (await dmRes.json()) as Record<string, any>;
    expect(dm.type).toBe(ChannelTypes.DM);
    expect(dm.recipients).toHaveLength(1);
    expect(dm.recipients[0].id).toBe(bob.userId);

    // Reopening same 1:1 DM returns existing channel
    const dmReopenRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ recipient_id: alice.userId }),
    });
    expect(dmReopenRes.status).toBe(200);
    const dmReopen = (await dmReopenRes.json()) as Record<string, any>;
    expect(dmReopen.id).toBe(dm.id);

    // Create Group DM
    const gdmRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipients: [bob.userId, carol.userId] }),
    });
    expect(gdmRes.status).toBe(200);
    const gdm = (await gdmRes.json()) as Record<string, any>;
    expect(gdm.type).toBe(ChannelTypes.GROUP_DM);
    expect(gdm.owner_id).toBe(alice.userId);
    expect(gdm.recipients.map((r: any) => r.id).sort()).toEqual([bob.userId, carol.userId].sort());

    // Eve (non-recipient) cannot view DM or Group DM or add herself
    const eveGetDm = await app.request(`/v1/channels/${dm.id}`, {
      headers: { Authorization: eve.token },
    });
    expect(eveGetDm.status).toBe(403);

    const eveGetGdm = await app.request(`/v1/channels/${gdm.id}`, {
      headers: { Authorization: eve.token },
    });
    expect(eveGetGdm.status).toBe(403);

    const eveAddSelf = await app.request(`/v1/channels/${gdm.id}/recipients/${eve.userId}`, {
      method: 'PUT',
      headers: { Authorization: eve.token },
    });
    expect(eveAddSelf.status).toBe(403);

    // Alice (recipient) can list private channels and see both DM & Group DM
    const listRes = await app.request('/v1/users/@me/channels', {
      headers: { Authorization: alice.token },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as any[];
    expect(list.map((c) => c.id)).toContain(dm.id);
    expect(list.map((c) => c.id)).toContain(gdm.id);
  });

  test('supports announcement threads (10), private threads (12), media channels (16), thread members, and role assignment', async () => {
    const { app, events } = createHarness();
    const owner = await registerUser(app, 'mediaowner');
    const member = await registerUser(app, 'mediamember');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Media Guild' }),
    });
    const guild = (await guildRes.json()) as Record<string, any>;

    // Create announcement (5) and media (16) channels
    const annRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'announcements', type: ChannelTypes.GUILD_ANNOUNCEMENT }),
    });
    expect(annRes.status).toBe(200);
    const annChannel = (await annRes.json()) as Record<string, any>;

    const mediaRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'showcase', type: ChannelTypes.GUILD_MEDIA }),
    });
    expect(mediaRes.status).toBe(200);
    const mediaChannel = (await mediaRes.json()) as Record<string, any>;
    expect(mediaChannel.type).toBe(ChannelTypes.GUILD_MEDIA);

    // Invite member
    const invRes = await app.request(`/v1/channels/${annChannel.id}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: member.token } });

    // Start announcement thread (type 10)
    const annThreadRes = await app.request(`/v1/channels/${annChannel.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'v0.1.0 release', type: ChannelTypes.ANNOUNCEMENT_THREAD }),
    });
    expect(annThreadRes.status).toBe(201);
    const annThread = (await annThreadRes.json()) as Record<string, any>;
    expect(annThread.type).toBe(ChannelTypes.ANNOUNCEMENT_THREAD);

    // Member joins & leaves announcement thread
    const joinRes = await app.request(`/v1/channels/${annThread.id}/thread-members/@me`, {
      method: 'PUT',
      headers: { Authorization: member.token },
    });
    expect(joinRes.status).toBe(204);

    const membersRes = await app.request(`/v1/channels/${annThread.id}/thread-members`, {
      headers: { Authorization: owner.token },
    });
    expect(membersRes.status).toBe(200);
    const threadMembers = (await membersRes.json()) as Array<{ user_id: string }>;
    expect(threadMembers.map((m) => m.user_id).sort()).toEqual([owner.userId, member.userId].sort());

    const leaveRes = await app.request(`/v1/channels/${annThread.id}/thread-members/@me`, {
      method: 'DELETE',
      headers: { Authorization: member.token },
    });
    expect(leaveRes.status).toBe(204);

    // Start private thread (type 12) on text channel
    const textChannel = guild.channels.find((c: any) => c.type === ChannelTypes.GUILD_TEXT);
    const privThreadRes = await app.request(`/v1/channels/${textChannel.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'secret-ops', type: ChannelTypes.PRIVATE_THREAD, invitable: false }),
    });
    expect(privThreadRes.status).toBe(201);
    const privThread = (await privThreadRes.json()) as Record<string, any>;
    expect(privThread.type).toBe(ChannelTypes.PRIVATE_THREAD);

    // Non-member cannot view private thread
    const privDenied = await app.request(`/v1/channels/${privThread.id}`, {
      headers: { Authorization: member.token },
    });
    expect(privDenied.status).toBe(403);

    // Create MANAGE_THREADS role, assign to member, now member can view & delete private thread
    const roleRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Thread Mod', permissions: PermissionBits.MANAGE_THREADS.toString() }),
    });
    expect(roleRes.status).toBe(200);
    const modRole = (await roleRes.json()) as { id: string };

    const assignRes = await app.request(`/v1/guilds/${guild.id}/members/${member.userId}/roles/${modRole.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    expect(assignRes.status).toBe(204);

    const privAllowed = await app.request(`/v1/channels/${privThread.id}`, {
      headers: { Authorization: member.token },
    });
    expect(privAllowed.status).toBe(200);

    const delThreadRes = await app.request(`/v1/channels/${privThread.id}`, {
      method: 'DELETE',
      headers: { Authorization: member.token },
    });
    expect(delThreadRes.status).toBe(204);
    expect(events.some((e) => e.type === 'THREAD_DELETE' && e.payload.id === privThread.id)).toBe(true);
  });
});
