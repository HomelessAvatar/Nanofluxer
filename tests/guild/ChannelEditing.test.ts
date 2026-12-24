// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ChannelTypes, PermissionBits } from '../../src/core/Constants';
import { createLiveApp, textChannelOf } from '../helpers/live';

const VIEW = PermissionBits.VIEW_CHANNEL.toString();

describe('editing channels and guilds', () => {
  const live = createLiveApp();
  const { call } = live;
  let owner: Awaited<ReturnType<typeof live.register>>;
  let manager: typeof owner;
  let guild: any;
  let lobby = '';

  const create = async (body: object) => (await call(owner.token, 'POST', `/guilds/${guild.id}/channels`, body)).json;
  const edit = (token: string, id: string, body: object) => call(token, 'PATCH', `/channels/${id}`, body);
  const order = async () =>
    ((await call(owner.token, 'GET', `/guilds/${guild.id}/channels`)).json as any[])
      .sort((a, b) => a.position - b.position)
      .map((c) => c.name);

  beforeAll(async () => {
    owner = await live.register('editowner');
    manager = await live.register('editmanager');
    guild = await live.createGuild(owner.token, 'Editing');
    lobby = textChannelOf(guild);
    await live.join(owner.token, lobby, manager.token);
    const role = (await call(owner.token, 'POST', `/guilds/${guild.id}/roles`, {
      name: 'manager',
      permissions: (PermissionBits.MANAGE_CHANNELS | PermissionBits.MANAGE_ROLES | PermissionBits.MANAGE_GUILD).toString(),
    })).json;
    await call(owner.token, 'PUT', `/guilds/${guild.id}/members/${manager.user_id}/roles/${role.id}`);
  });
  afterAll(() => live.dispose());

  test('a guild edit does not show other members the channels of the editor', async () => {
    const hidden = (await create({ name: 'owners-only', type: 0, permission_overwrites: [{ id: guild.id, type: 0, allow: '0', deny: VIEW }] })).id;
    const client = await live.connect(manager.token);
    await client.dispatch('READY');
    await client.reset();
    await call(owner.token, 'PATCH', `/guilds/${guild.id}`, { description: 'Hello' });
    const update = await client.dispatch('GUILD_UPDATE');
    expect(update).toMatchObject({ guild_id: guild.id, description: 'Hello' });
    expect(BigInt(update.permissions) & PermissionBits.ADMINISTRATOR).toBe(0n);
    expect(JSON.stringify(await client.reset())).not.toContain(hidden);
    await call(owner.token, 'DELETE', `/channels/${hidden}`);
  });

  test('forum settings and tags can be edited, and existing tags keep their id', async () => {
    const forum = await create({ name: 'ideas', type: ChannelTypes.GUILD_FORUM, available_tags: [{ name: 'Bug' }] });
    const tag = forum.available_tags[0];
    const edited = await edit(owner.token, forum.id, {
      available_tags: [{ ...tag, name: 'Issue' }, { name: 'Idea' }],
      default_forum_layout: 2,
      default_sort_order: 1,
      default_reaction_emoji: { emoji_name: '👍' },
      default_auto_archive_duration: 1440,
    });
    expect(edited.status).toBe(200);
    expect(edited.json.available_tags[0]).toMatchObject({ id: tag.id, name: 'Issue' });
    expect(edited.json).toMatchObject({
      default_forum_layout: 2,
      default_sort_order: 1,
      default_reaction_emoji: { emoji_name: '👍' },
      default_auto_archive_duration: 1440,
    });
    expect((await edit(owner.token, forum.id, { available_tags: [{ name: 'a' }, { name: 'A' }] })).status).toBe(400);
    await call(owner.token, 'DELETE', `/channels/${forum.id}`);
  });

  test('overwrites sent with a channel edit are stored but cannot grant more than the editor has', async () => {
    const stored = await edit(owner.token, lobby, { permission_overwrites: [{ id: guild.id, type: 0, allow: '0', deny: PermissionBits.SEND_MESSAGES.toString() }] });
    expect(stored.json.permission_overwrites).toEqual([{ id: guild.id, type: 0, allow: '0', deny: PermissionBits.SEND_MESSAGES.toString() }]);
    const ban = PermissionBits.BAN_MEMBERS.toString();
    expect((await edit(manager.token, lobby, { permission_overwrites: [{ id: manager.user_id, type: 1, allow: ban }] })).status).toBe(403);
    expect((await edit(manager.token, lobby, { permission_overwrites: [] })).json.permission_overwrites).toEqual([]);
  });

  test('text and announcement channels convert into each other, nothing else does', async () => {
    expect((await edit(owner.token, lobby, { type: ChannelTypes.GUILD_ANNOUNCEMENT })).json.type).toBe(ChannelTypes.GUILD_ANNOUNCEMENT);
    expect((await edit(owner.token, lobby, { type: ChannelTypes.GUILD_VOICE })).status).toBe(400);
    expect((await edit(owner.token, lobby, { type: ChannelTypes.GUILD_TEXT, nsfw: null, rate_limit_per_user: null })).status).toBe(200);
  });

  test('dragging puts a channel right behind its new neighbour and can take over category permissions', async () => {
    const category = (await create({ name: 'Cat', type: ChannelTypes.GUILD_CATEGORY, permission_overwrites: [{ id: guild.id, type: 0, allow: '0', deny: VIEW }] })).id;
    const one = (await create({ name: 'one', type: 0, parent_id: category })).id;
    await create({ name: 'two', type: 0, parent_id: category });
    const three = (await create({ name: 'three', type: 0 })).id;
    const move = (body: object[]) => call(owner.token, 'PATCH', `/guilds/${guild.id}/channels`, body);
    expect((await move([{ id: three, parent_id: category, preceding_sibling_id: one, lock_permissions: true }])).status).toBe(204);
    expect((await order()).slice(-4)).toEqual(['Cat', 'one', 'three', 'two']);
    const moved = (await call(owner.token, 'GET', `/channels/${three}`)).json;
    expect(moved.parent_id).toBe(category);
    expect(moved.permission_overwrites).toEqual([{ id: guild.id, type: 0, allow: '0', deny: VIEW }]);
    await move([{ id: three, preceding_sibling_id: null }]);
    expect((await order()).slice(-4)).toEqual(['Cat', 'three', 'one', 'two']);

    // One invalid entry leaves everything as it was.
    expect((await move([{ id: three, position: 0 }, { id: '1', position: 1 }])).status).toBe(404);
    expect((await order()).slice(-4)).toEqual(['Cat', 'three', 'one', 'two']);
  });

  test('guild settings only accept channels of the same guild', async () => {
    const other = await live.createGuild(owner.token, 'Other');
    const path = `/guilds/${guild.id}`;
    expect((await call(owner.token, 'PATCH', path, { system_channel_id: textChannelOf(other) })).status).toBe(400);
    expect((await call(owner.token, 'PATCH', path, { rules_channel_id: lobby })).status).toBe(200);
  });

  test('new roles start at the bottom', async () => {
    const role = (await call(manager.token, 'POST', `/guilds/${guild.id}/roles`, { name: 'fresh' })).json;
    expect(role.position).toBe(1);
  });

  test('archived threads can be paged', async () => {
    const ids: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      const thread = (await call(owner.token, 'POST', `/channels/${lobby}/threads`, { name, type: ChannelTypes.PUBLIC_THREAD })).json;
      await edit(owner.token, thread.id, { archived: true });
      ids.unshift(thread.id);
      await Bun.sleep(3);
    }
    const path = `/channels/${lobby}/threads/archived/public?limit=2`;
    const first = (await call(owner.token, 'GET', path)).json;
    expect(first.threads.map((t: any) => t.id)).toEqual(ids.slice(0, 2));
    expect(first.has_more).toBe(true);
    const before = encodeURIComponent(first.threads[1].thread_metadata.archive_timestamp);
    const second = (await call(owner.token, 'GET', `${path}&before=${before}`)).json;
    expect(second.threads.map((t: any) => t.id)).toEqual(ids.slice(2));
    expect(second.has_more).toBe(false);
  });

  test('only the owner hands over a group, and only to someone in it', async () => {
    const third = await live.register('editthird');
    const group = (await call(owner.token, 'POST', '/users/@me/channels', { recipients: [manager.user_id] })).json;
    expect((await edit(manager.token, group.id, { owner_id: manager.user_id })).status).toBe(403);
    expect((await edit(owner.token, group.id, { owner_id: third.user_id })).status).toBe(404);
    expect((await edit(owner.token, group.id, { owner_id: manager.user_id, name: null })).json.owner_id).toBe(manager.user_id);
  });

  test('invites report how many members are online', async () => {
    const { code } = (await call(owner.token, 'POST', `/channels/${lobby}/invites`, {})).json;
    expect((await call('', 'GET', `/invites/${code}`)).json).toMatchObject({ member_count: 2, presence_count: 1 });
  });
});
