// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import {
  APIErrorCodes,
  ChannelOverwriteTypes,
  ChannelTypes,
  MessageTypes,
  PermissionBits,
} from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { GuildService } from '../../src/guild/GuildService';
import { MessageService } from '../../src/message/MessageService';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus, type DomainEvent } from '../../src/runtime/EventBus';
import { SearchService } from '../../src/search/SearchService';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  events: DomainEvent[];
  snowflakes: SnowflakeGenerator;
  guildService: GuildService;
  messageService: MessageService;
  searchService: SearchService;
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
  const guildService = new GuildService({ db, snowflakes, bus });
  const messageService = new MessageService({ db, snowflakes, store, bus });
  const searchService = new SearchService({ db });
  const app = createHttpApp({
    config,
    db,
    snowflakes,
    store,
    bus,
    guildService,
    messageService,
    searchService,
  });
  const harness = {
    db,
    store,
    bus,
    events,
    snowflakes,
    guildService,
    messageService,
    searchService,
    app,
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

async function createGuildWithMember(
  app: ReturnType<typeof createHttpApp>,
  ownerToken: string,
  memberToken: string,
  guildName = 'Test Guild',
): Promise<{ guildId: string; generalChannelId: string }> {
  const guildRes = await app.request('/v1/guilds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({ name: guildName }),
  });
  expect(guildRes.status).toBe(200);
  const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number; name: string }> };
  const general = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!;

  const inviteRes = await app.request(`/v1/channels/${general.id}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ownerToken },
    body: JSON.stringify({}),
  });
  expect(inviteRes.status).toBe(200);
  const invite = (await inviteRes.json()) as { code: string };

  const acceptRes = await app.request(`/v1/invites/${invite.code}`, {
    method: 'POST',
    headers: { Authorization: memberToken },
  });
  expect(acceptRes.status).toBe(200);

  return { guildId: guild.id, generalChannelId: general.id };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
});

describe('Messaging, Unicode Reactions, Read States & FTS5 Search', () => {
  test('sends, replies, edits, deletes messages, and enforces permissions', async () => {
    const { app, events, db } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const { guildId, generalChannelId } = await createGuildWithMember(app, alice.token, bob.token);

    // Reject empty message
    const emptyRes = await app.request(`/v1/channels/${generalChannelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: '   ' }),
    });
    expect(emptyRes.status).toBe(400);
    const emptyErr = (await emptyRes.json()) as { code: string };
    expect(emptyErr.code).toBe(APIErrorCodes.CANNOT_SEND_EMPTY_MESSAGE);

    // Alice sends first message
    const m1Res = await app.request(`/v1/channels/${generalChannelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'Hello Nanofluxer!' }),
    });
    expect(m1Res.status).toBe(200);
    const m1 = (await m1Res.json()) as Record<string, any>;
    expect(m1.content).toBe('Hello Nanofluxer!');
    expect(m1.channel_id).toBe(generalChannelId);
    expect(m1.guild_id).toBe(guildId);
    expect(m1.author.id).toBe(alice.userId);
    expect(m1.type).toBe(MessageTypes.DEFAULT);
    expect(m1.pinned).toBe(false);
    expect(events.some((e) => e.type === 'MESSAGE_CREATE' && e.payload.id === m1.id)).toBe(true);

    // Channel last_message_id updated
    const channelRow = db.sqlite.query('SELECT last_message_id FROM channels WHERE id = ?').get(generalChannelId) as {
      last_message_id: string | null;
    };
    expect(channelRow.last_message_id).toBe(m1.id);

    // Bob replies to m1
    const replyRes = await app.request(`/v1/channels/${generalChannelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({
        content: 'Hi Alice!',
        message_reference: { message_id: m1.id },
      }),
    });
    expect(replyRes.status).toBe(200);
    const reply = (await replyRes.json()) as Record<string, any>;
    expect(reply.type).toBe(MessageTypes.REPLY);
    expect(reply.message_reference?.message_id).toBe(m1.id);
    expect(reply.referenced_message?.id).toBe(m1.id);
    expect(reply.referenced_message?.content).toBe('Hello Nanofluxer!');

    // Alice cannot edit Bob's message content
    const badEditRes = await app.request(`/v1/channels/${generalChannelId}/messages/${reply.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'Hijacked' }),
    });
    expect(badEditRes.status).toBe(403);
    const badEditErr = (await badEditRes.json()) as { code: string };
    expect(badEditErr.code).toBe(APIErrorCodes.CANNOT_EDIT_OTHER_USER_MESSAGE);

    // Bob edits his own message
    const editRes = await app.request(`/v1/channels/${generalChannelId}/messages/${reply.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'Hi Alice, edited!' }),
    });
    expect(editRes.status).toBe(200);
    const edited = (await editRes.json()) as Record<string, any>;
    expect(edited.content).toBe('Hi Alice, edited!');
    expect(edited.edited_timestamp).toBeTruthy();
    expect(events.some((e) => e.type === 'MESSAGE_UPDATE' && e.payload.id === reply.id)).toBe(true);

    // Bob cannot delete Alice's message
    const badDelRes = await app.request(`/v1/channels/${generalChannelId}/messages/${m1.id}`, {
      method: 'DELETE',
      headers: { Authorization: bob.token },
    });
    expect(badDelRes.status).toBe(403);

    // Alice (owner) can delete Bob's message
    const delRes = await app.request(`/v1/channels/${generalChannelId}/messages/${reply.id}`, {
      method: 'DELETE',
      headers: { Authorization: alice.token },
    });
    expect(delRes.status).toBe(204);
    expect(events.some((e) => e.type === 'MESSAGE_DELETE' && e.payload.id === reply.id)).toBe(true);

    const getDeleted = await app.request(`/v1/channels/${generalChannelId}/messages/${reply.id}`, {
      headers: { Authorization: alice.token },
    });
    expect(getDeleted.status).toBe(404);
  });

  test('supports Snowflake cursor pagination (before, after, around, limit)', async () => {
    const { app } = createHarness();
    const alice = await registerUser(app, 'alice');
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Pagination Guild' }),
    });
    const guild = (await guildRes.json()) as { channels: Array<{ id: string; type: number }> };
    const channelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    const sent: Array<{ id: string; content: string }> = [];
    for (let i = 1; i <= 6; i++) {
      const res = await app.request(`/v1/channels/${channelId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: alice.token },
        body: JSON.stringify({ content: `msg-${i}` }),
      });
      expect(res.status).toBe(200);
      sent.push((await res.json()) as { id: string; content: string });
    }

    // Default newest first with limit=2 -> [msg-6, msg-5]
    const page1Res = await app.request(`/v1/channels/${channelId}/messages?limit=2`, {
      headers: { Authorization: alice.token },
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as Array<{ id: string; content: string }>;
    expect(page1.map((m) => m.content)).toEqual(['msg-6', 'msg-5']);

    // before=msg-5 -> [msg-4, msg-3]
    const beforeRes = await app.request(
      `/v1/channels/${channelId}/messages?before=${sent[4]!.id}&limit=2`,
      { headers: { Authorization: alice.token } },
    );
    expect(beforeRes.status).toBe(200);
    const before = (await beforeRes.json()) as Array<{ id: string; content: string }>;
    expect(before.map((m) => m.content)).toEqual(['msg-4', 'msg-3']);

    // after=msg-2 -> [msg-4, msg-3] (immediately after msg-2, returned newest-first)
    const afterRes = await app.request(
      `/v1/channels/${channelId}/messages?after=${sent[1]!.id}&limit=2`,
      { headers: { Authorization: alice.token } },
    );
    expect(afterRes.status).toBe(200);
    const after = (await afterRes.json()) as Array<{ id: string; content: string }>;
    expect(after.map((m) => m.content)).toEqual(['msg-4', 'msg-3']);

    // around=msg-3&limit=3 -> [msg-4, msg-3, msg-2]
    const aroundRes = await app.request(
      `/v1/channels/${channelId}/messages?around=${sent[2]!.id}&limit=3`,
      { headers: { Authorization: alice.token } },
    );
    expect(aroundRes.status).toBe(200);
    const around = (await aroundRes.json()) as Array<{ id: string; content: string }>;
    expect(around.map((m) => m.content)).toEqual(['msg-4', 'msg-3', 'msg-2']);
  });

  test('enforces slowmode rate limits for normal members and bypasses for moderators', async () => {
    const { app } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const { guildId } = await createGuildWithMember(app, alice.token, bob.token);

    const slowRes = await app.request(`/v1/guilds/${guildId}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        name: 'slow-chat',
        type: ChannelTypes.GUILD_TEXT,
        rate_limit_per_user: 10,
      }),
    });
    expect(slowRes.status).toBe(200);
    const slowChannel = (await slowRes.json()) as { id: string };

    // Bob's 1st message succeeds
    const first = await app.request(`/v1/channels/${slowChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'first' }),
    });
    expect(first.status).toBe(200);

    // Bob's 2nd immediate message is rate limited by slowmode
    const second = await app.request(`/v1/channels/${slowChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'second' }),
    });
    expect(second.status).toBe(429);
    const rateErr = (await second.json()) as { code: string; retry_after: number };
    expect(rateErr.code).toBe(APIErrorCodes.SLOWMODE_RATE_LIMITED);
    expect(rateErr.retry_after).toBeGreaterThan(0);

    // Owner/moderator bypasses slowmode
    const owner1 = await app.request(`/v1/channels/${slowChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'mod 1' }),
    });
    const owner2 = await app.request(`/v1/channels/${slowChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'mod 2' }),
    });
    expect(owner1.status).toBe(200);
    expect(owner2.status).toBe(200);
  });

  test('adds, toggles, lists, and removes Unicode reactions, pins, typing, and read states', async () => {
    const { app, events, messageService, store } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const { generalChannelId } = await createGuildWithMember(app, alice.token, bob.token);

    const msgRes = await app.request(`/v1/channels/${generalChannelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'React to me!' }),
    });
    const msg = (await msgRes.json()) as { id: string };

    // Add Unicode reaction 👍
    const encodedThumb = encodeURIComponent('👍');
    const addAlice = await app.request(
      `/v1/channels/${generalChannelId}/messages/${msg.id}/reactions/${encodedThumb}/@me`,
      { method: 'PUT', headers: { Authorization: alice.token } },
    );
    expect(addAlice.status).toBe(204);
    expect(events.some((e) => e.type === 'MESSAGE_REACTION_ADD' && e.payload.emoji.name === '👍')).toBe(true);

    // Second user adds same reaction
    const addBob = await app.request(
      `/v1/channels/${generalChannelId}/messages/${msg.id}/reactions/${encodedThumb}/@me`,
      { method: 'PUT', headers: { Authorization: bob.token } },
    );
    expect(addBob.status).toBe(204);

    // Invalid emoji rejected
    const badEmoji = await app.request(
      `/v1/channels/${generalChannelId}/messages/${msg.id}/reactions/not_an_emoji/@me`,
      { method: 'PUT', headers: { Authorization: alice.token } },
    );
    expect(badEmoji.status).toBe(400);

    // Fetch message shows count=2 and me=true
    const fetchedMsgRes = await app.request(`/v1/channels/${generalChannelId}/messages/${msg.id}`, {
      headers: { Authorization: bob.token },
    });
    const fetchedMsg = (await fetchedMsgRes.json()) as {
      reactions: Array<{ emoji: { id: string | null; name: string }; count: number; me: boolean }>;
    };
    expect(fetchedMsg.reactions).toEqual([{ emoji: { id: null, name: '👍' }, count: 2, me: true }]);

    // List reaction users
    const usersRes = await app.request(
      `/v1/channels/${generalChannelId}/messages/${msg.id}/reactions/${encodedThumb}`,
      { headers: { Authorization: alice.token } },
    );
    expect(usersRes.status).toBe(200);
    const reactionUsers = (await usersRes.json()) as Array<{ id: string }>;
    expect(reactionUsers.map((u) => u.id)).toEqual([alice.userId, bob.userId]);

    // Remove own reaction
    const remBob = await app.request(
      `/v1/channels/${generalChannelId}/messages/${msg.id}/reactions/${encodedThumb}/@me`,
      { method: 'DELETE', headers: { Authorization: bob.token } },
    );
    expect(remBob.status).toBe(204);
    expect(events.some((e) => e.type === 'MESSAGE_REACTION_REMOVE' && e.payload.user_id === bob.userId)).toBe(true);

    // MessageService.toggleReaction toggles on & off
    const toggleOn = messageService.toggleReaction(bob.userId, generalChannelId, msg.id, '🎉');
    expect(toggleOn.added).toBe(true);
    const toggleOff = messageService.toggleReaction(bob.userId, generalChannelId, msg.id, '🎉');
    expect(toggleOff.added).toBe(false);

    // Pin & list pins & unpin
    const pinRes = await app.request(`/v1/channels/${generalChannelId}/pins/${msg.id}`, {
      method: 'PUT',
      headers: { Authorization: alice.token },
    });
    expect(pinRes.status).toBe(204);
    expect(events.some((e) => e.type === 'CHANNEL_PINS_UPDATE' && e.payload.channel_id === generalChannelId)).toBe(
      true,
    );

    const pinsListRes = await app.request(`/v1/channels/${generalChannelId}/messages/pins`, {
      headers: { Authorization: bob.token },
    });
    expect(pinsListRes.status).toBe(200);
    const pinsList = (await pinsListRes.json()) as { items: Array<{ message: { id: string } }>; has_more: boolean };
    expect(pinsList.items.map((p) => p.message.id)).toEqual([msg.id]);

    const unpinRes = await app.request(`/v1/channels/${generalChannelId}/pins/${msg.id}`, {
      method: 'DELETE',
      headers: { Authorization: alice.token },
    });
    expect(unpinRes.status).toBe(204);

    // Typing indicator
    const typingRes = await app.request(`/v1/channels/${generalChannelId}/typing`, {
      method: 'POST',
      headers: { Authorization: bob.token },
    });
    expect(typingRes.status).toBe(204);
    expect(store.getTypingUsers(generalChannelId).some((t) => t.userId === bob.userId)).toBe(true);
    expect(events.some((e) => e.type === 'TYPING_START' && e.payload.user_id === bob.userId)).toBe(true);

    // Read state ack (single + bulk + list)
    const ackRes = await app.request(`/v1/channels/${generalChannelId}/messages/${msg.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ mention_count: 0 }),
    });
    expect(ackRes.status).toBe(204);
    expect(
      events.some(
        (e) =>
          e.type === 'READ_STATE_UPDATE' &&
          e.payload.user_id === bob.userId &&
          e.payload.last_message_id === msg.id,
      ),
    ).toBe(true);

    const readStatesRes = await app.request('/v1/users/@me/read-states', {
      headers: { Authorization: bob.token },
    });
    expect(readStatesRes.status).toBe(200);
    const readStates = (await readStatesRes.json()) as Array<{ id: string; last_message_id: string | null }>;
    expect(readStates.some((rs) => rs.id === generalChannelId && rs.last_message_id === msg.id)).toBe(true);

    const ackMultiRes = await app.request('/v1/read-states/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        read_states: [{ channel_id: generalChannelId, message_id: msg.id, mention_count: 1, manual: true }],
      }),
    });
    expect(ackMultiRes.status).toBe(200);
    const ackMulti = (await ackMultiRes.json()) as {
      read_states: Array<{ id: string; last_message_id: string; mention_count: number }>;
    };
    expect(ackMulti.read_states[0]?.mention_count).toBe(1);
  });

  test('Review Focus #3: FTS5 search sanitizes operators/punctuation and strictly filters by VIEW_CHANNEL & READ_MESSAGE_HISTORY', async () => {
    const { app, searchService } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const charlie = await registerUser(app, 'charlie');
    const { guildId, generalChannelId } = await createGuildWithMember(app, alice.token, bob.token);

    // Create a hidden channel where @everyone has VIEW_CHANNEL denied
    const secretChanRes = await app.request(`/v1/guilds/${guildId}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        name: 'top-secret',
        type: ChannelTypes.GUILD_TEXT,
        permission_overwrites: [
          { id: guildId, type: ChannelOverwriteTypes.ROLE, allow: '0', deny: PermissionBits.VIEW_CHANNEL.toString() },
        ],
      }),
    });
    expect(secretChanRes.status).toBe(200);
    const secretChannel = (await secretChanRes.json()) as { id: string };

    // Create a channel where @everyone can VIEW_CHANNEL but lacks READ_MESSAGE_HISTORY
    const noHistoryRes = await app.request(`/v1/guilds/${guildId}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        name: 'no-history',
        type: ChannelTypes.GUILD_TEXT,
        permission_overwrites: [
          {
            id: guildId,
            type: ChannelOverwriteTypes.ROLE,
            allow: PermissionBits.VIEW_CHANNEL.toString(),
            deny: PermissionBits.READ_MESSAGE_HISTORY.toString(),
          },
        ],
      }),
    });
    expect(noHistoryRes.status).toBe(200);
    const noHistoryChannel = (await noHistoryRes.json()) as { id: string };

    // Send messages containing the tricky FTS5 string `"foo:bar*" OR NOT (` in all 3 channels
    const trickyText = 'Payload "foo:bar*" OR NOT ( detected';
    const pubMsgRes = await app.request(`/v1/channels/${generalChannelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: trickyText }),
    });
    expect(pubMsgRes.status).toBe(200);
    const pubMsg = (await pubMsgRes.json()) as { id: string };

    await app.request(`/v1/channels/${secretChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: trickyText }),
    });
    await app.request(`/v1/channels/${noHistoryChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: trickyText }),
    });

    // Also create a DM between Alice and Charlie with the same text
    const dmRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: charlie.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };
    await app.request(`/v1/channels/${dm.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: trickyText }),
    });

    // Bob searches with `"foo:bar*" OR NOT (` across the guild
    const searchRes = await app.request('/v1/search/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({
        context_guild_id: guildId,
        content: '"foo:bar*" OR NOT (',
      }),
    });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      messages: Array<{ id: string; channel_id: string }>;
      channels: Array<{ id: string }>;
      total: number;
    };
    // Must ONLY return the message from generalChannelId, NOT secretChannel, noHistoryChannel, or DM!
    expect(searchBody.total).toBe(1);
    expect(searchBody.messages.map((m) => m.id)).toEqual([pubMsg.id]);
    expect(searchBody.messages.map((m) => m.channel_id)).toEqual([generalChannelId]);

    // Hostile FTS5 syntax injection queries must ALL return 200 without throwing
    const hostileQueries = [
      '"foo:bar*" OR NOT (',
      '((( ))) AND OR NOT NEAR(foo, bar)',
      'content:Payload ^foo* +bar -baz {content} : Payload',
      '""""""',
      'hello\u0000world',
      '(((',
    ];
    for (const q of hostileQueries) {
      const res = await app.request('/v1/search/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: bob.token },
        body: JSON.stringify({
          context_guild_id: guildId,
          content: q,
        }),
      });
      expect(res.status).toBe(200);
      const parsed = (await res.json()) as { messages: unknown[]; total: number };
      expect(Array.isArray(parsed.messages)).toBe(true);
    }

    // Bob searching directly on secretChannel returns 403 Missing Access
    const directSecretRes = await app.request('/v1/search/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({
        context_channel_id: secretChannel.id,
        content: 'Payload',
      }),
    });
    expect(directSecretRes.status).toBe(403);

    // Charlie (not a guild member) searching across all scopes gets only his DM, never guild messages
    const charlieRes = searchService.searchMessages({
      userId: charlie.userId,
      scope: 'all',
      content: 'foo:bar*',
    });
    expect(charlieRes.total).toBe(1);
    expect(charlieRes.messages[0]?.channel_id).toBe(dm.id);
  });

  test('supports DM messaging, thread message count + lock enforcement, FTS5 edit/delete sync, and private thread search filtering', async () => {
    const { app, searchService } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const charlie = await registerUser(app, 'charlie');
    const { guildId, generalChannelId } = await createGuildWithMember(app, alice.token, bob.token);

    // DM between Alice and Bob
    const dmRes = await app.request('/v1/users/@me/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ recipient_id: bob.userId }),
    });
    expect(dmRes.status).toBe(200);
    const dm = (await dmRes.json()) as { id: string };

    const dmMsgRes = await app.request(`/v1/channels/${dm.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'secret dm note' }),
    });
    expect(dmMsgRes.status).toBe(200);

    // Charlie cannot read Alice/Bob DM
    const charlieDmRes = await app.request(`/v1/channels/${dm.id}/messages`, {
      headers: { Authorization: charlie.token },
    });
    expect(charlieDmRes.status).toBe(403);

    // Private thread created by Alice (Bob is NOT a member)
    const privThreadRes = await app.request(`/v1/channels/${generalChannelId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'private-room', type: ChannelTypes.PRIVATE_THREAD }),
    });
    expect(privThreadRes.status).toBe(201);
    const privThread = (await privThreadRes.json()) as { id: string };

    const threadMsgRes = await app.request(`/v1/channels/${privThread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'cobalt dragon' }),
    });
    expect(threadMsgRes.status).toBe(200);

    // Public thread where Bob joins and sends, then Alice locks it
    const pubThreadRes = await app.request(`/v1/channels/${generalChannelId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'public-room', type: ChannelTypes.PUBLIC_THREAD }),
    });
    expect(pubThreadRes.status).toBe(201);
    const pubThread = (await pubThreadRes.json()) as { id: string };

    const pubThreadMsg = await app.request(`/v1/channels/${pubThread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'cobalt phoenix' }),
    });
    expect(pubThreadMsg.status).toBe(200);
    const pubMsg = (await pubThreadMsg.json()) as { id: string };

    // Lock public thread -> Bob can no longer send
    await app.request(`/v1/channels/${pubThread.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ locked: true }),
    });
    const lockedSend = await app.request(`/v1/channels/${pubThread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'blocked' }),
    });
    expect(lockedSend.status).toBe(400);
    expect(((await lockedSend.json()) as { code: string }).code).toBe(APIErrorCodes.THREAD_LOCKED);

    // Bob searches for "cobalt" -> sees pubThread message, NOT privThread message!
    const bobSearch = searchService.searchMessages({
      userId: bob.userId,
      context_guild_id: guildId,
      content: 'cobalt',
      sort_by: 'relevance',
    });
    expect(bobSearch.total).toBe(1);
    expect(bobSearch.messages[0]?.id).toBe(pubMsg.id);
    expect(bobSearch.threads?.map((t) => t.id)).toEqual([pubThread.id]);

    // Alice (thread moderator) unlocks and Bob edits, then Alice deletes -> FTS5 stays synced
    await app.request(`/v1/channels/${pubThread.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ locked: false }),
    });
    await app.request(`/v1/channels/${pubThread.id}/messages/${pubMsg.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ content: 'emerald phoenix' }),
    });
    expect(
      searchService.searchMessages({ userId: bob.userId, context_guild_id: guildId, content: 'cobalt' }).total,
    ).toBe(0);
    expect(
      searchService.searchMessages({ userId: bob.userId, context_guild_id: guildId, content: 'emerald' }).total,
    ).toBe(1);

    await app.request(`/v1/channels/${pubThread.id}/messages/${pubMsg.id}`, {
      method: 'DELETE',
      headers: { Authorization: alice.token },
    });
    expect(
      searchService.searchMessages({ userId: bob.userId, context_guild_id: guildId, content: 'emerald' }).total,
    ).toBe(0);

    // Bulk ack read states
    const bulkAckRes = await app.request('/v1/read-states/ack-bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ read_states: [{ channel_id: dm.id, message_id: pubMsg.id }] }),
    });
    expect(bulkAckRes.status).toBe(204);
  });

  test('Round 1 fixes: deduplicates parent channel across sibling thread hits and enforces channel_ids with context_channel_id', async () => {
    const { app, searchService } = createHarness();
    const alice = await registerUser(app, 'alice');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Round 1 Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as {
      id: string;
      channels: Array<{ id: string; type: number }>;
    };
    const parentChannelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    // Create a second text channel
    const otherChanRes = await app.request(`/v1/guilds/${guild.id}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'other-channel', type: ChannelTypes.GUILD_TEXT }),
    });
    expect(otherChanRes.status).toBe(200);
    const otherChannel = (await otherChanRes.json()) as { id: string };

    // Create two sibling threads under parentChannelId
    const t1Res = await app.request(`/v1/channels/${parentChannelId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'thread-one', type: ChannelTypes.PUBLIC_THREAD }),
    });
    const t2Res = await app.request(`/v1/channels/${parentChannelId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'thread-two', type: ChannelTypes.PUBLIC_THREAD }),
    });
    expect(t1Res.status).toBe(201);
    expect(t2Res.status).toBe(201);
    const t1 = (await t1Res.json()) as { id: string };
    const t2 = (await t2Res.json()) as { id: string };

    // Post matching messages in both sibling threads (none in parentChannelId)
    await app.request(`/v1/channels/${t1.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'sapphire artifact one' }),
    });
    await app.request(`/v1/channels/${t2.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'sapphire artifact two' }),
    });

    // Search guild -> both threads returned, parent channel included ONLY ONCE in channels
    const siblingSearch = searchService.searchMessages({
      userId: alice.userId,
      context_guild_id: guild.id,
      content: 'sapphire',
    });
    expect(siblingSearch.total).toBe(2);
    expect(siblingSearch.threads?.map((t) => t.id).sort()).toEqual([t1.id, t2.id].sort());
    expect(siblingSearch.channels.map((c) => c.id)).toEqual([parentChannelId]);

    // Post a message in parentChannelId and test context_channel_id + channel_ids filtering under scope: 'current'
    const parentMsgRes = await app.request(`/v1/channels/${parentChannelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'quartz beacon' }),
    });
    expect(parentMsgRes.status).toBe(200);
    const parentMsg = (await parentMsgRes.json()) as { id: string };

    const mismatchRes = await app.request('/v1/search/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        scope: 'current',
        context_channel_id: parentChannelId,
        channel_ids: [otherChannel.id],
        content: 'quartz',
      }),
    });
    expect(mismatchRes.status).toBe(200);
    const mismatchBody = (await mismatchRes.json()) as { total: number; messages: unknown[] };
    expect(mismatchBody.total).toBe(0);
    expect(mismatchBody.messages).toEqual([]);

    const matchRes = await app.request('/v1/search/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        scope: 'current',
        context_channel_id: parentChannelId,
        channel_ids: [parentChannelId],
        content: 'quartz',
      }),
    });
    expect(matchRes.status).toBe(200);
    const matchBody = (await matchRes.json()) as { total: number; messages: Array<{ id: string }> };
    expect(matchBody.total).toBe(1);
    expect(matchBody.messages.map((m) => m.id)).toEqual([parentMsg.id]);
  });

  test('allowed_mentions: {} suppresses user/role mentions and bulk-delete emits only existingIds', async () => {
    const { app, snowflakes, bus } = createHarness();
    const events: DomainEvent[] = [];
    bus.subscribe((e) => {
      events.push(e);
    });

    const alice = await registerUser(app, 'alice_m');
    const bob = await registerUser(app, 'bob_m');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Mention Guild' }),
    });
    const guild = (await guildRes.json()) as {
      id: string;
      roles: Array<{ id: string }>;
      channels: Array<{ id: string; type: number }>;
    };
    const channelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;
    const roleId = guild.roles[0]!.id;

    // 1. allowed_mentions: {} must NOT parse <@userId> or <@&roleId>
    const msgRes = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        content: `Hello <@${bob.userId}> and <@&${roleId}>`,
        allowed_mentions: {},
      }),
    });
    expect(msgRes.status).toBe(200);
    const msg = (await msgRes.json()) as { id: string; mentions: unknown[]; mention_roles: string[] };
    expect(msg.mentions).toEqual([]);
    expect(msg.mention_roles).toEqual([]);

    // 2. bulkDeleteMessages emits only existingIds (excluding non-existent IDs)
    const msg2Res = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ content: 'second' }),
    });
    const msg2 = (await msg2Res.json()) as { id: string };
    const fakeId = snowflakes.generateString();

    events.length = 0;
    const bulkRes = await app.request(`/v1/channels/${channelId}/messages/bulk-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ messages: [msg.id, msg2.id, fakeId] }),
    });
    expect(bulkRes.status).toBe(204);

    const bulkEvent = events.find((e) => e.type === 'MESSAGE_DELETE_BULK');
    expect(bulkEvent).toBeDefined();
    expect((bulkEvent!.payload.ids as string[]).sort()).toEqual([msg.id, msg2.id].sort());
    expect(bulkEvent!.payload.ids).not.toContain(fakeId);
  });
});
