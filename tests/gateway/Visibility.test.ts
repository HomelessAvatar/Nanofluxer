// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ChannelTypes, GatewayOpcodes, PermissionBits } from '../../src/core/Constants';
import { createLiveApp, textChannelOf } from '../helpers/live';

const VIEW = PermissionBits.VIEW_CHANNEL.toString();

describe('gateway visibility', () => {
  const live = createLiveApp();
  const { call, connect } = live;
  let owner: Awaited<ReturnType<typeof live.register>>;
  let member: typeof owner;
  let friend: typeof owner;
  let guild: any;
  let lobby = '';
  let hidden = '';
  let role: any;
  let client: Awaited<ReturnType<typeof connect>>;
  let ownerClient: typeof client;

  const createChannel = async (body: object) => (await call(owner.token, 'POST', `/guilds/${guild.id}/channels`, body)).json;
  const setOverwrite = (channel: string, target: string, type: number, allow: string, deny: string) =>
    call(owner.token, 'PUT', `/channels/${channel}/permissions/${target}`, { type, allow, deny });

  beforeAll(async () => {
    owner = await live.register('visowner');
    member = await live.register('vismember');
    friend = await live.register('visfriend');
    guild = await live.createGuild(owner.token, 'Visibility');
    lobby = textChannelOf(guild);
    await live.join(owner.token, lobby, member.token);
    hidden = (await createChannel({ name: 'staff', type: 0 })).id;
    await setOverwrite(hidden, guild.id, 0, '0', VIEW);
    role = (await call(owner.token, 'POST', `/guilds/${guild.id}/roles`, { name: 'staff', permissions: '0' })).json;
    await setOverwrite(hidden, role.id, 0, VIEW, '0');
    client = await connect(member.token);
    ownerClient = await connect(owner.token);
    const ready = await client.dispatch('READY');
    expect(ready.guilds[0].channels.some((c: any) => c.id === hidden)).toBe(false);
  });
  afterAll(() => live.dispose());

  test('reordering channels does not reveal hidden ones', async () => {
    await client.reset();
    await call(owner.token, 'PATCH', `/guilds/${guild.id}/channels`, [
      { id: hidden, position: 7 },
      { id: lobby, position: 8 },
    ]);
    const bulk = await client.dispatch('CHANNEL_UPDATE_BULK');
    expect(bulk.channels.map((c: any) => c.id)).toEqual([lobby]);
    expect(JSON.stringify(await client.reset())).not.toContain(hidden);
  });

  test('a role reveals a channel with its threads and people in voice, and takes it away again', async () => {
    const thread = (await call(owner.token, 'POST', `/channels/${hidden}/threads`, { name: 'plans', type: ChannelTypes.PUBLIC_THREAD })).json;
    await client.reset();
    const path = `/guilds/${guild.id}/members/${member.user_id}/roles/${role.id}`;
    await call(owner.token, 'PUT', path);
    expect((await client.dispatch('CHANNEL_CREATE')).id).toBe(hidden);
    const sync = await client.dispatch('THREAD_LIST_SYNC');
    expect(sync.channel_ids).toEqual([hidden]);
    expect(sync.threads.map((t: any) => t.id)).toEqual([thread.id]);

    await client.reset();
    await call(owner.token, 'DELETE', path);
    expect((await client.dispatch('CHANNEL_DELETE')).id).toBe(hidden);
    await client.reset();
    await call(owner.token, 'POST', `/channels/${hidden}/messages`, { content: 'secret' });
    expect(await client.reset()).toEqual([expect.objectContaining({ op: GatewayOpcodes.HEARTBEAT_ACK })]);
  });

  test('an overwrite change shows a hidden category together with its channel', async () => {
    const category = (await createChannel({ name: 'Projects', type: ChannelTypes.GUILD_CATEGORY })).id;
    await setOverwrite(category, guild.id, 0, '0', VIEW);
    const inside = (await createChannel({ name: 'project', type: 0, parent_id: category })).id;
    await setOverwrite(inside, guild.id, 0, '0', VIEW);
    await client.reset();
    await setOverwrite(inside, member.user_id, 1, VIEW, '0');
    await client.dispatch('CHANNEL_CREATE', (c) => c.id === inside);
    expect(client.received('CHANNEL_CREATE').map((c) => c.id)).toEqual([category, inside]);

    // Deleting the channel leaves the category empty for the member, so it disappears as well.
    await client.reset();
    await call(owner.token, 'DELETE', `/channels/${inside}`);
    await client.dispatch('CHANNEL_DELETE', (c) => c.id === category);
    expect(client.received('CHANNEL_DELETE').map((c) => c.id)).toEqual([inside, category]);
  });

  test('a new or deleted hidden channel is only announced to those who can see it', async () => {
    await client.reset();
    await ownerClient.reset();
    const secret = (await createChannel({ name: 'secret', type: 0, permission_overwrites: [{ id: guild.id, type: 0, allow: '0', deny: VIEW }] })).id;
    await call(owner.token, 'DELETE', `/channels/${secret}`);
    await ownerClient.dispatch('CHANNEL_DELETE', (c) => c.id === secret);
    expect(ownerClient.received('CHANNEL_CREATE').map((c) => c.id)).toEqual([secret]);
    expect(JSON.stringify(await client.reset())).not.toContain(secret);
  });

  test('invite codes only reach people who manage the channel', async () => {
    await client.reset();
    const { code } = (await call(owner.token, 'POST', `/channels/${lobby}/invites`, { unique: true })).json;
    await call(owner.token, 'DELETE', `/invites/${code}`);
    await ownerClient.dispatch('INVITE_CREATE', (i) => i.code === code);
    await ownerClient.dispatch('INVITE_DELETE', (i) => i.code === code);
    expect(JSON.stringify(await client.reset())).not.toContain(code);
  });

  test('voice in a hidden channel stays hidden, including when someone leaves or moves out', async () => {
    const state = (channelId: string | null) =>
      live.bus.emit('VOICE_STATE_UPDATE', { user_id: owner.user_id, guild_id: guild.id, channel_id: channelId, session_id: 's1' } as never);
    await client.reset();
    state(hidden);
    state(null);
    expect(client.received('VOICE_STATE_UPDATE')).toEqual([]);
    expect(JSON.stringify(await client.reset())).not.toContain('VOICE_STATE_UPDATE');

    state(lobby);
    state(hidden);
    state(null);
    await client.dispatch('VOICE_STATE_UPDATE', (v) => v.channel_id === hidden);
    expect((await client.reset()).filter((f) => f.t === 'VOICE_STATE_UPDATE').map((f) => f.d.channel_id)).toEqual([lobby, hidden]);
  });

  test('friends without a shared community see status and profile changes', async () => {
    await call(member.token, 'POST', `/users/@me/relationships/${friend.user_id}`, {});
    await call(friend.token, 'PUT', `/users/@me/relationships/${member.user_id}`, {});
    const friendClient = await connect(friend.token);
    const ready = await friendClient.dispatch('READY');
    expect(ready.presences).toEqual([expect.objectContaining({ status: 'online' })]);
    await client.dispatch('PRESENCE_UPDATE', (p) => p.user.id === friend.user_id && p.status === 'online');

    await friendClient.reset();
    await ownerClient.reset();
    expect((await call(member.token, 'PATCH', '/users/@me', { global_name: 'New Name' })).status).toBe(200);
    expect((await friendClient.dispatch('PRESENCE_UPDATE')).user.global_name).toBe('New Name');
    const update = await ownerClient.dispatch('GUILD_MEMBER_UPDATE');
    expect(update).toMatchObject({ guild_id: guild.id, user: { id: member.user_id, global_name: 'New Name' } });

    // Going invisible looks exactly like going offline.
    await friendClient.reset();
    client.send(GatewayOpcodes.PRESENCE_UPDATE, { status: 'invisible', custom_status: { text: 'still here' } });
    expect(await friendClient.dispatch('PRESENCE_UPDATE')).toMatchObject({ status: 'offline', custom_status: null });
  });

  test('ignored events are dropped unless they mention the user', async () => {
    const quiet = await connect(member.token, { ignored_events: ['MESSAGE_CREATE', 'TYPING_START'] });
    await quiet.dispatch('READY');
    await call(owner.token, 'POST', `/channels/${lobby}/messages`, { content: 'nothing special' });
    await call(owner.token, 'POST', `/channels/${lobby}/messages`, { content: `hey <@${member.user_id}>` });
    await quiet.dispatch('MESSAGE_CREATE');
    expect(quiet.received('MESSAGE_CREATE').map((m) => m.content)).toEqual([`hey <@${member.user_id}>`]);
    expect(await (await connect(member.token, { ignored_events: 'MESSAGE_CREATE' })).closed()).toBe(4002);
  });

  test('the full member list arrives in chunks, for bots and moderators only', async () => {
    live.db.writeTransaction(() => {
      for (let i = 0; i < 1100; i += 1) {
        live.db.sqlite.query('INSERT INTO users (id, username, discriminator) VALUES (?, ?, ?)').run(`9${i}`, `crowd${i}`, '0000');
        live.db.sqlite.query('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)').run(guild.id, `9${i}`);
      }
    });
    const request = { guild_id: guild.id, query: '', limit: 0, presences: true, nonce: 'n1' };
    ownerClient.send(GatewayOpcodes.REQUEST_GUILD_MEMBERS, request);
    await ownerClient.dispatch('GUILD_MEMBERS_CHUNK', (c) => c.chunk_index === 1);
    const chunks = ownerClient.received('GUILD_MEMBERS_CHUNK');
    expect(chunks.map((c) => [c.members.length, c.chunk_count, c.nonce])).toEqual([[1000, 2, 'n1'], [102, 2, 'n1']]);
    expect(chunks.flatMap((c) => c.presences).some((p: any) => p.user.id === owner.user_id)).toBe(true);

    client.send(GatewayOpcodes.REQUEST_GUILD_MEMBERS, request);
    expect((await client.dispatch('GUILD_MEMBERS_CHUNK')).members).toHaveLength(100);
  });
});
