// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { MessageFlags, PermissionBits } from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { PNG_IMAGE } from '../helpers/images';

describe('announcement channels', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'nf-announce-test-'));
  const db = openDatabase(':memory:');
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const config = loadConfig({ media: { dataDir }, push: { enabled: false } }, {});
  const app = createHttpApp({ config, db, store, bus, snowflakes: new SnowflakeGenerator({ workerId: 1 }) });
  const events: Array<{ type: string; payload: any }> = [];
  bus.subscribe((event) => {
    events.push(event as (typeof events)[number]);
  });

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const response = await app.request(`/v1${path}`, {
      method,
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json().catch(() => null)) as any };
  };
  const register = async (name: string) =>
    (await call('', 'POST', '/auth/register', { email: `${name}@example.com`, username: name, password: 'Password123!', date_of_birth: '1990-01-01', consent: true })).json;

  let publisher: any;
  let follower: any;
  let news = '';
  let sourceGuild = '';
  let targetGuild = '';
  let target = '';
  const messagesIn = async (channel: string) => (await call(follower.token, 'GET', `/channels/${channel}/messages`)).json as any[];

  beforeAll(async () => {
    publisher = await register('publisher');
    follower = await register('follower');
    sourceGuild = (await call(publisher.token, 'POST', '/guilds', { name: 'News Desk', icon: PNG_IMAGE })).json.id;
    news = (await call(publisher.token, 'POST', `/guilds/${sourceGuild}/channels`, { name: 'news', type: 5 })).json.id;
    const invite = (await call(publisher.token, 'POST', `/channels/${news}/invites`, {})).json.code;
    await call(follower.token, 'POST', `/invites/${invite}`, {});
    targetGuild = (await call(follower.token, 'POST', '/guilds', { name: 'Readers' })).json.id;
    target = (await call(follower.token, 'POST', `/guilds/${targetGuild}/channels`, { name: 'feed', type: 0 })).json.id;
  });
  afterAll(() => {
    store.dispose();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('follows a channel once and reports it', async () => {
    expect((await call(follower.token, 'POST', `/channels/${target}/followers`, { webhook_channel_id: target })).json.code).toBe('ANNOUNCEMENT_CHANNEL_REQUIRED');
    expect((await call(publisher.token, 'POST', `/channels/${news}/followers`, { webhook_channel_id: target })).status).toBe(403);
    expect((await call(follower.token, 'POST', `/channels/${news}/followers`, { webhook_channel_id: news })).json.code).toBe('INVALID_FOLLOW_TARGET_CHANNEL');

    const followed = await call(follower.token, 'POST', `/channels/${news}/followers`, { webhook_channel_id: target });
    expect(followed).toMatchObject({ status: 200, json: { channel_id: news } });
    expect((await call(follower.token, 'POST', `/channels/${news}/followers`, { webhook_channel_id: target })).json.code).toBe('CHANNEL_ALREADY_FOLLOWED');
    expect((await call(publisher.token, 'GET', `/channels/${news}/follower-stats`)).json).toEqual({ channel_count: 1, guild_count: 1 });
    expect((await messagesIn(target))[0]).toMatchObject({ type: 12, content: 'News Desk #news', message_reference: { channel_id: news } });

    const [webhook] = (await call(follower.token, 'GET', `/channels/${target}/webhooks`)).json;
    expect(webhook).toMatchObject({ id: followed.json.webhook_id, type: 2, source_guild: { id: sourceGuild, name: 'News Desk' }, source_channel: { id: news, name: 'news' } });
    expect(webhook.token).toBeUndefined();
    expect((await app.request(`/media/avatars/${webhook.id}/${webhook.avatar}.webp`)).status).toBe(200);
  });

  test('publishes, updates and withdraws a message', async () => {
    const sent = (await call(publisher.token, 'POST', `/channels/${news}/messages`, { content: 'Big news @everyone' })).json;
    expect((await call(follower.token, 'POST', `/channels/${news}/messages/${sent.id}/crosspost`)).status).toBe(403);
    const attachment = db.sqlite.query(
      `INSERT INTO attachments (id, message_id, channel_id, uploader_id, filename, size, storage_key, status) VALUES (?, ?, ?, ?, 'a.txt', 1, 'files/a', 'attached')`,
    );
    attachment.run('900', sent.id, news, publisher.user_id);

    const published = await call(publisher.token, 'POST', `/channels/${news}/messages/${sent.id}/crosspost`);
    expect(published.json.flags & MessageFlags.CROSSPOSTED).toBeTruthy();
    expect((await call(publisher.token, 'POST', `/channels/${news}/messages/${sent.id}/crosspost`)).json.code).toBe('MESSAGE_ALREADY_CROSSPOSTED');

    const [copy] = await messagesIn(target);
    expect(copy).toMatchObject({
      content: 'Big news @everyone',
      mention_everyone: false,
      flags: MessageFlags.IS_CROSSPOST,
      author: { username: 'News Desk #news', bot: true },
      attachments: [{ filename: 'a.txt' }],
      message_reference: { message_id: sent.id, channel_id: news, guild_id: sourceGuild },
    });
    expect(events.some((event) => event.type === 'MESSAGE_CREATE' && event.payload.id === copy.id && event.payload.guild_id === targetGuild)).toBe(true);
    expect((await call(follower.token, 'GET', `/channels/${target}/messages/${copy.id}/crosspost-source`)).json.guild).toMatchObject({ id: sourceGuild, name: 'News Desk' });
    expect((await call(publisher.token, 'GET', `/channels/${news}/messages/${sent.id}/crosspost-source`)).status).toBe(404);

    await call(publisher.token, 'PATCH', `/channels/${news}/messages/${sent.id}`, { content: 'Corrected' });
    expect((await messagesIn(target))[0]).toMatchObject({ content: 'Corrected', flags: MessageFlags.IS_CROSSPOST });
    expect((await call(follower.token, 'POST', `/channels/${target}/messages/${copy.id}/crosspost`)).status).toBe(400);

    await call(publisher.token, 'DELETE', `/channels/${news}/messages/${sent.id}`);
    expect((await messagesIn(target))[0]).toMatchObject({ id: copy.id, content: '[Original message deleted]', attachments: [] });
  });

  test('stops delivering when the follower loses sight of the source', async () => {
    const before = (await messagesIn(target)).length;
    const everyone = `/channels/${news}/permissions/${sourceGuild}`;
    await call(publisher.token, 'PUT', everyone, { type: 0, allow: '0', deny: String(PermissionBits.VIEW_CHANNEL) });
    const hidden = (await call(publisher.token, 'POST', `/channels/${news}/messages`, { content: 'Internal' })).json;
    expect((await call(publisher.token, 'POST', `/channels/${news}/messages/${hidden.id}/crosspost`)).status).toBe(200);
    expect(await messagesIn(target)).toHaveLength(before);
    await call(publisher.token, 'DELETE', everyone);
  });

  test('unfollowing deletes the webhook and keeps earlier copies', async () => {
    const [webhook] = (await call(follower.token, 'GET', `/channels/${target}/webhooks`)).json;
    expect((await call(follower.token, 'DELETE', `/webhooks/${webhook.id}`)).status).toBe(204);
    const sent = (await call(publisher.token, 'POST', `/channels/${news}/messages`, { content: 'Nobody listens' })).json;
    expect((await call(publisher.token, 'POST', `/channels/${news}/messages/${sent.id}/crosspost`)).status).toBe(200);
    expect(await messagesIn(target)).toHaveLength(2);
  });

  test('deleting the source channel or guild withdraws the copies and their files', async () => {
    const extra = (await call(publisher.token, 'POST', `/guilds/${sourceGuild}/channels`, { name: 'extra', type: 5 })).json.id;
    const publish = async (channel: string, content: string) => {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({ content }));
      form.set('files[0]', new File(['text'], 'note.txt'));
      const headers = { Authorization: publisher.token };
      const sent = (await (await app.request(`/v1/channels/${channel}/messages`, { method: 'POST', headers, body: form })).json()) as any;
      await call(publisher.token, 'POST', `/channels/${channel}/messages/${sent.id}/crosspost`);
      const { storage_key } = db.sqlite.query('SELECT storage_key FROM attachments WHERE message_id = ?').get(sent.id) as any;
      return { id: sent.id, attachment: sent.attachments[0].id, file: join(dataDir, storage_key) };
    };
    for (const channel of [extra, news]) {
      expect((await call(follower.token, 'POST', `/channels/${channel}/followers`, { webhook_channel_id: target })).status).toBe(200);
    }
    const inExtra = await publish(extra, 'From extra');
    const inNews = await publish(news, 'From news');
    const edited = await publish(news, 'Without its file');
    const contents = async () => (await messagesIn(target)).slice(0, 3).map((message) => [message.content, message.attachments.length]);
    expect(await contents()).toEqual([['Without its file', 1], ['From news', 1], ['From extra', 1]]);

    await call(publisher.token, 'DELETE', `/channels/${news}/messages/${edited.id}/attachments/${edited.attachment}`);
    await Bun.sleep(20);
    expect(existsSync(edited.file)).toBe(false);

    expect((await call(publisher.token, 'DELETE', `/channels/${extra}`)).status).toBe(204);
    expect(await contents()).toEqual([['Without its file', 0], ['From news', 1], ['[Original message deleted]', 0]]);
    await Bun.sleep(20);
    expect(existsSync(inExtra.file)).toBe(false);
    expect(existsSync(inNews.file)).toBe(true);

    const deleted = await call(publisher.token, 'POST', `/guilds/${sourceGuild}/delete`, { password: 'Password123!' });
    expect(deleted.status).toBe(204);
    expect(await contents()).toEqual(Array(3).fill(['[Original message deleted]', 0]));
    await Bun.sleep(20);
    expect(existsSync(inNews.file)).toBe(false);
  });
});
