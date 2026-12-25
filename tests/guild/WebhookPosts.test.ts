// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ChannelTypes } from '../../src/core/Constants';
import { safeFetch } from '../../src/core/SafeFetch';
import { PNG_IMAGE } from '../helpers/images';
import { createLiveApp, textChannelOf } from '../helpers/live';

const png = Buffer.from(PNG_IMAGE.split(',')[1]!, 'base64');
let site: ReturnType<typeof Bun.serve>;
let hits: string[];
let live: ReturnType<typeof createLiveApp>;
let owner: { token: string; user_id: string };
let guild: any;

beforeEach(async () => {
  hits = [];
  site = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      hits.push(pathname);
      return pathname === '/face.png' ? new Response(png, { headers: { 'Content-Type': 'image/png' } }) : new Response('no', { status: 404 });
    },
  });
  live = createLiveApp({ fetch: (url, options) => safeFetch(url, { ...options, isAllowedAddress: () => true }) });
  owner = await live.register('owner');
  guild = await live.createGuild(owner.token, 'Hooks');
});
afterEach(() => {
  live.dispose();
  site.stop(true);
});

const hookIn = async (channelId: string) => {
  const hook = (await live.call(owner.token, 'POST', `/channels/${channelId}/webhooks`, { name: 'Poster' })).json;
  const path = `/webhooks/${hook.id}/${hook.token}`;
  return { id: hook.id as string, path, send: (body: object, suffix = '') => live.call('', 'POST', `${path}${suffix}`, body) };
};

describe('Webhooks in forum and media channels', () => {
  const createForum = async (type: number) =>
    (
      await live.call(owner.token, 'POST', `/guilds/${guild.id}/channels`, {
        name: 'forum',
        type,
        available_tags: [{ name: 'open' }, { name: 'staff', moderated: true }],
      })
    ).json;

  for (const type of [ChannelTypes.GUILD_FORUM, ChannelTypes.GUILD_MEDIA]) {
    test(`opens a post and replies to it in channel type ${type}`, async () => {
      const forum = await createForum(type);
      const hook = await hookIn(forum.id);
      const client = await live.connect(owner.token);
      await client.dispatch('READY');
      const post = await hook.send({ content: 'hi', thread_name: 'From a hook', applied_tags: [forum.available_tags[0].id] });
      expect(post).toMatchObject({ status: 200, json: { content: 'hi', webhook_id: hook.id } });
      expect(post.json.channel_id).toBe(post.json.id);
      const expected = {
        type: ChannelTypes.PUBLIC_THREAD,
        parent_id: forum.id,
        name: 'From a hook',
        owner_id: hook.id,
        applied_tags: [forum.available_tags[0].id],
      };
      expect(await client.dispatch('THREAD_CREATE')).toMatchObject({ ...expected, newly_created: true });
      await client.dispatch('MESSAGE_CREATE', (message) => message.id === post.json.id);
      expect((await live.call(owner.token, 'GET', `/channels/${post.json.id}`)).json).toMatchObject(expected);

      const reply = await hook.send({ content: 'again' }, `?thread_id=${post.json.id}`);
      expect(reply.json.channel_id).toBe(post.json.id);
      const cards = await live.call(owner.token, 'POST', `/channels/${forum.id}/post-data`, { thread_ids: [post.json.id] });
      expect(cards.json.threads[post.json.id]).toMatchObject({ owner: null, first_message: { content: 'hi' } });

      const later = await live.connect(owner.token);
      const ready = await later.dispatch('READY');
      expect(JSON.stringify(ready)).toContain(`"owner_id":"${hook.id}"`);
    });
  }

  test('refuses unclear targets and leaves nothing behind', async () => {
    const forum = await createForum(ChannelTypes.GUILD_FORUM);
    const hook = await hookIn(forum.id);
    const refused = async (code: string, body: object, suffix = '') =>
      expect(await hook.send(body, suffix)).toMatchObject({ status: 400, json: { code } });
    await refused('WEBHOOK_FORUM_TARGET_REQUIRED', { content: 'x' });
    await refused('CANNOT_SEND_EMPTY_MESSAGE', { thread_name: 'empty' });
    await refused('WEBHOOK_SERVICE_FORUM_UNSUPPORTED', { text: 'x' }, '/slack');
    expect((await hook.send({ thread_name: 'x', embeds: [{ image: { url: 'attachment://no.png' } }] })).status).toBe(400);
    const staff = await hook.send({ content: 'x', thread_name: 'x', applied_tags: [forum.available_tags[1].id] });
    expect(staff.status).toBe(403);
    expect(live.db.sqlite.query('SELECT COUNT(*) AS n FROM channels WHERE parent_id = ?').get(forum.id)).toEqual({ n: 0 });

    const post = await hook.send({ content: 'x', thread_name: 'post' });
    await refused('WEBHOOK_FORUM_TARGET_CONFLICT', { content: 'x', thread_name: 'x' }, `?thread_id=${post.json.id}`);
    expect((await hook.send({ text: 'x' }, `/slack?thread_id=${post.json.id}`)).status).toBe(200);

    const text = await hookIn(textChannelOf(guild));
    expect((await text.send({ content: 'x', thread_name: 'no' })).json.code).toBe('WEBHOOK_THREAD_NAME_REQUIRES_FORUM');
  });
});

describe('Pictures of single webhook messages', () => {
  const pictureStatus = async (id: string, hash: string) => (await live.app.request(`/media/avatars/${id}/${hash}.webp`)).status;

  test('avatar_url applies to its message, is fetched once and survives a new webhook picture', async () => {
    const hook = await hookIn(textChannelOf(guild));
    const avatar_url = `${site.url.origin}/face.png`;
    const first = await hook.send({ content: 'a', avatar_url, username: null });
    const { avatar } = first.json.author;
    expect(avatar).toMatch(/^[0-9a-f]+$/);
    expect((await hook.send({ content: 'b', avatar_url })).json.author.avatar).toBe(avatar);
    expect((await hook.send({ content: 'c' })).json.author.avatar).toBeNull();
    expect(hits).toEqual(['/face.png']);
    expect(await pictureStatus(hook.id, avatar)).toBe(200);

    await live.call('', 'PATCH', hook.path, { avatar: PNG_IMAGE });
    await live.call('', 'PATCH', hook.path, { avatar: null });
    expect(await pictureStatus(hook.id, avatar)).toBe(200);

    await live.call(owner.token, 'DELETE', `/webhooks/${hook.id}`);
    const channel = textChannelOf(guild);
    expect((await live.call(owner.token, 'GET', `/channels/${channel}/messages/${first.json.id}`)).json.author.avatar).toBe(avatar);
    await live.call(owner.token, 'POST', `/guilds/${guild.id}/delete`, { password: 'Password123!' });
    expect(await pictureStatus(hook.id, avatar)).toBe(404);
  });

  test('an unusable picture does not stop the message', async () => {
    const hook = await hookIn(textChannelOf(guild));
    for (const avatar_url of [`${site.url.origin}/missing.png`, 'not a url', '']) {
      expect(await hook.send({ content: 'x', avatar_url })).toMatchObject({ status: 200, json: { author: { avatar: null } } });
    }
  });
});
