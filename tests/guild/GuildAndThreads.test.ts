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

    // Move existing #general channel into the new category via PATCH /guilds/:guild_id/channels
    const generalChannel = guild.channels.find((c: any) => c.type === ChannelTypes.GUILD_TEXT);
    const moveRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify([
        {
          id: generalChannel.id,
          parent_id: category.id,
          position: 0,
          lock_permissions: false,
        },
      ]),
    });
    expect(moveRes.status).toBe(204);
    const movedCh = (await (
      await app.request(`/v1/channels/${generalChannel.id}`, { headers: { Authorization: owner.token } })
    ).json()) as Record<string, any>;
    expect(movedCh.parent_id).toBe(category.id);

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

  test('Round 1 fixes: parent channel deletion cascades threads, hidden channel blocks invites, private thread PATCH/tag/member guards, parent_id validation, role position hierarchy, neutral EventBus payloads, and group DM invite deletion', async () => {
    const { app, db, snowflakes, events } = createHarness();
    const owner = await registerUser(app, 'r1owner');
    const member = await registerUser(app, 'r1member');
    const third = await registerUser(app, 'r1third');
    const outsider = await registerUser(app, 'r1outsider');

    // Guild 1 & Guild 2
    const g1Res = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'R1 Guild' }),
    });
    const guild = (await g1Res.json()) as Record<string, any>;
    const g2Res = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Other Guild' }),
    });
    const otherGuild = (await g2Res.json()) as Record<string, any>;
    const otherCatRes = await app.request(`/v1/guilds/${otherGuild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Other Cat', type: ChannelTypes.GUILD_CATEGORY }),
    });
    const otherCat = (await otherCatRes.json()) as { id: string };

    // Invite member and third into Guild 1
    const baseText = guild.channels.find((c: any) => c.type === ChannelTypes.GUILD_TEXT);
    const invRes = await app.request(`/v1/channels/${baseText.id}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: member.token } });
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: third.token } });

    // 1) Deleting a thread parent channel deletes child threads, clears starter_message thread_id, and active threads doesn't 404
    const parentRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'ephemeral-parent', type: ChannelTypes.GUILD_TEXT }),
    });
    const parentChannel = (await parentRes.json()) as { id: string };
    const starterMsgId = snowflakes.generateString();
    db.sqlite
      .query('INSERT INTO messages (id, channel_id, guild_id, author_id, type, content) VALUES (?, ?, ?, ?, 0, ?)')
      .run(starterMsgId, parentChannel.id, guild.id, owner.userId, 'Starter');
    const childFromMsg = await app.request(
      `/v1/channels/${parentChannel.id}/messages/${starterMsgId}/threads`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: owner.token },
        body: JSON.stringify({ name: 'child-msg-thread' }),
      },
    );
    expect(childFromMsg.status).toBe(201);
    const standaloneChild = await app.request(`/v1/channels/${parentChannel.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'child-standalone', type: ChannelTypes.PUBLIC_THREAD }),
    });
    expect(standaloneChild.status).toBe(201);
    const standaloneThread = (await standaloneChild.json()) as { id: string };

    // Deleting standalone thread individually clears thread_id & HAS_THREAD on starter if any
    const msgThread2 = snowflakes.generateString();
    db.sqlite
      .query('INSERT INTO messages (id, channel_id, guild_id, author_id, type, content) VALUES (?, ?, ?, ?, 0, ?)')
      .run(msgThread2, baseText.id, guild.id, owner.userId, 'Another starter');
    await app.request(`/v1/channels/${baseText.id}/messages/${msgThread2}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'temp-thread' }),
    });
    await app.request(`/v1/channels/${msgThread2}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    const clearedMsg = db.sqlite.query('SELECT flags, thread_id FROM messages WHERE id = ?').get(msgThread2) as {
      flags: number;
      thread_id: string | null;
    };
    expect((clearedMsg.flags & ServerMessageFlags.HAS_THREAD) === 0).toBe(true);
    expect(clearedMsg.thread_id).toBeNull();

    // Now delete parentChannel -> child threads deleted, THREAD_DELETE emitted, active threads succeeds (200)
    const delParentRes = await app.request(`/v1/channels/${parentChannel.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(delParentRes.status).toBe(204);
    expect(events.some((e) => e.type === 'THREAD_DELETE' && e.payload.id === standaloneThread.id)).toBe(true);
    expect(events.some((e) => e.type === 'THREAD_DELETE' && e.payload.id === starterMsgId)).toBe(true);

    const activeThreadsRes = await app.request(`/v1/guilds/${guild.id}/threads/active`, {
      headers: { Authorization: owner.token },
    });
    expect(activeThreadsRes.status).toBe(200);

    // 2) Hidden channel (VIEW_CHANNEL denied) blocks CREATE_INSTANT_INVITE with 403 MISSING_ACCESS
    const hiddenRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        name: 'hidden-room',
        type: ChannelTypes.GUILD_TEXT,
        permission_overwrites: [
          {
            id: guild.id,
            type: ChannelOverwriteTypes.ROLE,
            allow: PermissionBits.CREATE_INSTANT_INVITE.toString(),
            deny: PermissionBits.VIEW_CHANNEL.toString(),
          },
        ],
      }),
    });
    const hiddenChannel = (await hiddenRes.json()) as { id: string };
    const hiddenInviteRes = await app.request(`/v1/channels/${hiddenChannel.id}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({}),
    });
    expect(hiddenInviteRes.status).toBe(403);
    expect(((await hiddenInviteRes.json()) as { code: string }).code).toBe('MISSING_ACCESS');

    // 3) Private thread empty PATCH leak, non-owner applied_tags overwrite, and non-member add/remove block
    const privRes = await app.request(`/v1/channels/${baseText.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'secret-r1', type: ChannelTypes.PRIVATE_THREAD, invitable: true }),
    });
    const privThread = (await privRes.json()) as { id: string };
    const emptyPatchRes = await app.request(`/v1/channels/${privThread.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({}),
    });
    expect(emptyPatchRes.status).toBe(403);
    expect(((await emptyPatchRes.json()) as { code: string }).code).toBe('MISSING_ACCESS');

    const nonMemberAdd = await app.request(`/v1/channels/${privThread.id}/thread-members/${third.userId}`, {
      method: 'PUT',
      headers: { Authorization: member.token },
    });
    expect(nonMemberAdd.status).toBe(403);

    const forumRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'r1-forum', type: ChannelTypes.GUILD_FORUM }),
    });
    const forum = (await forumRes.json()) as { id: string };
    const tag1Res = await app.request(`/v1/channels/${forum.id}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'tag1' }),
    });
    const tagId = ((await tag1Res.json()) as { available_tags: Array<{ id: string }> }).available_tags[0]!.id;
    const postRes = await app.request(`/v1/channels/${forum.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ name: 'member post', message: { content: 'hi' } }),
    });
    const post = (await postRes.json()) as { id: string };
    const thirdTagPatch = await app.request(`/v1/channels/${post.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: third.token },
      body: JSON.stringify({ applied_tags: [tagId] }),
    });
    expect(thirdTagPatch.status).toBe(403);

    // 4) updateChannel parent_id validation
    const catRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Valid Cat', type: ChannelTypes.GUILD_CATEGORY }),
    });
    const validCat = (await catRes.json()) as { id: string };

    expect(
      (
        await app.request(`/v1/channels/${baseText.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: owner.token },
          body: JSON.stringify({ parent_id: '999999999999999999' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/v1/channels/${baseText.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: owner.token },
          body: JSON.stringify({ parent_id: hiddenChannel.id }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(`/v1/channels/${baseText.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: owner.token },
          body: JSON.stringify({ parent_id: otherCat.id }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(`/v1/channels/${validCat.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: owner.token },
          body: JSON.stringify({ parent_id: validCat.id }),
        })
      ).status,
    ).toBe(400);

    // 5) updateRole position hierarchy enforcement
    const lowRoleRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Low', permissions: '0' }),
    });
    const lowRole = (await lowRoleRes.json()) as { id: string; position: number };
    const mgrRoleRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Mgr', permissions: PermissionBits.MANAGE_ROLES.toString() }),
    });
    const mgrRole = (await mgrRoleRes.json()) as { id: string; position: number };
    await app.request(`/v1/guilds/${guild.id}/members/${member.userId}/roles/${mgrRole.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    const elevatePosRes = await app.request(`/v1/guilds/${guild.id}/roles/${lowRole.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({ position: mgrRole.position }),
    });
    expect(elevatePosRes.status).toBe(403);

    // 6) Neutral EventBus payloads for DM/Group DM & threads
    const dmRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ recipient_id: member.userId }),
    });
    const dm = (await dmRes.json()) as { id: string; recipients: Array<{ id: string }> };
    expect(dm.recipients.map((r) => r.id)).toEqual([member.userId]);
    const dmEvent = events.find((e) => e.type === 'CHANNEL_CREATE' && e.payload.id === dm.id);
    expect(dmEvent).toBeDefined();
    expect(((dmEvent!.payload.recipients as Array<{ id: string }>) ?? []).map((r) => r.id).sort()).toEqual(
      [owner.userId, member.userId].sort(),
    );

    const threadCreateEvent = events.find((e) => e.type === 'THREAD_CREATE' && e.payload.id === post.id);
    expect(threadCreateEvent).toBeDefined();
    expect(threadCreateEvent!.payload.member).toBeUndefined();

    // 7) deleteInvite authorization for non-guild (GROUP_DM) invites
    const gdmRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ recipients: [member.userId, third.userId] }),
    });
    const gdm = (await gdmRes.json()) as { id: string };
    const gdmInviteCode = 'gdmtest1';
    db.sqlite
      .query('INSERT INTO invites (code, type, guild_id, channel_id, inviter_id) VALUES (?, 1, NULL, ?, ?)')
      .run(gdmInviteCode, gdm.id, owner.userId);
    const outsiderDelInv = await app.request(`/v1/invites/${gdmInviteCode}`, {
      method: 'DELETE',
      headers: { Authorization: outsider.token },
    });
    expect(outsiderDelInv.status).toBe(403);
    const recipientDelInv = await app.request(`/v1/invites/${gdmInviteCode}`, {
      method: 'DELETE',
      headers: { Authorization: member.token },
    });
    expect(recipientDelInv.status).toBe(204);
  });

  test('Phase 1: guild vanity URL CRUD, 409 conflict, invite resolution, and forum post-data', async () => {
    const { app } = createHarness();
    const owner = await registerUser(app, 'vanityowner');
    const otherOwner = await registerUser(app, 'vanityother');
    const joiner = await registerUser(app, 'vanityjoiner');

    const g1 = (await (
      await app.request('/v1/guilds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: owner.token },
        body: JSON.stringify({ name: 'Vanity Guild 1' }),
      })
    ).json()) as { id: string; system_channel_id: string | null };

    const g2 = (await (
      await app.request('/v1/guilds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: otherOwner.token },
        body: JSON.stringify({ name: 'Vanity Guild 2' }),
      })
    ).json()) as { id: string };

    const textCh = (await (
      await app.request(`/v1/guilds/${g1.id}/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: owner.token },
        body: JSON.stringify({ name: 'welcome', type: ChannelTypes.GUILD_TEXT }),
      })
    ).json()) as { id: string };

    // Initial GET returns { code: null, uses: 0 }
    const initGet = await app.request(`/v1/guilds/${g1.id}/vanity-url`, {
      headers: { Authorization: owner.token },
    });
    expect(initGet.status).toBe(200);
    expect(await initGet.json()).toEqual({ code: null, uses: 0 });

    // Non-member cannot GET/PATCH vanity URL
    const nonMemberPatch = await app.request(`/v1/guilds/${g1.id}/vanity-url`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: joiner.token },
      body: JSON.stringify({ code: 'hack-attempt' }),
    });
    expect(nonMemberPatch.status).toBe(403);

    // Owner sets vanity URL
    const setRes = await app.request(`/v1/guilds/${g1.id}/vanity-url`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ code: 'cool-guild' }),
    });
    expect(setRes.status).toBe(200);
    expect(await setRes.json()).toEqual({ code: 'cool-guild', uses: 0 });

    // Duplicate vanity code on another guild returns 409
    const dupRes = await app.request(`/v1/guilds/${g2.id}/vanity-url`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: otherOwner.token },
      body: JSON.stringify({ code: 'cool-guild' }),
    });
    expect(dupRes.status).toBe(409);

    // Resolve vanity invite via GET /invites/:code
    const getInvRes = await app.request('/v1/invites/cool-guild');
    expect(getInvRes.status).toBe(200);
    const invJson = (await getInvRes.json()) as {
      code: string;
      guild: { id: string; name: string };
      channel: { id: string; name: string } | null;
    };
    expect(invJson.code).toBe('cool-guild');
    expect(invJson.guild.id).toBe(g1.id);
    expect(invJson.channel?.id).toBe(g1.system_channel_id ?? textCh.id);

    // Join via POST /invites/:code
    const joinRes = await app.request('/v1/invites/cool-guild', {
      method: 'POST',
      headers: { Authorization: joiner.token },
    });
    expect(joinRes.status).toBe(200);

    // Joiner is now a member of g1, but lacks MANAGE_GUILD
    const memberVanityGet = await app.request(`/v1/guilds/${g1.id}/vanity-url`, {
      headers: { Authorization: joiner.token },
    });
    expect(memberVanityGet.status).toBe(403);

    // Forum post-data: create forum + post, check starter_message and message_count
    const forumRes = await app.request(`/v1/guilds/${g1.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'forum-help', type: ChannelTypes.GUILD_FORUM }),
    });
    const forum = (await forumRes.json()) as { id: string };
    const postRes = await app.request(`/v1/channels/${forum.id}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'First post', message: { content: 'Starter body' } }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { id: string };

    const postDataRes = await app.request(`/v1/channels/${post.id}/post-data`, {
      headers: { Authorization: joiner.token },
    });
    expect(postDataRes.status).toBe(200);
    const postData = (await postDataRes.json()) as {
      starter_message: { id: string; content: string } | null;
      message_count: number;
    };
    expect(postData.starter_message?.content).toBe('Starter body');
    expect(postData.message_count).toBe(1);

    // Non-member cannot read post-data
    const outsiderPostData = await app.request(`/v1/channels/${post.id}/post-data`, {
      headers: { Authorization: otherOwner.token },
    });
    expect(outsiderPostData.status).toBe(403);

    // Delete vanity URL
    const delRes = await app.request(`/v1/guilds/${g1.id}/vanity-url`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(delRes.status).toBe(204);

    const afterDelInv = await app.request('/v1/invites/cool-guild');
    expect(afterDelInv.status).toBe(404);
  });

  test('supports Fluxer client route/method counterparts (PATCH roles, DELETE hoist-positions, GET slowmode, POST post-data, bulk messages, crosspost, attachment abort, preload-messages, entrance-sound)', async () => {
    const { app } = createHarness();
    const owner = await registerUser(app, 'route_owner');
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Routes Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; name: string }> };
    const channelId = guild.channels.find((c) => c.name === 'general')!.id;

    // Create two roles and reorder via PATCH /v1/guilds/:guild_id/roles
    const r1Res = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Alpha' }),
    });
    const r2Res = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Beta' }),
    });
    const r1 = (await r1Res.json()) as { id: string };
    const r2 = (await r2Res.json()) as { id: string };

    const patchRolesRes = await app.request(`/v1/guilds/${guild.id}/roles`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify([
        { id: r1.id, position: 5 },
        { id: r2.id, position: 2 },
      ]),
    });
    expect(patchRolesRes.status).toBe(200);
    const reorderedRoles = (await patchRolesRes.json()) as Array<{ id: string; position: number }>;
    expect(reorderedRoles.find((r) => r.id === r1.id)?.position).toBe(5);
    expect(reorderedRoles.find((r) => r.id === r2.id)?.position).toBe(2);

    const delHoistRes = await app.request(`/v1/guilds/${guild.id}/roles/hoist-positions`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(delHoistRes.status).toBe(204);

    const setHoistRes = await app.request(`/v1/guilds/${guild.id}/roles/hoist-positions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify([{ id: r1.id, hoist_position: 7 }]),
    });
    expect(setHoistRes.status).toBe(204);
    const hoistOf = async (id: string) => {
      const roles = (await (
        await app.request(`/v1/guilds/${guild.id}/roles`, { headers: { Authorization: owner.token } })
      ).json()) as Array<{ id: string; position: number; hoist_position: number | null }>;
      return roles.find((r) => r.id === id);
    };
    expect(await hoistOf(r1.id)).toMatchObject({ position: 5, hoist_position: 7 });
    await app.request(`/v1/guilds/${guild.id}/roles/hoist-positions`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(await hoistOf(r1.id)).toMatchObject({ position: 5, hoist_position: null });

    // Role member counts cover every role except @everyone
    await app.request(`/v1/guilds/${guild.id}/members/${owner.userId}/roles/${r1.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    const countsRes = await app.request(`/v1/guilds/${guild.id}/roles/member-counts`, {
      headers: { Authorization: owner.token },
    });
    expect(countsRes.status).toBe(200);
    expect(await countsRes.json()).toEqual({ [r1.id]: 1, [r2.id]: 0 });

    // GET slowmode & POST post-data
    const slowRes = await app.request(`/v1/channels/${channelId}/slowmode`, {
      headers: { Authorization: owner.token },
    });
    expect(slowRes.status).toBe(200);
    expect(((await slowRes.json()) as { rate_limit_per_user: number }).rate_limit_per_user).toBe(0);

    const postDataRes = await app.request(`/v1/channels/${channelId}/post-data`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ thread_ids: [channelId] }),
    });
    expect(postDataRes.status).toBe(200);

    // Send a message, then test bulk messages, crosspost, crosspost-source
    const msgRes = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ content: 'Hello bulk' }),
    });
    const msg = (await msgRes.json()) as { id: string };

    const bulkRes = await app.request('/v1/channels/messages/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ requests: [{ channel_id: channelId, limit: 10 }] }),
    });
    expect(bulkRes.status).toBe(200);
    const bulkBody = (await bulkRes.json()) as { channels: Array<{ channel_id: string; messages: unknown[] }> };
    expect(bulkBody.channels).toHaveLength(1);
    expect(bulkBody.channels[0]?.messages.length).toBeGreaterThanOrEqual(1);

    const crosspostRes = await app.request(`/v1/channels/${channelId}/messages/${msg.id}/crosspost`, {
      method: 'POST',
      headers: { Authorization: owner.token },
    });
    expect(crosspostRes.status).toBe(400);

    const crosspostSrcRes = await app.request(`/v1/channels/${channelId}/messages/${msg.id}/crosspost-source`, {
      headers: { Authorization: owner.token },
    });
    expect(crosspostSrcRes.status).toBe(404);

    // Abort attachment, preload-messages, entrance sound PATCH & POST
    const abortRes = await app.request(`/v1/channels/${channelId}/attachments/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ uploads: [] }),
    });
    expect(abortRes.status).toBe(204);

    const preloadRes = await app.request('/v1/users/@me/preload-messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ channels: [channelId] }),
    });
    expect(preloadRes.status).toBe(200);

    const createSoundRes = await app.request('/v1/users/@me/entrance-sounds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Ding', url: 'https://example.com/ding.mp3' }),
    });
    expect(createSoundRes.status).toBe(201);
    const sound = (await createSoundRes.json()) as { id: string; name: string };

    const patchSoundRes = await app.request(`/v1/users/@me/entrance-sounds/${sound.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Chime' }),
    });
    expect(patchSoundRes.status).toBe(200);
    expect(((await patchSoundRes.json()) as { name: string }).name).toBe('Chime');

    const playSoundRes = await app.request(`/v1/voice/channels/${channelId}/entrance-sound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ sound_id: sound.id }),
    });
    expect(playSoundRes.status).toBe(204);

    const membersSearchRes = await app.request(`/v1/guilds/${guild.id}/members-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ limit: 50, offset: 0, sort_by: 'joinedAt', sort_order: 'desc' }),
    });
    expect(membersSearchRes.status).toBe(200);
    const membersSearchBody = (await membersSearchRes.json()) as {
      total_result_count: number;
      indexing: boolean;
      members: Array<{
        user_id: string;
        username: string;
        joined_at: number;
        role_ids: string[];
        supplemental: { join_source_type: number };
      }>;
    };
    expect(membersSearchBody.total_result_count).toBe(1);
    expect(membersSearchBody.indexing).toBe(false);
    expect(membersSearchBody.members).toHaveLength(1);
    expect(membersSearchBody.members[0]?.user_id).toBe(owner.userId);
    expect(typeof membersSearchBody.members[0]?.joined_at).toBe('number');
    expect(membersSearchBody.members[0]?.joined_at).toBeGreaterThan(1_700_000_000);
    expect(Array.isArray(membersSearchBody.members[0]?.role_ids)).toBe(true);
    expect(membersSearchBody.members[0]?.supplemental.join_source_type).toBe(5);

    const sessionsAliasRes = await app.request('/v1/users/@me/sessions', {
      headers: { Authorization: owner.token },
    });
    expect(sessionsAliasRes.status).toBe(200);
    const sessionsAlias = (await sessionsAliasRes.json()) as Array<{
      approx_last_used_at: string;
      current: boolean;
      client_info: { device: string } | null;
    }>;
    expect(sessionsAlias.length).toBeGreaterThanOrEqual(1);
    expect(sessionsAlias[0]?.approx_last_used_at).toContain('T');
    if (sessionsAlias[0]?.client_info) {
      expect(['mobile', 'desktop']).toContain(sessionsAlias[0].client_info.device);
    }

    const appsAliasRes = await app.request('/v1/oauth2/applications', {
      headers: { Authorization: owner.token },
    });
    expect(appsAliasRes.status).toBe(200);
    expect(Array.isArray(await appsAliasRes.json())).toBe(true);

    const meAppsRes = await app.request('/v1/users/@me/applications', {
      headers: { Authorization: owner.token },
    });
    expect(meAppsRes.status).toBe(200);
    expect(Array.isArray(await meAppsRes.json())).toBe(true);

    const mobileDeviceRes = await app.request('/v1/users/@me/mobile-devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ device_id: 'dev-1' }),
    });
    expect(mobileDeviceRes.status).toBe(200);
    expect(await mobileDeviceRes.json()).toEqual({ device_id: 'dev-1' });

    const experimentsRes = await app.request('/v1/experiments');
    expect(experimentsRes.status).toBe(200);
  });
});
